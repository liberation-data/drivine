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
    /**
     * Whether it calls the graph's functions of casing, `<graph>_lower`, `<graph>_lower_short`, `<graph>_upper` and
     * `<graph>_upper_short`, which compiled `toLower()` and `toUpper()` call (drivine-cypher-spec#919). The object manager
     * renders a query DSL filter again to write the casing out where the session may not call them (see the manager's
     * `casingChecked`), so this is said only of a statement it couldn't render again.
     */
    casing?: boolean;
}

/**
 * One of Drivine's own statements on Oracle as written a second time, for a session that may not call the graph `graph`'s
 * functions of casing, which the first form calls: the lowering of each copy written out rather than a call of
 * `<graph>_lower` (drivine-cypher-spec#919). The fill of the lowercased copies and a block that writes them are written so;
 * the connection runs the form its session may, as it finds when the statement runs (see OracleConnection). `text` is
 * built only where it is run. drivine4j's `CasingStatement`.
 */
export interface CasingInline {
    graph: string;
    text: () => string;
}

/**
 * How a SQLite search that reads an index's side table brings the table up to date first, as the shared module plans it
 * (liberation-data/drivine-cypher-spec#834): a full-text index's FTS5 table (`SearchPlan`) or a vector index's packed
 * embeddings (`VectorPlan`). The connection runs `behind`, a read, and only where it gives 1 runs `statements`, then the
 * search, all three in one snapshot of the file. Where `statements` can't write, on a connection that can't write, a
 * file another connection keeps locked, or one written since the snapshot began, it runs `without()` in their place, or
 * the search itself where there is no `without` (see SqliteConnection's `searched`).
 */
export interface SearchCatchUp {
    behind: string;
    statements: string[];
    /**
     * A full-text search planned again with no FTS5 table, which reads no part of the index, slower and never stale:
     * planned only where it is run, as a catch-up that can't write is rare. Absent from a vector search, which is right
     * without its catch-up: it reads each node queued since by its JSON, only slower.
     */
    without?: () => GraphStatement;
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
        /** What a SQLite search runs first to catch an index's side table up, where it reads one. */
        readonly catchUp?: SearchCatchUp,
        /** On Oracle, the statement as written for a session that may not call the graph's functions of casing. */
        readonly casingInline?: CasingInline
    ) {}

    spec<T>(more: Record<string, any> = {}): QuerySpecification<T> {
        // Drivine's own statement: its JSON keeps a whole number's digits where the store reads it so.
        const spec = new QuerySpecification<T>(this.text).bind({ ...this.bindings, ...more }).exactIntegers();
        if (this.catchUp) {
            spec.catchesUp(this.catchUp);
        }
        if (this.casingInline) {
            spec.writesCasingOutAs(this.casingInline);
        }
        return this.calls ? spec.callsStoredFunctions(this.calls) : spec;
    }
}
