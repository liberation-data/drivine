import { GraphBackend, Page } from '@/backend/GraphBackend';
import { RenderedQuery } from '@/dsl/QueryRenderer';
import { sortCollections } from '@/dsl/CollectionSorts';
import { IndexAdvicePolicy, QueryIndexAdvisor } from '@/dsl/QueryIndexAdvisor';
import { QueryFn, WhereFn } from '@/dsl/Refs';
import { ClassKind } from '@/annotation/Metadata';
import { DrivineError } from '@/DrivineError';
import {
    FragmentRow,
    GraphObjectMapper,
    heldTagsOf,
    keepLoadRecord,
    packedTextOf,
    ViewRow
} from '@/mapper/GraphObjectMapper';
import { RelationshipModel, TargetModel } from '@/model/RelationshipModel';
import { CascadeType } from '@/manager/CascadeType';
import { SaveOptions } from '@/manager/SaveOptions';
import { MatchingOptions, NearestOptions, Scored } from '@/manager/Scored';
import { PatchOptions, PatchResult } from '@/manager/PatchResult';
import { splitVectors } from '@/backend/VectorWrites';
import { boundIdOf, idOf, loadRecordOf, propsOf, storedValue } from '@/backend/SaveStatementBuilder';
import { NullPolicy } from '@/manager/NullPolicy';
import { ObjectUtils } from '@/utils/ObjectUtils';
import { whenNotContended } from '@/manager/Contention';
import { TransactionContextHolder } from '@/transaction/TransactonContextHolder';
import { StaleObjectException } from '@/manager/StaleObjectException';
import { Stamps } from '@/model/Stamps';
import { SaveStatement } from '@/backend/SaveStatement';
import { FragmentGroup } from '@/backend/FragmentBatchStatement';
import { GraphStatement } from '@/backend/GraphStatement';
import { DatabaseRegistry } from '@/connection/DatabaseRegistry';
import { FalkorDbConnectionProvider } from '@/connection/falkordb/FalkorDbConnectionProvider';
import { TransactionMode } from '@/connection/TransactionMode';
import { NonAtomicBatchException } from '@/manager/NonAtomicBatchException';
import { StaleInBatch } from '@/manager/StaleInBatch';
import { EdgeOperations } from '@/manager/EdgeOperations';
import { GroupOperations } from '@/manager/GroupOperations';
import { ConstraintManager } from '@/schema/ConstraintManager';
import { IndexManager } from '@/schema/IndexManager';
import { CYPHER_LOWER_COPIES, LowerCopyCatalog } from '@/schema/LowerCopyCatalog';
import { lowered, loweredQuery, loweredWhere } from '@/dsl/LowerCopyLookups';
import { scopeOf } from '@/dsl/ModelScope';
import { FragmentModel } from '@/model/FragmentModel';
import { SchemaExecutor } from '@/schema/SchemaExecutor';
import { rangesPerProperty, SchemaGrammar, schemaGrammarFor, SchemaItem } from '@/schema/SchemaGrammar';
import { OracleBackend } from '@/backend/oracle/OracleBackend';
import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { PostgresBackend } from '@/backend/postgres/PostgresBackend';
import { SqliteBackend } from '@/backend/sqlite/SqliteBackend';
import { ensuredFirst, ensureStore } from '@/manager/EnsuredStore';
import { StoreIdentity, StoreIdentityResolver } from '@/store/StoreIdentity';
import { DrivineLogger } from '@/logger';
import { ModelRegistry } from '@/model/ModelRegistry';
import { NodeIdIndexCheck } from '@/schema/NodeIdIndexCheck';
import { PersistenceManager } from '@/manager/PersistenceManager';
import { SearchIndex, VectorIndex } from '@/cypher/SharedCypherCompiler';
import { ClassRef, ClassType, QuerySpecification } from '@/query/QuerySpecification';
import { cypherStatement } from '@/query/Statement';
import { columnValue } from '@/backend/postgres/PostgresStatement';
import { exactKey, HandedBack, isSqlBackend, lookupId, NO_NODE, readBackKey } from '@/backend/sql/NodeIds';
import { rootOf } from '@/backend/sql/SqlSaves';
import { SchemaPlan, SchemaPlanning } from '@/schema/SchemaPlan';

/**
 * Loads, saves and deletes decorated objects. It keeps nothing between calls: what a call does depends only on its
 * arguments and what is in the store.
 *
 * A filter is a Cypher predicate over the node, which statements call `n`: `"n.name STARTS WITH $prefix"`. Values
 * go in `bindings`, never into the predicate's text.
 */
/** How a load filters, and how deep it follows recursive relationships. */
export interface LoadOptions {
    /** A Cypher predicate over the root, `n`. */
    where?: string;
    bindings?: Record<string, any>;
    /** maxDepth overrides for this load, by relationship field name. */
    depth?: Record<string, number>;
}

/** A filter as a load takes it: a Cypher predicate over `n`, LoadOptions, or a query over the class's references. */
export type Filter<T> = string | LoadOptions | QueryFn<T>;

/** A predicate the caller wrote, as the store reads it: see GraphBackend's `written`. */
function written(
    backend: GraphBackend,
    where: string | undefined,
    bindings: Record<string, any> = {}
): string | undefined {
    return where ? backend.written(where, bindings) : where;
}

/**
 * A load's filter, depth and page. `indexed` is what a query over references may read its filter through (see
 * SchemaGrammar's labelledIndexes); `tested`, the root labels its filter then tests itself. With `casingStored` false, a
 * query over references writes the casing out (see GraphBackend's renderQuery).
 */
function loadOptions<T>(
    where: Filter<T> | undefined,
    bindings: Record<string, any>,
    target: TargetModel,
    backend: GraphBackend,
    indexed: SchemaItem[] = [],
    casingStored: boolean = true
): Required<LoadOptions> & { page: Page; tested: string[]; query?: RenderedQuery } {
    if (typeof where === 'function') {
        const query = backend.renderQuery(where, target, indexed, casingStored);
        return {
            where: query.where as string,
            bindings: query.bindings,
            depth: checkedDepth(query.depth),
            page: { orderBy: query.orderBy, skip: query.skip, limit: query.limit },
            tested: query.labelsTested ?? [],
            query
        };
    }
    const options = typeof where === 'object' ? where : { where, bindings };
    return {
        where: written(backend, options.where, options.bindings) as string,
        bindings: options.bindings ?? {},
        depth: checkedDepth(options.depth ?? {}),
        page: {},
        tested: []
    };
}

function checkedDepth(depth: Record<string, number>): Record<string, number> {
    for (const [field, it] of Object.entries(depth)) {
        if (!Number.isInteger(it) || it < 1) {
            throw new DrivineError(`The depth of ${field} must be a whole number of at least 1.`);
        }
    }
    return depth;
}

/** A filter for a statement that neither orders nor pages: a count, a delete. */
function filterOnly<T>(
    where: string | QueryFn<T> | undefined,
    bindings: Record<string, any>,
    target: TargetModel,
    backend: GraphBackend,
    what: string,
    indexed: SchemaItem[] = [],
    casingStored: boolean = true
): { where?: string; bindings: Record<string, any>; tested: string[]; query?: RenderedQuery } {
    if (typeof where !== 'function') {
        return { where: written(backend, where, bindings), bindings, tested: [] };
    }
    const options = loadOptions(where, bindings, target, backend, indexed, casingStored);
    if (options.query?.paged) {
        throw new DrivineError(`A ${what} takes a query's where, not an order, skip, limit or seek.`);
    }
    return options;
}

/** How many times `update` loads and applies its change before a stale save is thrown. */
export const UPDATE_ATTEMPTS = 3;

/** How many rows of a patchAll go to one statement. */
export const PATCH_ROWS = 1000;

/** How many fragments of a saveAll go to one statement. */
export const BATCH_ROWS = 1000;

/** The row a save statement returns: see SaveStatement. */
interface SaveResult {
    found: string;
    now: string;
    related: { before: { id: any; stamp: string }[]; after: { id: any; stamp: string }[] }[];
}

/** A statement of a saveAll, and what its result is handed back to. */
interface BatchEntry<T> {
    spec: GraphStatement;
    view?: { object: T; statement: SaveStatement };
    groups?: FragmentGroup[];
}

/** Text in the order of its code units, as the ids of a batch's rows are taken in. */
function inOrder(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The groups of a batch in the order of their classes' names, and the objects of each in the order of their ids, so
 * that two batches over the same nodes take their locks in the same order whatever order they were given in. Objects
 * of one id keep the order they were given in.
 */
function lockOrdered(groups: FragmentGroup[]): FragmentGroup[] {
    return [...groups]
        .sort((a, b) => inOrder(a.model.type.name, b.model.type.name))
        .map((group) => ({
            model: group.model,
            objects: [...group.objects].sort((a, b) =>
                inOrder(String(idOf(group.model, a)), String(idOf(group.model, b)))
            )
        }));
}

/** The groups of a batch statement, split so that no statement holds more than `size` rows. */
function chunked(groups: FragmentGroup[], size: number): FragmentGroup[][] {
    const chunks: FragmentGroup[][] = [];
    let current: FragmentGroup[] = [];
    let rows = 0;
    for (const group of groups) {
        for (let start = 0; start < group.objects.length; start += size) {
            const objects = group.objects.slice(start, start + size);
            if (rows + objects.length > size && current.length) {
                chunks.push(current);
                current = [];
                rows = 0;
            }
            current.push({ model: group.model, objects });
            rows += objects.length;
        }
    }
    if (current.length) {
        chunks.push(current);
    }
    return chunks;
}

export class StatelessGraphObjectManager {
    /** The manager's statements run through it, once the backend's store is made where it has one to make. */
    readonly persistenceManager: PersistenceManager;

    /** Relationships on their own, between stored nodes: see EdgeOperations. */
    readonly edges: EdgeOperations;
    /** Grouped reads: see GroupOperations. */
    readonly groups: GroupOperations;

    /** What an ordered query with no range index to seek into does: see IndexAdvicePolicy. */
    indexAdvice: IndexAdvicePolicy = 'WARN';
    /** Checks ordered queries for a range index; `refresh` it after making indexes as the application runs. */
    readonly indexAdvisor: QueryIndexAdvisor;

    private readonly logger = new DrivineLogger(StatelessGraphObjectManager.name);
    private warnedNonAtomic = false;
    /** See `lowerCopies`: null where the store keeps no record of them. */
    private lowerCopyCatalog?: LowerCopyCatalog | null;
    /** Whether a session was found to call the Oracle graph's functions of casing: see casingCallable. */
    private casingFound = false;
    private identity?: Promise<StoreIdentity>;

    private readonly mapper: GraphObjectMapper;

    constructor(
        persistenceManager: PersistenceManager,
        readonly backend: GraphBackend,
        readonly registry: ModelRegistry
    ) {
        this.persistenceManager = backend.ensuring
            ? ensuredFirst(persistenceManager, backend.ensuring)
            : persistenceManager;
        this.mapper = new GraphObjectMapper(registry);
        this.indexAdvisor = new QueryIndexAdvisor(
            () => this.indexes,
            () => this.constraints,
            () => rangesPerProperty(persistenceManager.type)
        );
        this.edges = new EdgeOperations(
            registry,
            async <R>(statement: GraphStatement) =>
                this.whenUncontended(async () => this.persistenceManager.getOne<R>(statement.spec())),
            async (statement: GraphStatement) => this.persistenceManager.query(statement.spec()),
            this.mapper,
            backend,
            (model) => this.used({ kind: 'NODE_FRAGMENT', model })
        );
        this.groups = new GroupOperations(
            registry,
            async (statement: GraphStatement) => this.persistenceManager.query(statement.spec()),
            this.mapper,
            backend,
            async (model, where) =>
                lowered(where, scopeOf({ kind: 'NODE_FRAGMENT', model }), await this.filledCopies(model)),
            (model) => this.used({ kind: 'NODE_FRAGMENT', model }),
            async () => this.casingCallable()
        );
    }

    /** Range indexes of this manager's database: made idempotently, outside any transaction. */
    get indexes(): IndexManager {
        return new IndexManager(this.schemaPlanning());
    }

    /** Uniqueness constraints of this manager's database: made idempotently, outside any transaction. */
    get constraints(): ConstraintManager {
        return new ConstraintManager(this.schemaPlanning());
    }

    /**
     * The shared module's schema plan of this manager's store, with how its statements run here: schema statements and
     * listings on a connection of their own, outside any transaction, and the marker's through this manager's
     * persistence manager, Cypher where the plan says it is compiled.
     */
    schemaPlanning(): SchemaPlanning {
        const executor = this.schemaExecutor();
        const copies = this.lowerCopies();
        const pm = this.persistenceManager;
        return {
            plan: new SchemaPlan(this.backend.moduleStore.store, this.backend.moduleStore.graph),
            database: pm.database,
            host: {
                run: async (statement, parameters, once) => executor.run(statement, parameters, once),
                marker: async (statement, parameters, compiled, rows) => {
                    const spec = new QuerySpecification<any>(compiled ? cypherStatement(statement) : statement).bind(
                        parameters
                    );
                    if (!rows) {
                        await pm.execute(spec);
                        return [];
                    }
                    return (await pm.query(spec)).map(columnValue);
                },
                ...(copies
                    ? {
                          readLowerCopies: async () => copies.storedCopies(),
                          fillLowerCopies: async (label: string, properties: string[]) =>
                              copies.fillIn(label, properties, true)
                      }
                    : {}),
                changed: () => {
                    this.indexAdvisor.refresh();
                    if (this.backend instanceof OracleBackend) {
                        OracleIndexedProperties.changed(this.backend.graph.name);
                    }
                },
                ...(this.backend instanceof OracleBackend
                    ? { casingStored: async () => executor.casingStored((this.backend as OracleBackend).graph.name) }
                    : {})
            }
        };
    }

    /**
     * The stable identity of the store this manager works on, minted in the store on first sight: equal for two
     * managers when, and only when, they look at the same data. Resolved once per manager.
     */
    async storeIdentity(): Promise<StoreIdentity> {
        if (!this.identity) {
            this.identity = new StoreIdentityResolver(this.persistenceManager, this.backend, this.constraints)
                .resolve()
                .catch((e) => {
                    this.identity = undefined;
                    throw e;
                });
        }
        return this.identity;
    }

    /** Which database this manager works on. */
    get database(): string {
        return this.persistenceManager.database;
    }

    /**
     * Loads every object of the class, optionally filtered: `where` is a Cypher predicate over the root, `n`, with
     * values in `bindings`. Give a LoadOptions instead to override a recursive relationship's maxDepth for this load.
     */
    async loadAll<T>(type: ClassRef<T>, filter?: Filter<T>, bindings: Record<string, any> = {}): Promise<T[]> {
        const target = this.modelOf(type);
        const where = await this.lookups(filter, target);
        const indexed = await this.filterIndexes(where);
        const options = await this.casingChecked(
            (casingStored) => loadOptions(where, bindings, target, this.backend, indexed, casingStored),
            (it) => it.query?.callsStoredCasing
        );
        if (options.query?.ordered.length) {
            await this.indexAdvisor.check(
                this.indexAdvice,
                target.kind === 'GRAPH_VIEW' ? target.model.root : target.model,
                options.query.ordered,
                options.query.seeks ? 'seek' : 'orderBy',
                options.query.pinned
            );
        }
        if (target.kind === 'GRAPH_VIEW') {
            const rows = await this.persistenceManager.query<ViewRow>(
                this.backend
                    .loadAllViews(target.model, options.where, options.depth, options.page, options.tested)
                    .spec(options.bindings)
            );
            const views = rows.map((row) => this.mapper.view<T>(target.model, row));
            sortCollections(views, options.query?.collectionSorts ?? []);
            return views;
        }
        const rows = await this.persistenceManager.query<FragmentRow>(
            this.backend
                .loadAllFragments(target.model, options.where, options.page, options.tested)
                .spec(options.bindings)
        );
        return rows.map((row) => this.mapper.fragment<T>(target.model, row));
    }

    async load<T>(type: ClassRef<T>, id: unknown, options: Pick<LoadOptions, 'depth'> = {}): Promise<T | undefined> {
        return (await this.loadRow(type, id, options.depth))?.object;
    }

    async count<T>(
        type: ClassRef<T>,
        given?: string | QueryFn<T>,
        bindings: Record<string, any> = {}
    ): Promise<number> {
        const target = this.modelOf(type);
        const where = await this.lookups(given, target);
        const indexed = await this.filterIndexes(where);
        const filter = await this.casingChecked(
            (casingStored) => filterOnly(where, bindings, target, this.backend, 'count', indexed, casingStored),
            (it) => it.query?.callsStoredCasing
        );
        const statement =
            target.kind === 'GRAPH_VIEW'
                ? this.backend.countViews(target.model, filter.where, {}, filter.tested)
                : this.backend.countFragments(target.model, filter.where, filter.tested);
        return this.persistenceManager.getOne<number>(statement.spec(filter.bindings));
    }

    /**
     * The nodes nearest `vector` by the fragment's @VectorIndex field (a view's root's), as fragments or views, each with
     * its score, nearest first. A view's required relationships, `threshold` and `where` filter after the search, so a
     * search can return fewer than `topK`: `searchK` widens it.
     */
    async loadNearest<T>(type: ClassRef<T>, vector: number[], options: NearestOptions<T>): Promise<Scored<T>[]> {
        const target = this.modelOf(type);
        const filter = await this.condition(target, options.where, options.bindings);
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const { property, similarity }: { property: string; similarity: 'COSINE' | 'EUCLIDEAN' } = this.searchedVector(
            root,
            options
        );
        const label = options.partitionLabel ?? root.labels[0];
        const statement = this.backend.nearest(target, {
            label,
            table: await this.vectorTable(label, property, vector.length),
            property,
            similarity,
            where: filter.where,
            threshold: options.threshold !== undefined,
            k: options.searchK ?? options.topK,
            limit: options.searchK !== undefined ? options.topK : undefined,
            depth: options.depth,
            dimensions: vector.length,
            ...(options.partitionLabel !== undefined ? { partitionLabel: options.partitionLabel } : {}),
            index: await this.vectorIndex(label, property),
            vector
        });
        const rows = await this.persistenceManager.query<{ value: any; score: number }>(
            statement.spec({
                ...filter.bindings,
                _vector: vector,
                _threshold: options.threshold
            })
        );
        return rows.map((row) => ({
            value:
                target.kind === 'GRAPH_VIEW'
                    ? this.mapper.view<T>(target.model, row.value)
                    : this.mapper.fragment<T>(target.model, row.value),
            score: row.score
        }));
    }

    /**
     * The nodes matching `text` by the fragment's @FullTextIndex (a view's root's), as fragments or views, each with its
     * relevance, scaled so the best hit is 1, most relevant first. The text is the engine's full-text query language
     * (Lucene on Neo4j), passed as it is: escape user input yourself. On FalkorDB it is read as Lucene's and rewritten in
     * RediSearch's syntax, and a text with no word to look for, such as `-only`, is refused, as on the SQL stores.
     *
     * On Neo4j, Memgraph and FalkorDB, `topK` also bounds the hits the index yields, since each is held to scale the
     * scores: `topK` of them, or ten times `topK` where a `where`, a view's required relationships or paths, or a label
     * beyond the first filter them (see MatchingOptions.topK).
     */
    async loadMatching<T>(type: ClassRef<T>, text: string, options: MatchingOptions<T>): Promise<Scored<T>[]> {
        const target = this.modelOf(type);
        const filter = await this.condition(target, options.where, options.bindings);
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const indexes = root.fullTextIndexes;
        const chosen = options.property
            ? indexes.find((it) => it.includes(root.graphProperties.get(options.property!) ?? options.property!))
            : indexes.length === 1
            ? indexes[0]
            : undefined;
        if (!chosen) {
            throw new DrivineError(
                indexes.length
                    ? `${root.type.name} declares ${indexes.length} full-text indexes; name a property of the one to search.`
                    : `${root.type.name} declares no @FullTextIndex to search.`
            );
        }
        // A whole number too large for a JS number to hold exactly is written as one it can, or in exponent form.
        if (!Number.isSafeInteger(options.topK) || options.topK < 1) {
            throw new DrivineError('topK must be a whole number from 1 to Number.MAX_SAFE_INTEGER.');
        }
        const statement = this.backend.matching(target, {
            label: root.labels[0],
            properties: chosen,
            text,
            index: await this.fullTextIndex(root.labels[0], chosen),
            where: filter.where,
            threshold: options.threshold !== undefined,
            limit: options.topK,
            depth: options.depth
        });
        const rows = await this.persistenceManager.query<{ value: any; score: number }>(
            statement.spec({ ...filter.bindings, _threshold: options.threshold })
        );
        return rows.map((row) => ({
            value:
                target.kind === 'GRAPH_VIEW'
                    ? this.mapper.view<T>(target.model, row.value)
                    : this.mapper.fragment<T>(target.model, row.value),
            score: row.score
        }));
    }

    /**
     * Writes the object as one statement: its root, merged on its id, with every property that is not null, and for a
     * view each related node and the relationship to it. Relationships are added, never removed, except those of the
     * fields named in `options.replace`. Returns the object.
     *
     * With `options.from`, the object as it was loaded, the save of a changed copy of it is checked against what
     * `from` holds: its stamp, and on Neo4j each field of its root (see SaveOptions.from).
     *
     * Outside a transaction, a save the engine turns away because another writer held what it writes is run again,
     * after a pause. Inside one, it fails, and the transaction's owner decides.
     */
    async save<T extends object>(object: T, options: SaveOptions<T> = {}): Promise<T> {
        const { from, ...rest }: SaveOptions<T> = options;
        if (from == null) {
            return (await this.write(object, rest, false))!;
        }
        // Everything is checked before anything is written: that the object is a copy of what it was loaded as.
        const target = this.modelOf(object.constructor as ClassType);
        const loaded = this.loadedAs(target, object, from);
        const model = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const root: any = target.kind === 'GRAPH_VIEW' ? (object as any)[target.model.rootField] : object;
        // Checked against the stamp from was loaded with, whatever the copy carries, as update checks its save.
        const own = root[model.stampField!];
        root[model.stampField!] = loaded.stamp;
        try {
            return (await this.write(
                object,
                { ...rest, loaded: loaded.root, loadedProperties: packedTextOf(loaded.root) },
                false
            ))!;
        } catch (failure) {
            root[model.stampField!] = own;
            throw failure;
        }
    }

    /**
     * Makes the object's node only if no node has its id, in one statement, as `save` would make it. When one has,
     * nothing at all is written and undefined is returned: it is then for `update` to merge into what is there.
     * An object that carries a stamp was loaded, and is refused.
     */
    async create<T extends object>(object: T): Promise<T | undefined> {
        return this.write(object, {}, true);
    }

    /**
     * Loads the object, applies `change`, and writes what the change altered: the root's fields that differ, a field
     * set to null cleared, and for a view each relationship list that lost an item replaced (lists that only grew are
     * added to). The save is checked against the stamp that was loaded; if the node changed meanwhile, it is loaded
     * again and the change applied again, `attempts` times in all, then StaleObjectException is thrown. Without a
     * `@NodeStamp` field a change by another writer is not noticed. On Neo4j, whose reads take no snapshot, a load can
     * be handed another writer's stamp with the data from before its write, so the save compares each field of the
     * root as it was loaded too: each field's value, each property bag key by key, and the @NodeLabels field.
     *
     * `change` may change the object it is given or return a copy, but not give it another id or class. Returns the
     * saved object, or undefined when there is no such node or it is deleted meanwhile. A related node is written
     * whole, as `save` writes it.
     */
    async update<T extends object>(
        type: ClassRef<T>,
        given: unknown,
        change: (loaded: T) => T | void | Promise<T | void>,
        attempts: number = UPDATE_ATTEMPTS
    ): Promise<T | undefined> {
        const target = this.modelOf(type);
        const root = rootOf(target);
        const id = this.lookupId(target, given);
        if (id === NO_NODE) {
            return undefined;
        }
        for (let attempt = 1; ; attempt++) {
            const found = await this.loadRow(type, id);
            if (found === undefined) {
                return undefined;
            }
            const loaded = found.object;
            const before = ObjectUtils.deepCopy(loaded);
            // The root as loaded keeps its load's record, which a change that returns a copy is saved by (#811, #815).
            keepLoadRecord(rootObjectOf(target, before), rootObjectOf(target, loaded));
            const changed = ((await change(loaded)) ?? loaded) as T;
            // The root's properties as the load read them, which the save compares a packed field with.
            const loadedProperties = (target.kind === 'GRAPH_VIEW' ? found.row?.root?.props : found.row?.props) ?? {};
            const options: SaveOptions<any> = { ...this.changeOf(target, before, changed), loadedProperties };
            try {
                return await this.write(changed, options, false);
            } catch (failure) {
                // By value (see readBackKey): the save's id is the loaded object's, another Date than a Date id given,
                // or the text an id given as text is.
                if (
                    !(failure instanceof StaleObjectException) ||
                    readBackKey(failure.id, root) !== readBackKey(id, root) ||
                    attempt >= attempts
                ) {
                    throw failure;
                }
                if (failure.deleted) {
                    return undefined;
                }
            }
        }
    }

    /**
     * Writes named fields of the node with the id, if it meets `options.where`, in one statement, without loading it.
     * It never makes a node, is not checked against a stamp, and hands none back: a node it changed has a new stamp,
     * so an object loaded before is refused when saved. On a view, the fields are its root's.
     */
    async patch<T>(type: ClassRef<T>, given: unknown, options: PatchOptions<T>): Promise<PatchResult> {
        const target = this.modelOf(type);
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const set: Record<string, any> = {};
        const named = [...Object.keys(options.set ?? {}), ...(options.clear ?? [])];
        this.assertPatchable(root, named);
        for (const field of named) {
            set[root.graphProperties.get(field) ?? field] = storedValue(
                options.set?.[field],
                root.jsonPacked.has(field)
            );
        }
        // After the fields are checked, so a patch no store takes is refused whatever its id finds.
        const id = this.lookupId(target, given);
        if (id === NO_NODE) {
            // A null id, or text that is no value of the id's type, finds no node (#773): nothing is run.
            return { found: false, applied: false, changed: false };
        }
        const filter = await this.condition(
            target,
            await this.lookups(options.where, target, loweredWhere),
            options.bindings
        );
        const statement = this.backend.patchOne(root, filter.where);
        const split = splitVectors(root, set);
        return this.whenUncontended(async () =>
            this.persistenceManager.getOne<PatchResult>(
                statement.spec({ ...filter.bindings, id, set: split.props, vectors: split.vectors })
            )
        );
    }

    /**
     * Writes named fields of many nodes, each where its node is there, making none. One result per object, in order.
     * `only` or `except` is required: to write every field, save. Under NullPolicy.IGNORE, the default, a named field
     * that is null is left as the store has it. For a view the fields are its root's; its relationships aren't written.
     */
    async patchAll<T extends object>(
        objects: T[],
        options: { only?: string[]; except?: string[]; nullPolicy?: NullPolicy }
    ): Promise<PatchResult[]> {
        if (!objects.length) {
            return [];
        }
        if (!options.only === !options.except) {
            throw new DrivineError(
                'patchAll needs only or except, not both. To write every field of an object, save it.'
            );
        }
        const type = objects[0].constructor as ClassType;
        if (objects.some((it) => it.constructor !== type)) {
            throw new DrivineError(`patchAll takes objects of one class; the first is a ${type.name}.`);
        }
        const target = this.modelOf(type);
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        this.assertPatchable(root, options.only ?? []);
        const fragmentOf = (it: any): any => (target.kind === 'GRAPH_VIEW' ? it[target.model.rootField] : it);
        const keep = (field: string): boolean =>
            options.only ? options.only.includes(field) : !options.except!.includes(field);
        const rows = objects.map((object) => {
            const fragment = fragmentOf(object);
            const id = fragment?.[root.nodeIdField!];
            if (id == null) {
                throw new DrivineError(`A ${root.type.name} to patch has no ${root.nodeIdField}.`);
            }
            const fields = Object.fromEntries(
                Object.entries(fragment).filter(
                    ([field]) =>
                        keep(field) &&
                        field !== root.nodeIdField &&
                        field !== root.stampField &&
                        !root.propertyBags.some((bag) => bag.field === field) &&
                        root.nodeLabels?.field !== field
                )
            );
            // A field unchanged since a SQL store's load written as the store held it, as a save writes it (#811).
            const held = isSqlBackend(this.backend) ? heldTagsOf(fragment) : undefined;
            return {
                id,
                // The id as a save binds it: unchanged since the load, the tag the store held it as (#815).
                bound: held ? boundIdOf(root, fragment, held) : id,
                ...splitVectors(root, propsOf(root, fields, [], options.nullPolicy === NullPolicy.CLEAR, held))
            };
        });
        // Each id by its value (see exactKey): a Date is one id by its time, and an id held as loaded by its tag.
        const ids = rows.map((it) => it.bound);
        if (new Set(ids.map(exactKey)).size !== ids.length) {
            throw new DrivineError('patchAll takes each id once.');
        }
        // In order of id, so that two calls over the same nodes take their locks in the same order.
        const sorted = [...rows].sort((a, b) => inOrder(String(a.id), String(b.id)));
        const results = new HandedBack<PatchResult>(root);
        // Each statement bound before the first runs: one a SQL store refuses (a NaN) is refused with none written.
        const statements: QuerySpecification<PatchResult & { id: any }>[] = [];
        for (let start = 0; start < sorted.length; start += PATCH_ROWS) {
            const rows = sorted
                .slice(start, start + PATCH_ROWS)
                .map(({ bound, ...row }: (typeof sorted)[number]) => ({ ...row, id: bound }));
            statements.push(this.backend.patchMany(root).spec({ rows }));
        }
        for (const statement of statements) {
            const found = await this.whenUncontended(async () => this.persistenceManager.query(statement));
            found.forEach((it) => results.set(it.id, { found: it.found, applied: it.found, changed: it.changed }));
        }
        return ids.map((id) => results.get(id)!);
    }

    /**
     * Saves many objects, fragments and views of any classes, together. Fragments go in one statement (per 1,000),
     * each merged on its id; a view is a statement of its own, as `save` writes it. Outside a transaction of the
     * caller's, the statements run in one transaction, so a failure leaves nothing written; inside one, they join it.
     * The fragments' classes go in the order of their names and the rows of each in the order of their ids, so that two
     * batches over the same nodes take their locks in the same order.
     *
     * A fragment's stamp is not checked: a batch only adds, and a fragment with a stale stamp is written all the same,
     * keeping the stamp it had. A view that carries a stamp is checked as `save` checks it, and a stale one throws
     * StaleObjectException, the batch then writing nothing. FalkorDB has no transactions: a batch of more than one
     * statement runs statement by statement in WARN mode, and is refused with NonAtomicBatchException in STRICT.
     *
     * `replace` applies to views: a batch holding a fragment is refused with it. `from` is `save`'s alone, and is
     * refused here. Returns the objects, in order.
     */
    async saveAll<T extends object>(objects: T[], options: Omit<SaveOptions<T>, 'from'> = {}): Promise<T[]> {
        if ((options as SaveOptions<T>).from != null) {
            throw new DrivineError(
                'saveAll takes no from: a batch holds many objects. Save a changed copy with save(edited, { from }).'
            );
        }
        const fragments = new Map<Function, FragmentGroup>();
        const views: T[] = [];
        for (const object of objects) {
            const target = this.modelOf(object.constructor as ClassType);
            // A view, or a fragment with a property bag, whose entries no row of a batch can carry, is a statement of
            // its own.
            if (target.kind === 'GRAPH_VIEW' || target.model.propertyBags.length || target.model.nodeLabels) {
                views.push(object);
            } else {
                if (options.replace) {
                    throw new DrivineError(`replace applies to views. The batch holds a ${target.model.type.name}.`);
                }
                const group = fragments.get(target.model.type) ?? { model: target.model, objects: [] };
                group.objects.push(object);
                fragments.set(target.model.type, group);
            }
        }
        const statements: BatchEntry<T>[] = [];
        for (const chunk of chunked(lockOrdered([...fragments.values()]), BATCH_ROWS)) {
            statements.push({
                spec: this.backend.fragmentBatch(chunk, options),
                groups: chunk
            });
        }
        for (const view of views) {
            const statement = this.backend.save(
                this.modelOf(view.constructor as ClassType),
                view,
                options,
                false,
                this.registry
            );
            statements.push({ spec: statement, view: { object: view, statement } });
        }
        const results = await this.runBatch(statements.map((it) => it.spec));
        results.forEach((rows, i) => {
            const entry: BatchEntry<T> = statements[i];
            if (entry.view) {
                this.handBack(entry.view.object, entry.view.statement, rows[0]);
            } else {
                this.handBackFragments(entry.groups!, rows[0]);
            }
        });
        return objects;
    }

    /**
     * Deletes the object whose root has the id, with the root's relationships. A view's root is deleted only if it
     * meets the view's requirements, and `where`, a predicate over `n`, when given. A cascade deletes nodes the view
     * reaches too, through the relationships a save writes: it leaves what a read-only field loads. Returns the number
     * of nodes deleted: the root and every node the cascade took, as drivine4j counts them (#562); without a cascade, 1,
     * or 0 when there was none.
     *
     * A view that contains itself is deleted as it loads: every level of it, and what each level holds. A cascade that
     * finds a node one level below such a relationship's maxDepth is refused before anything is written, rather than
     * leave that node and all it holds.
     */
    async delete<T>(
        type: ClassRef<T>,
        given: unknown,
        options: { where?: string | WhereFn<T>; bindings?: Record<string, any>; cascade?: CascadeType } = {}
    ): Promise<number> {
        const target = this.modelOf(type);
        const id = this.lookupId(target, given);
        if (id === NO_NODE) {
            return 0;
        }
        const filter = await this.condition(target, options.where, options.bindings);
        const statement = this.backend.delete(target, filter.where, options.cascade);
        const bindings = { ...filter.bindings, id };
        if (options.cascade === CascadeType.DELETE_ALL || options.cascade === CascadeType.DELETE_ORPHAN) {
            await this.refuseCascadeBelowDepth(target, filter.where, bindings);
        }
        return this.persistenceManager.getOne<number>(statement.spec(bindings));
    }

    /**
     * Deletes every object a load with the same filter would find: its root, with the root's relationships. Without a
     * filter, every one. Returns the number deleted.
     */
    async deleteAll<T>(
        type: ClassRef<T>,
        given?: string | QueryFn<T>,
        bindings: Record<string, any> = {}
    ): Promise<number> {
        const target = this.modelOf(type);
        const where = await this.lookups(given, target);
        const indexed = await this.filterIndexes(where);
        const filter = await this.casingChecked(
            (casingStored) => filterOnly(where, bindings, target, this.backend, 'delete', indexed, casingStored),
            (it) => it.query?.callsStoredCasing
        );
        return this.persistenceManager.getOne<number>(
            this.backend.deleteAll(target, filter.where, filter.tested).spec(filter.bindings)
        );
    }

    /**
     * The table a store keeps a vector index in, where it keeps one and the index was made for embeddings of the size
     * `dimensions`, the size of the vector searched for.
     */
    private async vectorTable(label: string, property: string, dimensions: number): Promise<string | undefined> {
        if (!this.backend.vectorIndexTable) {
            return undefined;
        }
        const rows = await this.persistenceManager.query<string>(
            this.backend.vectorIndexTable(label, property, dimensions).spec()
        );
        return rows[0];
    }

    /**
     * What the store's catalog records of the vector index over the label's property, where the shared module plans the
     * search over it (SQLite): its size, and its side table where the record names one.
     */
    private async vectorIndex(label: string, property: string): Promise<VectorIndex | undefined> {
        const lookup = this.backend.vectorIndex?.(label, property);
        return lookup && lookup.found(await this.persistenceManager.query<any>(lookup.statement.spec()));
    }

    /** What the store's catalog records of the full-text index over the label's properties, where it keeps a record. */
    private async fullTextIndex(label: string, properties: string[]): Promise<SearchIndex | undefined> {
        const lookup = this.backend.fullTextIndex?.(label, properties);
        return lookup && lookup.found(await this.persistenceManager.query<any>(lookup.statement.spec()));
    }

    /** The object with the id, and the row it was mapped from; undefined when there is none. */
    private async loadRow<T>(
        type: ClassRef<T>,
        given: unknown,
        depth?: LoadOptions['depth']
    ): Promise<{ object: T; row: any } | undefined> {
        const target = this.modelOf(type);
        const id = this.lookupId(target, given);
        if (id === NO_NODE) {
            return undefined;
        }
        const statement =
            target.kind === 'GRAPH_VIEW'
                ? this.backend.loadView(target.model, depth)
                : this.backend.loadFragment(target.model);
        const rows = await this.persistenceManager.query<any>(statement.spec({ id }));
        if (rows.length > 1) {
            throw new DrivineError(`${rows.length} ${type.name} roots have the id ${String(id)}. An id is one node's.`);
        }
        if (!rows.length) {
            return undefined;
        }
        const object =
            target.kind === 'GRAPH_VIEW'
                ? this.mapper.view<T>(target.model, rows[0])
                : this.mapper.fragment<T>(target.model, rows[0]);
        return { object, row: rows[0] };
    }

    /**
     * The id a lookup of the target's root by `given` binds: read as the `@NodeId` field's type, on every store, and
     * NO_NODE where no node can have it, for which no statement is run (see NodeIds).
     */
    private lookupId(target: TargetModel, given: unknown): unknown {
        return lookupId(this.backend, target.kind === 'GRAPH_VIEW' ? target.model.root : target.model, given);
    }

    /**
     * Refuses, before anything is written, a cascading delete that would stop short of the nodes a relationship to
     * views of the same class reaches. The cascade follows such a relationship to its maxDepth; a node one level further
     * would have its relationship to a deleted node dropped and stay, with all it holds. The check is a read run before
     * the delete: on FalkorDB, which has no transactions, nothing else could stop the delete midway.
     */
    private async refuseCascadeBelowDepth(
        target: TargetModel,
        where: string | undefined,
        bindings: Record<string, any>
    ): Promise<void> {
        for (const check of this.backend.cascadeDepthChecks(target, where)) {
            const beyond = Number(await this.persistenceManager.getOne<number>(check.statement.spec(bindings)));
            if (beyond > 0) {
                const levels = check.maxDepth === 1 ? 'level' : 'levels';
                const nodes = beyond === 1 ? 'node' : 'nodes';
                throw new DrivineError(
                    `Cannot cascade-delete ${target.model.type.name} '${String(bindings.id)}': ${check.view}.${
                        check.field
                    } reaches ` +
                        `${check.maxDepth} ${levels} deep (maxDepth = ${check.maxDepth}), and ${beyond} ${nodes} below ` +
                        `that would be left behind. Raise maxDepth on ${check.field} to cover the deepest level. ` +
                        `Nothing was deleted.`
                );
            }
        }
    }

    /**
     * A condition as Cypher over the root, `n`, with its values: written from the class's references, with the casing
     * written out where the session may not call the graph's functions of casing (see {@link casingChecked}), or as given.
     */
    private async condition<T>(
        target: TargetModel,
        where: string | WhereFn<T> | undefined,
        bindings: Record<string, any> = {}
    ): Promise<{ where?: string; bindings: Record<string, any> }> {
        if (typeof where !== 'function') {
            return { where: written(this.backend, where, bindings), bindings };
        }
        return this.casingChecked(
            (casingStored) => this.backend.renderWhere(where, target, casingStored),
            (it) => it.callsStoredCasing
        );
    }

    /**
     * What `render` gives, a filter of the query DSL as the backend writes it: rendered again with `casingStored` false
     * where its terms call the graph's functions of casing (`calls`), which `toLower()` and `toUpper()` call on Oracle, and
     * the session may not call them, so they write the casing out, as a Cypher statement is compiled again, and the
     * lookups that ignore case aren't refused (drivine-cypher-spec#919). Asked only of a filter that calls them, as
     * drivine4j's `OracleSelect` asks of a fragment that calls them.
     */
    private async casingChecked<R>(
        render: (casingStored: boolean) => R,
        calls: (rendered: R) => boolean | undefined
    ): Promise<R> {
        const rendered = render(true);
        if (!calls(rendered) || (await this.casingCallable())) {
            return rendered;
        }
        return render(false);
    }

    /**
     * Whether a session of this manager's may call the Oracle graph's functions of casing, asked on a schema connection
     * (see SchemaExecutor's casingStored): true once found so, as OracleStoredFunctions remembers it, and true where the
     * store is not Oracle, or the manager has no connection of its own to ask on.
     */
    private async casingCallable(): Promise<boolean> {
        if (this.casingFound || !(this.backend instanceof OracleBackend)) {
            return true;
        }
        let executor: SchemaExecutor;
        try {
            executor = this.schemaExecutor();
        } catch {
            return true;
        }
        this.casingFound = await executor.casingStored(this.backend.graph.name);
        return this.casingFound;
    }

    /**
     * The root of `from`, the object as it was loaded, and the stamp it carries, which a save of `object`, a changed
     * copy of it, is checked against. Refuses a `from` that is the object saved itself, whose fields would then be the
     * changed ones and not those loaded, and one of another class, with another id, or with no stamp, as one of a class
     * with no @NodeStamp field has none. A copy may share an unchanged root with `from`.
     */
    private loadedAs(target: TargetModel, object: any, from: any): { root: any; stamp: string } {
        const name = object.constructor.name;
        if (from === object) {
            throw new DrivineError(
                `from is the ${name} saved itself, so it holds the changes, not what was loaded. Give the object as ` +
                    `it was loaded, and save a changed copy of it.`
            );
        }
        if (from.constructor !== object.constructor) {
            throw new DrivineError(
                `from is a ${from.constructor.name}, and the object saved a ${name}. Give the object as it was loaded.`
            );
        }
        const model = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const [root, loadedRoot] =
            target.kind === 'GRAPH_VIEW'
                ? [object[target.model.rootField], from[target.model.rootField]]
                : [object, from];
        if (root == null) {
            throw new DrivineError(`The ${name} saved has no root fragment.`);
        }
        if (loadedRoot == null) {
            throw new DrivineError(`The ${name} given as from has no root fragment.`);
        }
        const [loadedId, id] = [loadedRoot[model.nodeIdField!], root[model.nodeIdField!]];
        // By value (see readBackKey): a Date id may be given as its text, as a copy may hold it, and a Date's String has no
        // milliseconds.
        if (String(readBackKey(loadedId, model)) !== String(readBackKey(id, model))) {
            throw new DrivineError(
                `from is the ${name} '${String(loadedId)}', and the object saved '${String(id)}'. Give the object as ` +
                    `it was loaded.`
            );
        }
        if (!model.stampField) {
            throw new DrivineError(
                `${model.type.name} has no @NodeStamp field, so a save of a ${name} has no stamp to be checked ` +
                    `against what was loaded. Give it one, or save without from.`
            );
        }
        const stamp = loadedRoot[model.stampField];
        if (stamp == null) {
            throw new DrivineError(
                `The ${name} given as from carries no stamp, so nothing says what it was loaded with. Give it as it ` +
                    `was loaded, with its @NodeStamp field.`
            );
        }
        return { root: loadedRoot, stamp };
    }

    /**
     * What a change altered, as save options. The stamp the object was loaded with is put back, so the save is checked
     * against it whatever the change did with the object's.
     */
    private changeOf(target: TargetModel, before: any, changed: any): SaveOptions<any> {
        if (changed?.constructor !== before.constructor) {
            throw new DrivineError(
                `An update of a ${before.constructor.name} must leave it one, not a ${changed?.constructor?.name}.`
            );
        }
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const [rootBefore, rootAfter] =
            target.kind === 'GRAPH_VIEW'
                ? [before[target.model.rootField], changed[target.model.rootField]]
                : [before, changed];
        // By value (see readBackKey): the copy taken before the change holds a Date id as another Date, and a change may
        // give it as its text.
        if (readBackKey(rootAfter?.[root.nodeIdField!], root) !== readBackKey(rootBefore[root.nodeIdField!], root)) {
            throw new DrivineError(
                `An update of ${root.type.name} '${rootBefore[root.nodeIdField!]}' can't give it another id.`
            );
        }
        if (root.stampField) {
            rootAfter[root.stampField] = rootBefore[root.stampField];
        }
        const ignored = new Set([root.nodeIdField, root.stampField, ...root.transientFields]);
        const fields = new Set([...Object.keys(rootBefore), ...Object.keys(rootAfter)]);
        const only = [...fields].filter(
            (it) => !ignored.has(it) && !ObjectUtils.deepEqual(rootBefore[it], rootAfter[it])
        );
        if (only.some((it) => rootAfter[it] == null)) {
            for (const it of only) {
                rootAfter[it] = rootAfter[it] ?? null;
            }
        }
        const replace =
            target.kind === 'GRAPH_VIEW'
                ? target.model.relationships
                      .filter((rel) => {
                          const after = new Set(relatedIds(rel, changed[rel.field]));
                          return relatedIds(rel, before[rel.field]).some((it) => !after.has(it));
                      })
                      .map((rel) => rel.field)
                : [];
        // The root as loaded, before the change ran, which the save compares with the node where a read takes no snapshot.
        return { only, nullPolicy: NullPolicy.CLEAR, ...(replace.length ? { replace } : {}), loaded: rootBefore };
    }

    /**
     * Runs statements as one batch: joining the caller's transaction if there is one, otherwise in a transaction of
     * its own on one connection, rolled back on failure and run again when the engine turns it away for contention.
     * A checked save that finds its root stale (it returns no row) fails the batch. FalkorDB can't hold a transaction,
     * so there a batch of more than one statement is run statement by statement, or refused in STRICT mode.
     */
    private async runBatch(specs: GraphStatement[]): Promise<any[][]> {
        if (specs.length === 0) {
            return [];
        }
        const provider = DatabaseRegistry.getInstance().connectionProvider(this.persistenceManager.database);
        if (specs.length > 1 && provider instanceof FalkorDbConnectionProvider) {
            if (provider.transactionMode === TransactionMode.STRICT) {
                throw new NonAtomicBatchException('FalkorDB', specs.length);
            }
            this.warnNonAtomic(specs.length);
        }
        const runEach = async (query: (spec: GraphStatement) => Promise<any[]>): Promise<any[][]> => {
            const results: any[][] = [];
            for (const spec of specs) {
                const rows = await query(spec);
                if (spec instanceof SaveStatement && spec.expectedStamp != null && rows.length === 0) {
                    throw new StaleInBatch(spec);
                }
                results.push(rows);
            }
            return results;
        };
        try {
            if (TransactionContextHolder.getInstance().currentTransaction || specs.length === 1 || !provider) {
                return await this.whenUncontended(async () =>
                    runEach(async (spec) => this.persistenceManager.query(spec.spec()))
                );
            }
            // The batch runs on a connection of its own, past the persistence manager that makes the store first.
            if (this.backend.ensuring) {
                await ensureStore(this.persistenceManager, this.backend.ensuring);
            }
            return await this.whenUncontended(async () => {
                const connection = await provider.connect();
                try {
                    await connection.startTransaction();
                    const results = await runEach(async (spec) => {
                        try {
                            return await connection.query(spec.spec());
                        } catch (e) {
                            throw DrivineError.withRootCause(e as Error, spec.spec());
                        }
                    });
                    await connection.commitTransaction();
                    await connection.release();
                    return results;
                } catch (e) {
                    await connection.rollbackTransaction().catch(() => undefined);
                    await connection.release(e as Error);
                    throw e;
                }
            });
        } catch (failure) {
            if (failure instanceof StaleInBatch) {
                throw await this.staleObject(failure.statement);
            }
            throw failure;
        }
    }

    private warnNonAtomic(statements: number): void {
        if (!this.warnedNonAtomic) {
            this.warnedNonAtomic = true;
            this.logger.warn(
                `A batch of ${statements} statements runs statement by statement on FalkorDB, which has no ` +
                    `multi-statement transactions: a failure part way leaves what ran before it.`
            );
        }
    }

    /** Gives each fragment of a batch the stamp the batch left, as far as it was current. */
    private handBackFragments(groups: FragmentGroup[], result: { groups: SaveResult['related'] }): void {
        groups.forEach((group, i) => {
            if (!group.model.stampField) {
                return;
            }
            // Each id as it was given, or as the batch reads it back (see HandedBack), so a Date or bigint id matches
            // its node's.
            const found = new HandedBack(
                group.model,
                result.groups[i].before.map((it) => [it.id, it.stamp])
            );
            const now = new HandedBack(
                group.model,
                result.groups[i].after.map((it) => [it.id, it.stamp])
            );
            for (const object of group.objects) {
                const id = this.handedId(group.model, object);
                object[group.model.stampField] = Stamps.handedBack(
                    object[group.model.stampField],
                    found.get(id) ?? '',
                    now.get(id)!
                );
            }
        });
    }

    /**
     * Under NullPolicy.CLEAR, a root with property bags is read first for the keys it holds, so that a save removes the
     * entries a bag no longer has: one more statement, which writes nothing.
     */
    private async withHeldKeys<T extends object>(object: T, options: SaveOptions<T>): Promise<SaveOptions<T>> {
        if (options.nullPolicy !== NullPolicy.CLEAR) {
            return options;
        }
        const target = this.modelOf(object.constructor as ClassRef);
        const root = target.kind === 'GRAPH_VIEW' ? target.model.root : target.model;
        const rootObject: any = target.kind === 'GRAPH_VIEW' ? (object as any)[target.model.rootField] : object;
        const reads = root.propertyBags.length || (root.nodeLabels && !root.nodeLabels.members);
        if (!reads || rootObject?.[root.nodeIdField!] == null) {
            return options;
        }
        // Read by the id the save will find the node by: on a SQL store, the tag an unchanged id was loaded from (#815).
        const id = isSqlBackend(this.backend)
            ? boundIdOf(root, rootObject, loadRecordOf(rootObject, options))
            : rootObject[root.nodeIdField!];
        const held = await this.persistenceManager.query<Record<string, any>>(
            this.backend.heldProperties(root).spec({ id })
        );
        return { ...options, heldProperties: held[0] ?? {} };
    }

    /**
     * The record of which lowercased copies every node of a label has, which an index or constraint that ignores case
     * fills in, read and kept for this manager: none for a store with no schema grammar, or not registered.
     */
    private lowerCopies(): LowerCopyCatalog | undefined {
        if (this.lowerCopyCatalog === undefined) {
            try {
                const grammar = this.schemaGrammar();
                const executor = this.schemaExecutor();
                this.lowerCopyCatalog = new LowerCopyCatalog(
                    async (statement, bindings, casingInline) => executor.run(statement, bindings, false, casingInline),
                    grammar.lowerCopies ?? CYPHER_LOWER_COPIES,
                    async () => this.storeIdentity()
                );
            } catch {
                this.lowerCopyCatalog = null;
            }
        }
        return this.lowerCopyCatalog ?? undefined;
    }

    /**
     * The filter, a query's case-insensitive comparisons of the root's `@CaseInsensitive` properties made comparisons
     * with their lowercased copies, where every node is known to have them (see LowerCopyLookups); a filter written as
     * Cypher or SQL as it is.
     */
    private async lookups<F>(
        where: F,
        target: TargetModel,
        written: typeof loweredQuery | typeof loweredWhere = loweredQuery
    ): Promise<F> {
        if (typeof where !== 'function') {
            return where;
        }
        const filled = await this.filledCopies(target.kind === 'GRAPH_VIEW' ? target.model.root : target.model);
        return written(where as any, target, filled) as F;
    }

    /** The `@CaseInsensitive` properties of the fragment whose copy every node of one of its labels is known to have. */
    private async filledCopies(root: FragmentModel): Promise<Set<string>> {
        const catalog = root.lowerCopied?.length ? this.lowerCopies() : undefined;
        return catalog ? catalog.filled(root.labels, root.lowerCopied) : new Set();
    }

    /** The schema grammar of this manager's store, over the graph its backend works on. */
    /**
     * The range indexes and uniqueness constraints a query over references may read its filter through, where the
     * store reads one through them (see SchemaGrammar's labelledIndexes): none for a filter given as a string, nor
     * elsewhere.
     */
    private async filterIndexes(where: unknown): Promise<SchemaItem[]> {
        if (typeof where !== 'function') {
            return [];
        }
        try {
            if (!this.schemaGrammar().labelledIndexes) {
                return [];
            }
        } catch {
            return [];
        }
        return this.indexAdvisor.indexed();
    }

    /** The schema grammar of the store, over the backend's graph on a SQL store (the default graph unless named). */
    private schemaGrammar(): SchemaGrammar {
        const backend = this.backend;
        return schemaGrammarFor(
            this.persistenceManager.type,
            backend instanceof OracleBackend || backend instanceof PostgresBackend || backend instanceof SqliteBackend
                ? backend.graph
                : undefined
        );
    }

    private schemaExecutor(): SchemaExecutor {
        const provider = DatabaseRegistry.getInstance().connectionProvider(this.persistenceManager.database);
        if (!provider) {
            throw new DrivineError(`No database is registered under ${this.persistenceManager.database}.`);
        }
        const ensuring = this.backend.ensuring;
        return new SchemaExecutor(
            provider,
            ensuring ? async () => ensureStore(this.persistenceManager, ensuring) : undefined
        );
    }

    /** The @VectorIndex field a nearest search uses, with its options checked. */
    private searchedVector(
        root: ReturnType<ModelRegistry['fragment']>,
        options: Omit<NearestOptions, 'where'>
    ): { property: string; similarity: 'COSINE' | 'EUCLIDEAN' } {
        const fields = [...root.vectorFields.entries()];
        const chosen = options.property
            ? fields.find(([field]) => field === options.property)
            : fields.length === 1
            ? fields[0]
            : undefined;
        if (!chosen) {
            throw new DrivineError(
                fields.length
                    ? `${root.type.name} declares ${fields.length} @VectorIndex fields; name the one to search with property.`
                    : `${root.type.name} declares no @VectorIndex field${
                          options.property ? ` ${options.property}` : ''
                      } to search.`
            );
        }
        // A whole number too large for a JS number to hold exactly is written as one it can, or in exponent form, as a
        // full-text search's topK is checked.
        if (!Number.isSafeInteger(options.topK) || options.topK < 1) {
            throw new DrivineError('topK must be a whole number from 1 to Number.MAX_SAFE_INTEGER.');
        }
        if (
            options.searchK !== undefined &&
            (!Number.isSafeInteger(options.searchK) || options.searchK < options.topK)
        ) {
            throw new DrivineError(
                `searchK must be a whole number from topK (${options.topK}) to Number.MAX_SAFE_INTEGER: a narrower ` +
                    'search only loses hits.'
            );
        }
        return chosen[1];
    }

    private assertPatchable(root: ReturnType<ModelRegistry['fragment']>, fields: string[]): void {
        const refused = fields.filter(
            (it) =>
                it === root.nodeIdField ||
                it === root.stampField ||
                root.transientFields.has(it) ||
                root.propertyBags.some((bag) => bag.field === it) ||
                root.nodeLabels?.field === it
        );
        if (refused.length) {
            throw new DrivineError(`A patch can't write ${refused.join(', ')} of ${root.type.name}.`);
        }
        if (new Set(fields).size !== fields.length) {
            throw new DrivineError('A patch names each field once.');
        }
    }

    /** Runs a write again when the engine turns it away for contention, unless inside a caller's transaction. */
    private async whenUncontended<R>(statement: () => Promise<R>): Promise<R> {
        return TransactionContextHolder.getInstance().currentTransaction
            ? statement()
            : whenNotContended(statement, (failure) => this.backend.contended(failure));
    }

    private async write<T extends object>(
        object: T,
        given: SaveOptions<T>,
        createOnly: boolean
    ): Promise<T | undefined> {
        const options = await this.withHeldKeys(object, given);
        const statement = this.backend.save(
            this.modelOf(object.constructor as ClassType),
            object,
            options,
            createOnly,
            this.registry
        );
        const run = async (): Promise<SaveResult[]> => this.persistenceManager.query<SaveResult>(statement.spec());
        let rows: SaveResult[];
        try {
            rows = TransactionContextHolder.getInstance().currentTransaction
                ? await run()
                : await whenNotContended(run, (failure) => this.backend.contended(failure));
        } catch (failure) {
            // Turned away every time while another writer held the node: for a checked save, the answer is the same
            // as for a stale one. Nothing was written; load again and re-apply.
            if (statement.expectedStamp != null && this.backend.contended(failure)) {
                throw new StaleObjectException(
                    statement.root.type,
                    statement.bindings.root.id,
                    statement.expectedStamp,
                    undefined,
                    false,
                    failure as Error
                );
            }
            throw failure;
        }
        if (!rows.length) {
            if (createOnly) {
                return undefined;
            }
            throw await this.staleObject(statement);
        }
        this.handBack(object, statement, rows[0]);
        return object;
    }

    /** Gives the object (its root, and its stamped related nodes) the stamps a save left, as far as each was current. */
    private handBack(object: any, statement: SaveStatement, result: SaveResult): void {
        this.handBackRelated(object, statement, result);
        if (statement.root.stampField) {
            // A store with no empty string (Oracle) says a node the save made was found as none.
            statement.rootObject[statement.root.stampField] = Stamps.handedBack(
                statement.expectedStamp,
                result.found ?? '',
                result.now
            );
        }
    }

    /**
     * Gives each related node of a stamped class the stamp the save left, as far as it was current: see
     * Stamps.handedBack. A node the save made (absent before) is handed its whole stamp.
     */
    private handBackRelated(object: any, statement: SaveStatement, result: SaveResult): void {
        statement.stampedModels.forEach((model, index) => {
            const { before, after }: SaveResult['related'][number] = result.related[index];
            // Each id as it was given, or as the save reads it back (see HandedBack), so a Date or bigint id matches
            // its node's.
            const found = new HandedBack(
                model,
                before.map((it) => [it.id, it.stamp])
            );
            const now = new HandedBack(
                model,
                after.map((it) => [it.id, it.stamp])
            );
            for (const node of this.nodesOf(object, model)) {
                const id = this.handedId(model, node);
                if (now.has(id)) {
                    node[model.stampField!] = Stamps.handedBack(
                        node[model.stampField!],
                        found.get(id) ?? '',
                        now.get(id)!
                    );
                }
            }
        });
    }

    /**
     * The id a save handed `node`'s stamp back under: on a SQL store the id as the save bound it (see boundIdOf), so a
     * node whose id is held as a date and one whose id is the date's text, both loaded as that text, are each handed
     * their own (#815).
     */
    private handedId(model: FragmentModel, node: any): any {
        const id = node[model.nodeIdField!];
        return id != null && isSqlBackend(this.backend) ? boundIdOf(model, node) : id;
    }

    /** The instances of a fragment class the object holds, at any depth, the root included. */
    private nodesOf(object: any, model: ReturnType<ModelRegistry['fragment']>, seen: Set<any> = new Set()): any[] {
        if (object == null || typeof object !== 'object' || seen.has(object)) {
            return [];
        }
        seen.add(object);
        if (object instanceof model.type) {
            return [object];
        }
        return Object.values(object).flatMap((value) =>
            Array.isArray(value)
                ? value.flatMap((it) => this.nodesOf(it, model, seen))
                : this.nodesOf(value, model, seen)
        );
    }

    private async staleObject(statement: SaveStatement): Promise<StaleObjectException> {
        const id = statement.bindings.root.id;
        // Read by the id the save found the node by: on a SQL store, the tag an unchanged id was loaded from (#815).
        const found = await this.persistenceManager.query<string>(
            this.backend.foundStamp(statement.root).spec({ id: statement.rootIdBound ?? id })
        );
        return new StaleObjectException(
            statement.root.type,
            id,
            statement.expectedStamp!,
            found.length ? found[0] : undefined,
            found.length === 0
        );
    }

    /** The model of the class an operation names, which is then used on this manager's database (#858). */
    private modelOf(ref: ClassRef): TargetModel {
        const target = this.targetOf(ref);
        this.used(target);
        return target;
    }

    private targetOf(ref: ClassRef): TargetModel {
        // The registry models a class as one it can construct; an abstract one is loaded as its subtypes.
        const type = ref as ClassType;
        switch (this.registry.kindOf(type)) {
            case ClassKind.NODE_FRAGMENT:
                return { kind: 'NODE_FRAGMENT', model: this.registry.fragment(type) };
            case ClassKind.GRAPH_VIEW:
                return { kind: 'GRAPH_VIEW', model: this.registry.view(type) };
            default:
                throw new DrivineError(`${ref.name} is not a @NodeFragment or @GraphView.`);
        }
    }

    /** `target` is used on this manager's database: NodeIdIndexCheck checks the fragments it reads and writes there (#858). */
    private used(target: TargetModel): void {
        NodeIdIndexCheck.used(this.database, target);
    }
}

/** The ids of the nodes a relationship field's value leads to. */
function relatedIds(rel: RelationshipModel, value: any): any[] {
    const related = rel.related;
    const into = related.kind === 'RELATIONSHIP_FRAGMENT' ? related.model.target : related;
    const root = into.kind === 'GRAPH_VIEW' ? into.model.root : into.model;
    return [value ?? []].flat().map((item: any) => {
        const node = related.kind === 'RELATIONSHIP_FRAGMENT' ? item?.[related.model.targetField] : item;
        const fragment = into.kind === 'GRAPH_VIEW' ? node?.[into.model.rootField] : node;
        // By value (see readBackKey): a loaded Date id is another Date, or the text a related object was given.
        return readBackKey(fragment?.[root.nodeIdField!], root);
    });
}

/** The root of an object of the target: a view's root, or the fragment itself. */
function rootObjectOf(target: TargetModel, object: any): any {
    return target.kind === 'GRAPH_VIEW' ? object?.[target.model.rootField] : object;
}
