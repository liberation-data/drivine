import { QuerySpecification } from '@/query/QuerySpecification';

/**
 * The stored functions of the Oracle graph `graph` a statement calls, as the shared module's fragments in it say
 * (`SqlFragments.callsStoredNullsEqual`, `callsStoredEra`, `callsStoredTemporalArithmetic`): the connection makes sure
 * the session may call them before it runs the statement (see OracleConnection).
 */
export interface StoredFunctionCalls {
    graph: string;
    nullsEqual: boolean;
    era: boolean;
    temporalArithmetic: boolean;
}

/**
 * How a SQLite full-text search that reads its index's FTS5 table brings the table up to date first, as the shared
 * module plans it (liberation-data/drivine-cypher-spec#834, SearchPlan): the connection runs `behind`, a read, and only
 * where it gives 1 runs `statements`, then the search, all three in one snapshot of the file. Where `statements` can't
 * write, on a connection that can't write, a file another connection keeps locked, or one written since the snapshot
 * began, it runs `without()` in their place: the same search planned with no FTS5 table, which reads no part of the
 * index, slower and never stale (see SqliteConnection's `searched`).
 */
export interface FullTextCatchUp {
    behind: string;
    statements: string[];
    /** The search planned again with no FTS5 table: planned only where it is run, as a catch-up that can't write is rare. */
    without: () => GraphStatement;
}

/**
 * A statement a backend generated, and the parameters it binds.
 */
export class GraphStatement {
    constructor(
        readonly text: string,
        readonly bindings: Record<string, any> = {},
        /** The stored functions it calls, on Oracle, where it calls any. */
        readonly calls?: StoredFunctionCalls,
        /** What a SQLite full-text search runs first to catch its FTS5 table up, where it reads one. */
        readonly catchUp?: FullTextCatchUp
    ) {}

    spec<T>(more: Record<string, any> = {}): QuerySpecification<T> {
        // Drivine's own statement: its JSON keeps a whole number's digits where the store reads it so.
        const spec = new QuerySpecification<T>(this.text).bind({ ...this.bindings, ...more }).exactIntegers();
        if (this.catchUp) {
            spec.catchesUpFullText(this.catchUp);
        }
        return this.calls ? spec.callsStoredFunctions(this.calls) : spec;
    }
}
