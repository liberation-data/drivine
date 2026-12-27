import type { ModuleStore } from '@/backend/StoreStatements';
import { FragmentModel, IdentifiedFragment } from '@/model/FragmentModel';
import { GraphViewModel } from '@/model/GraphViewModel';
import { TargetModel } from '@/model/RelationshipModel';
import { CascadeType } from '@/manager/CascadeType';
import { SaveOptions } from '@/manager/SaveOptions';
import { SaveStatement } from '@/backend/SaveStatement';
import { ModelRegistry } from '@/model/ModelRegistry';
import { GraphStatement } from '@/backend/GraphStatement';
import { RenderedQuery } from '@/dsl/QueryRenderer';
import { QueryFn, WhereFn } from '@/dsl/Refs';
import { FragmentGroup } from '@/backend/FragmentBatchStatement';
import { GroupQuery } from '@/manager/Groups';
import { MatchedNode } from '@/backend/EdgeStatements';
import { Direction } from '@/annotation/Metadata';
import { RelateMode } from '@/manager/NodeRef';
import { SchemaItem } from '@/schema/SchemaGrammar';
import { SearchIndex, VectorIndex } from '@/cypher/SharedCypherCompiler';

/**
 * Generates the statements the object manager runs. One backend per engine family: Cypher now, SQL/PGQ later.
 *
 * A load returns one row per object, each a single map: `{ props, labels }` for a fragment, and
 * `{ root, rels }` for a view (see ViewProjector).
 */
export interface NearestSearch {
    /** The label whose vector index is searched: the fragment's first, or a partition's. */
    label: string;
    property: string;
    similarity: 'COSINE' | 'EUCLIDEAN';
    where?: string;
    threshold?: boolean;
    /** How many the index is asked for. Written into the statement: an engine takes only an integer, and a JS number is sent as a float. */
    k: number;
    /** How many are kept after the filter, if any are trimmed. */
    limit?: number;
    depth?: Record<string, number>;
    /**
     * The table an index made for the search is over, where the store keeps one (see `vectorIndexTable`). On Postgres,
     * whose index is over the node table, the size of the embeddings the index holds; on Oracle only whether there is
     * one is read, as the shared module names the table it searches as it made it.
     */
    table?: string;
    /**
     * The size of the vector searched for: a store that measures only embeddings of one size reads only those. A SQL
     * store's search, which the shared module plans, needs it.
     */
    dimensions?: number;
    /** The partition whose index is searched, where the caller names one: `label` is then it. */
    partitionLabel?: string;
    /**
     * What the store's catalog records of the vector index searched, where it keeps a record the shared module reads (see
     * `vectorIndex`): on SQLite the size it was made for, and its side table where the record names one.
     */
    index?: VectorIndex;
    /** The vector searched for, on a store that binds it under the name the shared module's plan gives it (a SQL store). */
    vector?: number[];
}

/** The statement that finds what a store's catalog records of a vector index, and what its rows say of it. */
export interface VectorIndexLookup {
    statement: GraphStatement;
    found(rows: any[]): VectorIndex | undefined;
}

/** How a load's roots are ordered (an order written over the root), and how many are skipped and returned. */
export interface Page {
    orderBy?: string;
    skip?: number;
    limit?: number;
}

/** The statement that finds what a store's catalog records of a full-text index, and what its rows say of it. */
export interface FullTextIndexLookup {
    statement: GraphStatement;
    found(rows: any[]): SearchIndex;
}

export interface MatchingSearch {
    label: string;
    properties: string[];
    /** The user's query, which the shared module's full-text search reads. */
    text: string;
    /** What the store's catalog records of the full-text index, where it keeps a record (see `fullTextIndex`). */
    index?: SearchIndex;
    where?: string;
    threshold?: boolean;
    /** How many are returned, at most. On a graph engine, also what the hits the index yields are bounded by. */
    limit: number;
    depth?: Record<string, number>;
}

/**
 * A relationship to views of its own class that a cascading delete follows, to `maxDepth` levels, and the read that
 * counts the nodes one level further that the delete would leave behind: such a node is related to one the cascade
 * deletes, and keeps everything it holds. `view` declares `field`. Returns one number: `{beyond}`.
 */
export interface CascadeDepthCheck {
    view: string;
    field: string;
    maxDepth: number;
    statement: GraphStatement;
}

/**
 * What the object manager asks of a store: each statement it runs, ready to bind. Cypher engines have one backend, SQL
 * stores another. A `where` given as a string is a predicate in the store's own language; a query over references is
 * written by the backend.
 */
export interface GraphBackend {
    /** The store as the shared module names it, and on a SQL store its graph: what its statements and plans are of. */
    readonly moduleStore: { store: ModuleStore; graph?: string };

    /**
     * Where the store is tables (Postgres): the statement that makes them when they are not there and does nothing
     * when they are, which a manager runs once, before its first statement, outside any transaction. The connection
     * provider runs it too, on its first connection, for the graph it names (see FirstConnection), so a persistence
     * manager alone finds the tables; the manager's run covers a backend of another graph than the provider's.
     * Undefined where there is nothing to make, or only the connection makes it (Oracle).
     */
    readonly ensuring?: string;

    /**
     * A query over a class's references, written for the store: its predicate, order and paging, and its values.
     * `indexed` is the store's range indexes and uniqueness constraints, for a store that reads a filter through them
     * (see SchemaGrammar's labelledIndexes); it decides how the query reads, never what it finds. With `casingStored`
     * false, on Oracle, `toLower()` and `toUpper()` write the casing out rather than call the graph's functions of casing,
     * for a session that may not call them (drivine-cypher-spec#919); elsewhere it means nothing.
     */
    renderQuery<T>(fn: QueryFn<T>, target: TargetModel, indexed?: SchemaItem[], casingStored?: boolean): RenderedQuery;

    /**
     * A predicate the caller wrote, as the store reads it. A SQL store reads each property of the root written as
     * Cypher writes it, `n.name`, as that property (see CypherShorthand); a graph engine reads it as it is. `bindings`
     * are the statement's values, which decide how a property compared with a parameter bound to a boolean is read.
     */
    written(predicate: string, bindings?: Record<string, any>): string;

    /**
     * A condition over a class's references, written for the store, with its values, and whether it calls the graph's
     * functions of casing: see {@link renderQuery}'s `casingStored`.
     */
    renderWhere<T>(
        fn: WhereFn<T>,
        target: TargetModel,
        casingStored?: boolean
    ): { where: string; bindings: Record<string, any>; callsStoredCasing?: boolean };

    /** Writes `$set` (and `$vectors`) to the node with id `$id` if it meets `where`. Returns `{found, applied, changed}`. */
    patchOne(model: FragmentModel, where?: string): GraphStatement;

    /** Writes each row of `$rows`, `{id, props, vectors}`, to its node. Returns `{id, found, changed}` per row. */
    patchMany(model: FragmentModel): GraphStatement;

    /** Saves fragments of several classes in one statement; returns the stamps before and after per class. */
    fragmentBatch(groups: FragmentGroup[], options: SaveOptions<any>): GraphStatement;

    /**
     * A grouped read. The query may hold references and conditions, which the backend writes: with `casingStored` false,
     * on Oracle, with the casing written out (see {@link renderQuery}).
     */
    groups(
        model: FragmentModel,
        query: GroupQuery<any, any>,
        pathTargets: Map<string, IdentifiedFragment>,
        casingStored?: boolean
    ): GraphStatement;

    /** The nodes joined to a node by a relationship type in a direction, each once. */
    related(from: MatchedNode, type: string, direction: Direction, target: FragmentModel): GraphStatement;

    relate(
        from: MatchedNode,
        to: MatchedNode,
        type: string,
        properties: Record<string, any>,
        mode: RelateMode
    ): GraphStatement;

    unrelate(from: MatchedNode, to: MatchedNode, type: string): GraphStatement;

    unrelateAll(from: MatchedNode, type: string, direction: Direction): GraphStatement;

    /** The store's identity stamps, `{id, assignedAt, layout}`, oldest first: the shared module's statement. */
    storeStamps(): GraphStatement;

    /**
     * Mints the identity stamp unless it is there, `storeId` at `assignedAt` by a manager of `engine`: the shared
     * module's statement, bound.
     */
    assignStoreStamp(storeId: string, assignedAt: string, engine: string): GraphStatement;

    /**
     * A property ('version', or 'items', the newline-joined inventory) of the newest schema marker of the owner
     * `$scope`, as text: one row, or none when there is no marker.
     */
    schemaMarker(property: 'version' | 'items'): GraphStatement;

    /**
     * The scope of every schema marker, once each. In the store's own language, not Cypher, so a SQLite whose compiled
     * Cypher is refused still removes schema (see refuseCompiledCypherOn).
     */
    schemaScopes(): GraphStatement;

    /** The inventory keys a marker's stored `items` holds; undefined for none recorded (a marker that predates them). */
    markerItems(stored: string | null | undefined): string[] | undefined;

    /** Writes the owner `scope`'s marker, making it if it is not there, with `version` and `items`, applied now. */
    recordSchemaMarker(scope: string, version: string | null, items: string): GraphStatement;

    /** Removes every marker of the owner `$scope` but the newest: what a race before the marker's constraint left. */
    pruneSchemaMarkers(): GraphStatement;

    /**
     * Loads every node of the fragment, optionally filtered by a predicate over `n`. `tested` names the labels `where`
     * tests itself (a rendered query's labelsTested), which the statement needn't.
     */
    loadAllFragments(model: FragmentModel, where?: string, page?: Page, tested?: string[]): GraphStatement;

    /** Loads the node of the fragment whose id is the parameter `id`. */
    loadFragment(model: FragmentModel): GraphStatement;

    /** Counts the nodes of the fragment, optionally filtered by a predicate over `n`. Returns one number. */
    countFragments(model: FragmentModel, where?: string, tested?: string[]): GraphStatement;

    /** Loads every view whose root meets the view's requirements and, optionally, a predicate over `n`. */
    loadAllViews(
        model: GraphViewModel,
        where?: string,
        depth?: Record<string, number>,
        page?: Page,
        tested?: string[]
    ): GraphStatement;

    /** Loads the view whose root's id is the parameter `id`. */
    loadView(model: GraphViewModel, depth?: Record<string, number>): GraphStatement;

    /** Counts the views {@link loadAllViews} would load. Returns one number. */
    countViews(
        model: GraphViewModel,
        where?: string,
        depth?: Record<string, number>,
        tested?: string[]
    ): GraphStatement;

    /**
     * Deletes the root whose id is the parameter `id`, if it meets the optional predicate (and, for a view, the view's
     * requirements), with its relationships. A cascade, for a view only, deletes nodes the view reaches too, through
     * the relationships a save writes: every one, or with `DELETE_ORPHAN` those nothing outside the view still needs.
     * Returns the number of nodes deleted: the roots and every node the cascade took (#562).
     */
    delete(target: TargetModel, where?: string, cascade?: CascadeType): GraphStatement;

    /**
     * The reads a cascading {@link delete} of the same root runs first, one for each relationship to views of its own
     * class that the cascade follows: see {@link CascadeDepthCheck}. Empty when it follows none.
     */
    cascadeDepthChecks(target: TargetModel, where?: string): CascadeDepthCheck[];

    /** Deletes every root a load would find, with its relationships. Returns the number deleted. */
    deleteAll(target: TargetModel, where?: string, tested?: string[]): GraphStatement;

    /**
     * Loads the `$_k` nodes nearest `$_vector` by the vector index over a property, as fragments or views, each with its
     * score: `{value, score}`, nearest first. A SQL store's search is the shared module's plan (see nearestStatement),
     * which binds the vector itself, `search.vector`, under the name the plan gives it. `threshold`, `where` and the view's requirements filter after the search;
     * `limit` trims after the filter.
     */
    nearest(target: TargetModel, search: NearestSearch): GraphStatement;

    /**
     * Loads the nodes matching the text by the full-text index over properties, as fragments or views, each with its
     * relevance scaled so the best hit is 1, most relevant first: the shared module's search (`fullTextSearch`), joined
     * back to the store's own projection. Filters apply after the search; `limit` trims. A graph engine also cuts the hits
     * the index yields to `limit`, or ten times `limit` where a filter follows (FULL_TEXT_FILTERED_OVER_FETCH), before it
     * scales them.
     */
    matching(target: TargetModel, search: MatchingSearch): GraphStatement;

    /**
     * Where a store keeps a vector index as a table of its own (Oracle), or over its node table (Postgres): the statement
     * giving that table's name, on Postgres the size of the embeddings the index holds, for the index over the label's
     * property, one row, or none when the index was not made. Given `dimensions`, an index made for embeddings of another
     * size is taken as not made, where the store can't search it by a vector of that size. Undefined where the store
     * searches its own index by name.
     */
    vectorIndexTable?(label: string, property: string, dimensions?: number): GraphStatement;

    /**
     * Where the shared module plans a store's nearest search over what its catalog records of the vector index (SQLite):
     * the lookup of the index over the label's property, and what its rows say of it, for the search
     * (`NearestSearch.index`). Undefined elsewhere.
     */
    vectorIndex?(label: string, property: string): VectorIndexLookup;

    /**
     * Where a store records its full-text indexes in its catalog (Postgres, Oracle): the shared module's lookup of the
     * index over the label's properties, and what its rows say of it, for the search (`MatchingSearch.index`). Undefined
     * where the store searches its own index by name.
     */
    fullTextIndex?(label: string, properties: string[]): FullTextIndexLookup;

    /** Writes the object as one statement: see SaveStatementBuilder. */
    save(
        target: TargetModel,
        object: any,
        options?: SaveOptions<any>,
        createOnly?: boolean,
        registry?: ModelRegistry
    ): SaveStatement;

    /** The properties of the node with id `$id`: one row, or none when there is no such node. */
    heldProperties(model: FragmentModel): GraphStatement;

    /** The stamp the node with id `$id` carries ('-' for none); no row when there is no such node. */
    foundStamp(model: FragmentModel): GraphStatement;

    /** Whether a cause of the failure is the engine turning a statement away for contention. */
    contended(failure: unknown): boolean;
}

/**
 * The labels a full-text search's hits must have, as the shared module's search is asked for them: the label of the
 * index, `label`, first, then the root's others. The hits are narrowed by them before the scale, so the best of it is a
 * hit the search can return.
 */
export function searchedLabels(target: TargetModel, label: string): string[] {
    const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
    return [label, ...root.labels.filter((it) => it !== label)];
}
