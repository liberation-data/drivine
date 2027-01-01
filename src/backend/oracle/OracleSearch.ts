import { MatchingSearch, NearestSearch, searchedLabels } from '@/backend/GraphBackend';
import { GraphStatement } from '@/backend/GraphStatement';
import { hasLabels, nodeDocument, OracleGraph, sameKey } from '@/backend/oracle/OracleGraph';
import { OracleViews } from '@/backend/oracle/OracleViews';
import { called, hinted } from '@/backend/oracle/OracleFragments';
import { DSL_ROW as ROW_ALIAS } from '@/backend/sql/FragmentQueryRenderer';
import { nearestStatement, NearestStatement } from '@/backend/sql/SqlNearest';
import { TargetModel } from '@/model/RelationshipModel';
import { fullTextSearch } from '@/cypher/SharedCypherCompiler';

/**
 * Vector and full-text search on Oracle, each as one statement returning `{value, score}` per hit, best first, as the
 * graph engines do: the index's candidates first, then the filters (threshold, `where`, a view's requirements), then
 * the trim.
 *
 * Each goes through the index made for it (a table beside the nodes, see OracleSchemaGrammar) where there is one, and
 * otherwise reads every node of the label. A vector search goes through an index made for embeddings of the vector's
 * size only, and without one measures only the embeddings of that size: Oracle refuses to measure two sizes against
 * each other. A vector search's candidates are the shared module's (`vectorSearch`, see nearestStatement), each node's
 * row and its score on Neo4j's scale ((1 + cos) / 2 for cosine, 1 / (1 + d²) for euclidean), approximate through the
 * index, exact without, and by cosine with no embedding of no length, as Neo4j's index leaves one out; a hit's row is
 * the candidate's own, with no second read of the node table. A full-text search's candidates are the shared module's
 * (`fullTextSearch`), its query the core of Lucene's syntax: Oracle Text scores through the index, each property's score
 * added, and sees only what has been committed; without one, each term is counted as a whole word and the counts scored
 * by BM25, as Neo4j's index scores them. Either is scaled by the best hit, and its row joined back by the keys Oracle
 * keeps ({@link sameKey}). A hit's row is the root's of a read of the query DSL, `n_`, which its `where` reads, with the
 * hints the DSL's fragments in it ask for (see OracleFragments).
 */
export class OracleSearch {
    constructor(private readonly graph: OracleGraph) {}

    /**
     * The search, as the shared module plans it (see nearestStatement). Where the catalog records an index made for
     * embeddings of the vector's size (`search.table`), the module reads the index's table, which it names as it made it,
     * approximately; any other measures every node of the root's labels that holds an embedding of the vector's size, so
     * a node of another size is left out (ORA-51808 otherwise), as the other stores leave it out. The hint the DSL's
     * fragments in a filter ask for is on its outermost SELECT (see OracleFragments).
     */
    nearest(target: TargetModel, search: NearestSearch): GraphStatement {
        const views = new OracleViews(this.graph, search.depth ?? {});
        const { text, bindings }: NearestStatement = nearestStatement(
            target,
            { ...search, index: search.table ? { dimensions: search.dimensions } : undefined },
            {
                store: 'oracle',
                graph: this.graph.name,
                views,
                nodeDocument,
                hit: (value, score) => `JSON_OBJECT('value' VALUE ${value}, 'score' VALUE ${score} RETURNING JSON)`,
                limit: (limit) => `FETCH FIRST ${limit} ROWS ONLY`,
                vector: (vector) => vector
            }
        );
        const made = called(hinted(text, views.fragments.hints), this.graph.name, views.fragments);
        return new GraphStatement(made.text, bindings, made.calls);
    }

    matching(target: TargetModel, search: MatchingSearch): GraphStatement {
        const ranked = fullTextSearch('oracle', this.graph.name, {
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
        const views = new OracleViews(this.graph, search.depth ?? {});
        const filters = [
            hasLabels(ROW_ALIAS, root.labels),
            ...(search.threshold ? ['s.score >= $_threshold'] : []),
            ...(search.where ? [`(${search.where})`] : []),
            ...(target.kind === 'GRAPH_VIEW' ? views.requirements(target.model, ROW_ALIAS) : [])
        ];
        const value = target.kind === 'GRAPH_VIEW' ? views.document(target.model, ROW_ALIAS) : nodeDocument(ROW_ALIAS);
        const made = called(
            hinted(
                [
                    `SELECT JSON_OBJECT('value' VALUE ${value}, 'score' VALUE s.score RETURNING JSON) AS "result"`,
                    `FROM (${candidates}) s JOIN ${this.graph.nodes} ${ROW_ALIAS} ON ${sameKey(
                        `${ROW_ALIAS}.nid`,
                        's.nid'
                    )}`,
                    `WHERE ${filters.join(' AND ')}`,
                    'ORDER BY s.score DESC',
                    ...(search.limit !== undefined ? [`FETCH FIRST ${search.limit} ROWS ONLY`] : [])
                ].join('\n'),
                views.fragments.hints
            ),
            this.graph.name,
            views.fragments
        );
        return new GraphStatement(made.text, { ...bindings, ...views.fragments.parameters }, made.calls);
    }
}
