import { DrivineError } from '@/DrivineError';
import { cypherCompilerModule } from '@/cypher/SharedCypherCompiler';
import { GraphStatement } from '@/backend/GraphStatement';

/** A store as the shared module names one in a `storeStatements` request. */
export type ModuleStore = 'postgres' | 'oracle' | 'sqlite' | 'neo4j' | 'memgraph' | 'falkordb';

/**
 * The statements of each node's stamp, `(:DrivineStore {key: 'singleton'})`, as the module writes them: what makes it
 * where it is not there, what reads every stamp, and what a first connection asks of a graph to judge its layout.
 */
export interface StampStatements {
    /** What makes the table the stamp is written to, on a SQL store; null on a graph engine. */
    prepare: string | null;
    /** Writes the stamp unless one is there: binds what {@link stampParameters} gives. */
    assignIfAbsent: string;
    /** Each stamp, `{id, assignedAt, layout}`, oldest first. */
    readStamps: string;
    /** One row where the graph holds a node other than Drivine's own, none where it doesn't. */
    foreignNodes: string;
    /** Gives the stamp this layout: binds what {@link restampParameters} gives. Null where there is one layout. */
    restampLayout: string | null;
    /** The objects an earlier layout may have left, `{name, type}` each. Null where there is one layout. */
    layoutObjects: string | null;
    /** What keeps the stamp's key unique, in order. */
    constraint: string[];
}

/** The statements of the schema marker, `(:_DrivineSchema {scope})`, as the module writes them. */
export interface MarkerStatements {
    /** What makes the table the marker is written to, on a SQL store; null on a graph engine. */
    prepare: string | null;
    /** The newest marker's `version` or `items` of the scope `$scope`, as text: one row, or none. */
    read: { version: string; items: string };
    /** Writes the scope's marker, making it where there is none: binds what {@link markerParameters} gives. */
    merge: string;
    /** Removes each marker of `$scope` but the newest. */
    deleteAllButNewest: string;
    /** Removes each marker of `$scope`. */
    delete: string;
    /** The scope of every marker, once each; null where the store's Cypher reads them. */
    scopes: string | null;
    /** What a stored inventory opens with, so an empty one reads back empty and not absent: `items:` on Oracle. */
    itemsMark: string;
    /** What keeps a scope's marker one, in order. */
    constraint: string[];
}

/**
 * On Oracle and Postgres, the statement that finds whether a session may call each of the graph's functions, by compiler
 * flag: on Postgres the one flag `listTextStored`, whose probe gives a row only where JIT won't fire on the function too.
 */
export interface StoredFunctions {
    /** For each compiler flag, the statement that calls every function the flag lets the compiler call. */
    probes: Record<string, string>;
    /**
     * For each compiler flag, each function it gates by its name, and a statement that calls that one alone, so a session
     * found to call none is told which it lacks (drivine-cypher-spec#346).
     */
    functions?: Record<string, Record<string, string>>;
    /**
     * The Oracle error numbers that mean a probe's function may not be called. Postgres's are SQLSTATEs, which nothing
     * here reads: its one probe is asked once for a pool, and any error leaves its flag off.
     */
    noFunction: number[];
}

/**
 * On Postgres, the session the module's compiled statements are planned for (drivine-cypher-spec#697): JIT off, as the
 * planned cost of the compiler's SQL, its untaken branches counted, passes any threshold, and JIT then compiles
 * statements that gain nothing from it. A library opens each connection of its own with {@link options}, before any of
 * the user's own, and runs {@link statements} on a connection the application hands it.
 */
export interface PostgresSession {
    /** The startup options, `-c jit_above_cost=-1`. */
    options: string;
    /** The same settings as statements, for a connection opened elsewhere. */
    statements: string[];
}

/**
 * The store's own statements, as the shared module writes them (its `storeStatements` request, drivine-cypher-spec#107,
 * #135), so TypeScript makes, stamps and marks a store with drivine4j's and drivine-python's statements, byte for byte,
 * and keeps no copy of its own. `store.yaml` and `marker.yaml` pin every one.
 */
export interface StoreStatements {
    /** The store as a stamp names it: `POSTGRES`, `SQLITE`. */
    engine: string;
    /** The store layout a stamp of it records. */
    layout: number;
    /** On a SQL store, what makes the graph's tables, indexes and functions, each safe to run again. */
    ddl?: string[];
    /** On Postgres and Oracle, the block that makes them where the store's version is not the module's. */
    ensuring?: string | null;
    /** On Oracle, what makes each of the graph's functions. */
    functions?: string[];
    /** On Oracle, each function's version, as its `-- drivine:<hash>` says, by name. */
    versions?: Record<string, string>;
    /** On Oracle and Postgres, see {@link StoredFunctions}. */
    storedFunctions?: StoredFunctions;
    /**
     * On Oracle, the statements a library runs once on each connection as it opens it, before any other: text compared
     * and sorted by its code points whatever the session's `NLS_COMP` and `NLS_SORT` (drivine-cypher-spec#372). On
     * Postgres, a {@link PostgresSession}.
     */
    session?: string[] | PostgresSession;
    /**
     * On Oracle, the query that lists the graph's labelled indexes, a row each, `{kind, label, properties}`: what a
     * library tells the compiler of as `indexedProperties` (drivine-cypher-spec#432, see `OracleIndexedProperties`).
     */
    labelled?: string;
    /**
     * On SQLite, what raises the store's write floor, each safe to run again: run in its transaction just before each
     * statement or save that writes a moment in a time zone by name, so an earlier Drivine, which would write one back
     * with its zone lost, is refused its updates (liberation-data/drivine-cypher-spec#255; see SqliteConnection's
     * raiseFloor).
     */
    raiseFloor?: string[];
    stamp: StampStatements;
    marker: MarkerStatements;
}

/** Each store's statements by store and graph: the module writes them alike each time it is asked. */
const asked = new Map<string, StoreStatements>();

/** The statements of `store`, over the graph named `graph` on a SQL store. */
export function storeStatements(store: ModuleStore, graph?: string): StoreStatements {
    const key = `${store}\u0000${graph ?? ''}`;
    let statements = asked.get(key);
    if (!statements) {
        statements = answer<StoreStatements>(store, graph, {});
        asked.set(key, statements);
    }
    return statements;
}

/**
 * Why the module refuses `graph` as the name of a graph on `store`, in its words, which the spec's `store.yaml`
 * `refusals` pin; none where it takes it, its statements then kept for {@link storeStatements}. drivine4j's
 * `SqlGraph.refusal`, which asks the module too.
 */
export function graphRefusal(store: ModuleStore, graph: string): string | undefined {
    const key = `${store}\u0000${graph}`;
    if (asked.has(key)) {
        return undefined;
    }
    const given = ask(store, graph, {});
    if ('error' in given) {
        return String(given.error);
    }
    asked.set(key, given as StoreStatements);
    return undefined;
}

/**
 * What the stamp's `assignIfAbsent` binds: its key, `storeId`, `assignedAt` and layout, as the module gives them, and the
 * engine `engine`, the manager's own type, which names a store the module writes no statements of too (Neptune), as
 * drivine4j binds it. The module has no clock or random source, so the id and the moment are this process's.
 */
export function stampParameters(
    store: ModuleStore,
    graph: string | undefined,
    storeId: string,
    assignedAt: string,
    engine: string
): Record<string, any> {
    return { ...parameters(store, graph, { stampParameters: { storeId, assignedAt } }), engine };
}

/** What the stamp's `restampLayout` binds. */
export function restampParameters(store: ModuleStore, graph: string | undefined): Record<string, any> {
    return parameters(store, graph, { restamp: true });
}

/**
 * What the marker's `merge` binds: the scope, its version, its inventory `items` (newline-joined keys) as the store holds
 * it, and `appliedAt`, the moment in milliseconds.
 */
export function markerParameters(
    store: ModuleStore,
    graph: string | undefined,
    scope: string,
    version: string | null,
    items: string,
    appliedAt: number
): Record<string, any> {
    return parameters(store, graph, { markerParameters: { scope, version, items, appliedAt } });
}

/** The inventory keys a marker's stored `items` holds, read past its mark; undefined where none was recorded. */
export function markerItems(statements: StoreStatements, stored: string | null | undefined): string[] | undefined {
    if (stored == null) {
        return undefined;
    }
    const mark = statements.marker.itemsMark;
    const items = mark && stored.startsWith(mark) ? stored.slice(mark.length) : stored;
    return items === '' ? [] : items.split('\n');
}

/** Each lowering the module wrote, by graph, value, flag and variable: it writes them alike each time it is asked. */
const lowerings = new Map<string, string>();

/**
 * On Oracle, the CLOB `value`, SQL, lowered as compiled `toLower()` lowers it, as the module writes it (its
 * `storeStatements` `lowering` request, drivine-cypher-spec#919): with `casingStored`, a call of the graph's
 * `<graph>_lower`; without, the module's casing written out, the same text, for a session that may not call the graph's
 * functions of casing. With `into`, a CLOB variable, the PL/SQL statement that sets it to that, `value` then a CLOB
 * variable too: `v := <graph>_lower(t);`, or `SELECT … INTO v FROM DUAL;`. The fill of the lowercased copies writes and
 * compares each copy by the first, and the write block sets each copy by the second (drivine4j's `OracleDdl.lowered` and
 * `loweredInto`), so no library writes the casing itself.
 */
export function oracleLowering(graph: string, value: string, casingStored: boolean, into?: string): string {
    const key = [graph, value, casingStored, into ?? ''].join('\u0000');
    let lowering = lowerings.get(key);
    if (lowering === undefined) {
        lowering = answer<{ lowering: string }>('oracle', graph, {
            lowering: { value, casingStored, ...(into !== undefined ? { into } : {}) }
        }).lowering;
        lowerings.set(key, lowering);
    }
    return lowering;
}

function parameters(store: ModuleStore, graph: string | undefined, asking: Record<string, any>): Record<string, any> {
    return answer<{ parameters: Record<string, any> }>(store, graph, asking).parameters;
}

/** The module's answer to a `storeStatements` request; its error thrown. */
function answer<T>(store: ModuleStore, graph: string | undefined, asking: Record<string, any>): T {
    const given = ask(store, graph, asking);
    if ('error' in given) {
        throw new DrivineError(`The shared module wrote no statements for the ${store} store: ${given.error}`);
    }
    return given as T;
}

/** The module's answer to a `storeStatements` request: the statements, or `{error}`. */
function ask(store: ModuleStore, graph: string | undefined, asking: Record<string, any>): Record<string, any> {
    const request = { storeStatements: { store, ...(graph !== undefined ? { graph } : {}), ...asking } };
    const given = JSON.parse(cypherCompilerModule().compile(JSON.stringify(request)));
    return given && typeof given === 'object' ? given : {};
}

/**
 * A backend's statements of the store's stamp and its schema marker, the module's for `store` (StoreStatements), each
 * made a statement of the backend's own by `statement`, so its rows are read as the backend reads any.
 */
export class StampAndMarker {
    constructor(
        private readonly store: ModuleStore,
        private readonly graph: string | undefined,
        private readonly statement: (text: string, bindings?: Record<string, any>) => GraphStatement
    ) {}

    private get statements(): StoreStatements {
        return storeStatements(this.store, this.graph);
    }

    /** The store's identity stamps, `{id, assignedAt, layout}`, oldest first. */
    storeStamps(): GraphStatement {
        return this.statement(this.statements.stamp.readStamps);
    }

    /** Writes the identity stamp unless it is there, minted `storeId` at `assignedAt` by a manager of `engine`. */
    assignStoreStamp(storeId: string, assignedAt: string, engine: string): GraphStatement {
        return this.statement(
            this.statements.stamp.assignIfAbsent,
            stampParameters(this.store, this.graph, storeId, assignedAt, engine)
        );
    }

    /** The newest marker of the scope `$scope`'s `version` or `items`, as text: one row, or none. */
    schemaMarker(property: 'version' | 'items'): GraphStatement {
        return this.statement(this.statements.marker.read[property]);
    }

    /** The scope of every marker, once each; undefined where the store's Cypher reads them. */
    schemaScopes(): GraphStatement | undefined {
        const scopes = this.statements.marker.scopes;
        return scopes == null ? undefined : this.statement(scopes);
    }

    /** See {@link markerItems}. */
    markerItems(stored: string | null | undefined): string[] | undefined {
        return markerItems(this.statements, stored);
    }

    /** Writes the scope's marker, made where there is none, with `version` and `items`, applied now. */
    recordSchemaMarker(scope: string, version: string | null, items: string): GraphStatement {
        return this.statement(
            this.statements.marker.merge,
            markerParameters(this.store, this.graph, scope, version, items, Date.now())
        );
    }

    /** Removes every marker of the scope `$scope` but the newest. */
    pruneSchemaMarkers(): GraphStatement {
        return this.statement(this.statements.marker.deleteAllButNewest);
    }
}
