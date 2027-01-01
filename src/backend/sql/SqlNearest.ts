import { FULL_TEXT_INDEX_LIMIT_CEILING } from '@/backend/CypherBackend';
import { NearestSearch } from '@/backend/GraphBackend';
import { DSL_ROW as ROW_ALIAS } from '@/backend/sql/FragmentQueryRenderer';
import { SqlViews } from '@/backend/sql/SqlViews';
import { SharedStore, VectorPlan, vectorSearch, VectorRequest } from '@/cypher/SharedCypherCompiler';
import { DrivineError } from '@/DrivineError';
import { TargetModel } from '@/model/RelationshipModel';

/** How a SQL store writes a nearest search's hits: what differs between SQLite, Postgres and Oracle. */
export interface NearestDialect {
    store: SharedStore;
    /** The graph's name, which the shared module's plan names its tables by. */
    graph: string;
    views: SqlViews;
    /** The node row `alias` as the document a fragment is read from. */
    nodeDocument(alias: string): string;
    /** The hit, `{value, score}`, as the store writes a JSON object of the two. */
    hit(value: string, score: string): string;
    /** The clause that keeps the first `limit` rows. */
    limit(limit: number): string;
    /** The query vector as the store binds it under the name the plan gives it. */
    vector(vector: number[]): any;
}

/** A nearest search's statement on a SQL store, and the shared module's plan of its candidates. */
export interface NearestStatement {
    text: string;
    bindings: Record<string, any>;
    plan: VectorPlan;
}

/**
 * A nearest search on a SQL store, as the shared module plans it (`vectorSearch`, its `vector` request): its candidates
 * are each node's row (`nid`, `labels`, `props`, `stamp`) and its score, of the root's labels, which this filters by the
 * threshold, the search's `where` and a view's requirements, orders by score and `nid`, and cuts, reading its projection
 * from the candidates' own columns with no second read of the node table, as drivine4j's `scored` reads them (the
 * module's README, "Vector search in the module"). The module decides whether the index answers the search, scores it as
 * Neo4j does, and by cosine leaves out an embedding of no length, whose cosine is undefined: measured, it sorted first
 * (liberation-data/drivine4j#1035). A hit's row is the root's of a read of the query DSL, `n_`, which its `where` reads.
 * The query vector is bound under the name the plan gives it, where the search carries one.
 */
export function nearestStatement(target: TargetModel, search: NearestSearch, dialect: NearestDialect): NearestStatement {
    const plan = vectorSearch(dialect.store, dialect.graph, vectorRequest(target, search, dialect.store));
    const views = dialect.views;
    const filters = [
        ...(target.kind === 'GRAPH_VIEW' ? views.requirements(target.model, ROW_ALIAS) : []),
        ...(search.threshold ? [`${ROW_ALIAS}.score >= $_threshold`] : []),
        ...(search.where ? [`(${search.where})`] : [])
    ];
    const value =
        target.kind === 'GRAPH_VIEW' ? views.document(target.model, ROW_ALIAS) : dialect.nodeDocument(ROW_ALIAS);
    const text = [
        `SELECT ${dialect.hit(value, `${ROW_ALIAS}.score`)} AS "result"`,
        `FROM (${plan.statement}) ${ROW_ALIAS}`,
        ...(filters.length ? [`WHERE ${filters.join(' AND ')}`] : []),
        `ORDER BY ${ROW_ALIAS}.score DESC, ${ROW_ALIAS}.nid`,
        ...(search.limit !== undefined ? [dialect.limit(search.limit)] : [])
    ].join('\n');
    const bindings = {
        ...plan.parameters,
        ...(search.vector !== undefined ? { [plan.vector]: dialect.vector(search.vector) } : {}),
        ...views.fragments.parameters
    };
    return { text, bindings, plan };
}

const STORE_NAMES: Record<SharedStore, string> = { sqlite: 'SQLite', postgres: 'Postgres', oracle: 'Oracle' };

/**
 * The module's request for a nearest search: the root's labels, as drivine4j's `rootLabels`, and a partition apart; `topK`
 * what comes back, and `searchK` what is measured where the caller widens the search (`k` then, and `limit` its `topK`).
 * Each is at most the largest a Java int holds, as the module reads one, and as a full-text search's is: a search asked
 * for more gives every node it finds all the same, where the module would refuse the number.
 */
export function vectorRequest(target: TargetModel, search: NearestSearch, store: SharedStore = 'sqlite'): VectorRequest {
    if (search.dimensions === undefined) {
        throw new DrivineError(`A nearest search on ${STORE_NAMES[store]} gives the size of its vector.`);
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
