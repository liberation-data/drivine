import { FULL_TEXT_INDEX_LIMIT_CEILING } from '@/backend/CypherBackend';
import { MatchingSearch, NearestSearch, searchedLabels } from '@/backend/GraphBackend';
import { GraphStatement } from '@/backend/GraphStatement';
import { hasLabels, nodeDocument, SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { SqliteViews } from '@/backend/sqlite/SqliteViews';
import { DSL_ROW as ROW_ALIAS } from '@/backend/sql/FragmentQueryRenderer';
import { fullTextSearch, vectorSearch, VectorRequest } from '@/cypher/SharedCypherCompiler';
import { DrivineError } from '@/DrivineError';
import { TargetModel } from '@/model/RelationshipModel';

/**
 * Vector and full-text search on SQLite, each as one statement returning `{value, score}` per hit, best first, as the
 * graph engines do: the candidates first, then the filters (threshold, `where`, a view's requirements), then the trim.
 * A hit's row is the root's of a read of the query DSL, `n_`, which its `where` reads.
 *
 * A vector search is the shared module's (`vectorSearch`): it scores, by the module's `drivine_similarity`, each node of
 * the root's labels that holds an embedding of the vector's size, on Neo4j's scale: (1 + cos) / 2 for cosine,
 * 1 / (1 + d²) for euclidean. A vector index is a side table of each node's embedding packed, with a queue of the nodes
 * written since it was caught up, kept by the node table's triggers (liberation-data/drivine-cypher-spec#834): a search
 * reads the packed embeddings where the catalog's record names the table, caught up first (see `nearest`), and each
 * node's JSON where it doesn't. A full-text search's candidates are the shared module's (`fullTextSearch`): the core of
 * Lucene's syntax, scored by BM25 as Neo4j's index scores it, by `drivine_math`, then scaled by the best hit. A full-text
 * index is an FTS5 table of its label's nodes' words, its vocabulary, a queue of the nodes written since it was caught
 * up, and the label's figures, all kept by the node table's triggers (liberation-data/drivine-cypher-spec#834): a search
 * reads the table where the module plans it to, caught up first (see `matching`), and scores as it would without it.
 * One made by an earlier version is a record alone, and a search of it, as one of a label with no index, counts each
 * term in every node of the label as a whole word by `drivine_regexp_count` (see SqlitePatterns), as on Postgres and
 * Oracle, its text lowered by `drivine_lower`.
 */
export class SqliteSearch {
    constructor(private readonly graph: SqliteGraph) {}

    /**
     * The search, as the shared module plans it (`vectorSearch`): its candidates are each node's row and its score, which
     * this filters, orders and cuts with no second read of the node table, as drivine4j's `scored` reads them. Where the
     * catalog's record names the index's side table (`search.index.table`), the plan reads the packed embeddings, and the
     * statement carries the plan's catch-up, which the connection runs first; a catch-up that can't write is passed over,
     * as the plan reads each node queued since by its JSON (see SearchCatchUp). The query vector is bound under the name
     * the plan gives it.
     */
    nearest(target: TargetModel, search: NearestSearch): GraphStatement {
        const plan = vectorSearch('sqlite', this.graph.name, vectorRequest(target, search));
        const views = new SqliteViews(this.graph, search.depth ?? {});
        const filters = [
            ...(target.kind === 'GRAPH_VIEW' ? views.requirements(target.model, ROW_ALIAS) : []),
            ...(search.threshold ? [`${ROW_ALIAS}.score >= $_threshold`] : []),
            ...(search.where ? [`(${search.where})`] : [])
        ];
        const value = target.kind === 'GRAPH_VIEW' ? views.document(target.model, ROW_ALIAS) : nodeDocument(ROW_ALIAS);
        const text = [
            `SELECT json_object('value', json(${value}), 'score', ${ROW_ALIAS}.score) AS "result"`,
            `FROM (${plan.statement}) ${ROW_ALIAS}`,
            ...(filters.length ? [`WHERE ${filters.join(' AND ')}`] : []),
            `ORDER BY ${ROW_ALIAS}.score DESC, ${ROW_ALIAS}.nid`,
            ...(search.limit !== undefined ? [`LIMIT ${search.limit}`] : [])
        ].join('\n');
        const bindings = {
            ...plan.parameters,
            ...(search.vector !== undefined ? { [plan.vector]: search.vector } : {}),
            ...views.fragments.parameters
        };
        const catchUp = plan.behind !== undefined ? { behind: plan.behind, statements: plan.catchUp! } : undefined;
        return new GraphStatement(text, bindings, undefined, catchUp);
    }

    /**
     * The search, as the shared module plans it over the index the catalog records (`search.index`). Where the plan reads
     * the index's FTS5 table, the statement carries the plan's catch-up, which the connection runs first, and the same
     * search planned without the table, which it runs where the catch-up can't write (see SearchCatchUp).
     */
    matching(target: TargetModel, search: MatchingSearch): GraphStatement {
        const ranked = fullTextSearch('sqlite', this.graph.name, {
            labels: searchedLabels(target, search.label),
            properties: search.properties,
            query: search.text,
            index: search.index
        });
        const statement = this.scored(target, ranked.statement, search, ranked.parameters);
        if (ranked.behind === undefined) {
            return statement;
        }
        return new GraphStatement(statement.text, statement.bindings, undefined, {
            behind: ranked.behind,
            statements: ranked.catchUp!,
            without: () => this.matching(target, { ...search, index: undefined })
        });
    }

    private scored(
        target: TargetModel,
        candidates: string,
        search: { where?: string; threshold?: boolean; limit?: number; depth?: Record<string, number> },
        bindings: Record<string, any> = {}
    ): GraphStatement {
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const views = new SqliteViews(this.graph, search.depth ?? {});
        const filters = [
            hasLabels(ROW_ALIAS, root.labels),
            ...(search.threshold ? ['s.score >= $_threshold'] : []),
            ...(search.where ? [`(${search.where})`] : []),
            ...(target.kind === 'GRAPH_VIEW' ? views.requirements(target.model, ROW_ALIAS) : [])
        ];
        const value = target.kind === 'GRAPH_VIEW' ? views.document(target.model, ROW_ALIAS) : nodeDocument(ROW_ALIAS);
        return new GraphStatement(
            [
                `SELECT json_object('value', json(${value}), 'score', s.score) AS "result"`,
                `FROM (${candidates}) s JOIN ${this.graph.nodes} ${ROW_ALIAS} ON ${ROW_ALIAS}.nid = s.nid`,
                `WHERE ${filters.join(' AND ')}`,
                `ORDER BY s.score DESC, ${ROW_ALIAS}.nid`,
                ...(search.limit !== undefined ? [`LIMIT ${search.limit}`] : [])
            ].join('\n'),
            { ...bindings, ...views.fragments.parameters }
        );
    }
}

/**
 * The module's request for a nearest search: the root's labels, as drivine4j's `rootLabels`, and a partition apart; `topK`
 * what comes back, and `searchK` what is measured where the caller widens the search (`k` then, and `limit` its `topK`).
 * Each is at most the largest a Java int holds, as the module reads one, and as a full-text search's is: a search asked
 * for more gives every node it finds all the same, where the module would refuse the number.
 */
export function vectorRequest(target: TargetModel, search: NearestSearch): VectorRequest {
    if (search.dimensions === undefined) {
        throw new DrivineError('A nearest search on SQLite gives the size of its vector.');
    }
    const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
    return {
        labels: root.labels,
        property: search.property,
        similarity: search.similarity,
        size: search.dimensions,
        topK: Math.min(search.limit ?? search.k, FULL_TEXT_INDEX_LIMIT_CEILING),
        ...(search.limit !== undefined ? { searchK: Math.min(search.k, FULL_TEXT_INDEX_LIMIT_CEILING) } : {}),
        ...(search.partitionLabel !== undefined ? { partitionLabel: search.partitionLabel } : {}),
        ...(search.index !== undefined ? { index: search.index } : {})
    };
}
