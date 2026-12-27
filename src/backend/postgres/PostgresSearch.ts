import { MatchingSearch, NearestSearch, searchedLabels } from '@/backend/GraphBackend';
import { GraphStatement } from '@/backend/GraphStatement';
import { hasLabels, jsonValue, nodeDocument, PostgresGraph, textOf } from '@/backend/postgres/PostgresGraph';
import { PostgresViews } from '@/backend/postgres/PostgresViews';
import { DSL_ROW as ROW_ALIAS } from '@/backend/sql/FragmentQueryRenderer';
import { nearestStatement, NearestStatement } from '@/backend/sql/SqlNearest';
import { fullTextSearch } from '@/cypher/SharedCypherCompiler';
import { TargetModel } from '@/model/RelationshipModel';

/**
 * Vector and full-text search on Postgres, each as one statement returning `{value, score}` per hit, best first, as the
 * graph engines do: the candidates first, then the filters (threshold, `where`, a view's requirements), then the trim.
 * drivine4j's statements: what one library's index serves, the other's search reads through it.
 *
 * A vector search's candidates are the shared module's (`vectorSearch`, see nearestStatement), measured by pgvector:
 * exact over every node of the root's labels that holds an embedding of the vector's size, or approximate through the
 * label's HNSW index, which holds the embeddings of its size. It scores on Neo4j's scale: (1 + cos) / 2 for cosine,
 * 1 / (1 + d²) for euclidean, and by cosine leaves out an embedding of no length, as Neo4j's index does. A full-text
 * search's candidates are the shared module's (`fullTextSearch`): the core of Lucene's syntax, each term counted as a
 * whole word as Oracle counts one without Oracle Text, scored by BM25 as Neo4j's index scores it, then scaled by the
 * best hit; the trigram index of a full-text index narrows them first to the nodes whose text holds a scoring term's
 * words, which changes no score. A hit's row is the root's of a read of the query DSL, `n_`, which its `where` reads.
 */
export class PostgresSearch {
    constructor(private readonly graph: PostgresGraph) {}

    /**
     * The search, as the shared module plans it (see nearestStatement). Where the catalog records a vector index made
     * (`search.table`, the size of the embeddings it holds), the module reads each embedding as the index reads it, so a
     * search by a vector of that size is answered by it; any other measures every node of the root's labels holding an
     * embedding of the vector's size, as pgvector refuses to measure two sizes against each other.
     */
    nearest(target: TargetModel, search: NearestSearch): GraphStatement {
        const { text, bindings }: NearestStatement = nearestStatement(
            target,
            { ...search, index: search.table !== undefined ? { dimensions: Number(search.table) } : undefined },
            {
                store: 'postgres',
                graph: this.graph.name,
                views: new PostgresViews(this.graph, search.depth ?? {}),
                nodeDocument,
                hit: (value, score) => `jsonb_build_object('value', ${value}, 'score', ${score})`,
                limit: (limit) => `FETCH FIRST ${limit} ROWS ONLY`,
                vector: pgvectorText
            }
        );
        return new GraphStatement(text, bindings);
    }

    matching(target: TargetModel, search: MatchingSearch): GraphStatement {
        const ranked = fullTextSearch('postgres', this.graph.name, {
            labels: searchedLabels(target, search.label),
            properties: search.properties,
            query: search.text,
            index: search.index
        });
        return this.scored(target, ranked.statement, search, ranked.parameters);
    }

    private scored(
        target: TargetModel,
        candidates: string,
        search: { where?: string; threshold?: boolean; limit?: number; depth?: Record<string, number> },
        bindings: Record<string, any> = {}
    ): GraphStatement {
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const views = new PostgresViews(this.graph, search.depth ?? {});
        const filters = [
            hasLabels(ROW_ALIAS, root.labels),
            ...(search.threshold ? ['s.score >= $_threshold'] : []),
            ...(search.where ? [`(${search.where})`] : []),
            ...(target.kind === 'GRAPH_VIEW' ? views.requirements(target.model, ROW_ALIAS) : [])
        ];
        const value = target.kind === 'GRAPH_VIEW' ? views.document(target.model, ROW_ALIAS) : nodeDocument(ROW_ALIAS);
        return new GraphStatement(
            [
                `SELECT jsonb_build_object('value', ${value}, 'score', s.score) AS "result"`,
                `FROM (${candidates}) s JOIN ${this.graph.nodes} ${ROW_ALIAS} ON ${ROW_ALIAS}.nid = s.nid`,
                `WHERE ${filters.join(' AND ')}`,
                `ORDER BY s.score DESC, ${ROW_ALIAS}.nid`,
                ...(search.limit !== undefined ? [`FETCH FIRST ${search.limit} ROWS ONLY`] : [])
            ].join('\n'),
            { ...bindings, ...views.fragments.parameters }
        );
    }
}

/**
 * The embedding stored under the property of the row `alias` as a pgvector `vector`: the JSON array's text, which is
 * the text pgvector reads a vector from. Of `dimensions` when given, as an index over it is made, so a statement that
 * reads it so is answered by the index.
 */
export function embedding(alias: string, property: string, dimensions?: number): string {
    return `CAST(CAST(${jsonValue(alias, property)} AS text) AS vector${dimensions ? `(${dimensions})` : ''})`;
}

/**
 * Whether the row `alias` holds an embedding under the property, of `dimensions` where given: a search measures only
 * those, as pgvector refuses to measure vectors of two sizes, and a vector index holds only those.
 */
export function holds(alias: string, property: string, dimensions?: number): string {
    const value = jsonValue(alias, property);
    return `jsonb_typeof(${value}) = 'array'${dimensions ? ` AND jsonb_array_length(${value}) = ${dimensions}` : ''}`;
}

/**
 * The text a full-text search reads of the row `alias`, as the shared module's search writes it: its properties, each as
 * text, a space between them, in lower case. The expression of a full-text index's trigram index (with an empty alias),
 * so the search's narrowing by it is answered by the index.
 */
export function searchedText(alias: string, properties: string[]): string {
    return `lower(${joinedText(alias, properties)})`;
}

/** `searchedText` before it is lowered: what a full-text search measures a text's length by (drivine4j#604). */
export function joinedText(alias: string, properties: string[]): string {
    return properties.map((it) => `COALESCE(${textOf(alias, it)}, '')`).join(` || ' ' || `);
}

/**
 * The query vector as the text pgvector reads a `vector` from, `[1,0,0]`: the plan casts the parameter it binds it under
 * to `vector`, and node-postgres sends a list as an array's text, `{1,0,0}`, which pgvector doesn't read.
 */
export function pgvectorText(vector: number[]): string {
    return JSON.stringify(vector);
}
