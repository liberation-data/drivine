import { QuerySpecification } from '@/query/QuerySpecification';
import { errorChain } from '@/utils/ErrorChain';

/** The GQL status a failure carries, as {@link DrivineError} gives it: see its fields. */
export interface GqlStatus {
    gqlStatus: string | null;
    gqlCauses: readonly string[];
    neo4jCode: string | null;
}

/**
 * What Drivine throws. A statement that fails as it runs, where Neo4j would fail it too, says so alike on every store,
 * by the GQL status Neo4j gives the failure: {@link gqlStatus}, {@link gqlCauses} and {@link neo4jCode}. A caller tells
 * one failure from another by these, never by the words of the message, which differ from store to store.
 */
export class DrivineError extends Error {
    readonly rootCause?: Error;
    readonly spec?: QuerySpecification<any>;

    /**
     * The GQLSTATE of the failure, as Neo4j gives it for the same statement over the same row (`22G03`, `22012`,
     * `25N13`): on Neo4j, the driver's; on Postgres, Oracle and SQLite, the code a statement compiled from Cypher fails
     * with (the Cypher spec's fail channel, liberation-data/drivine-cypher-spec#1019), or the code of a store's own error
     * that Neo4j raises too (integer division by zero, a uniqueness constraint broken). `DRIVINE_NOT_HELD` where Neo4j
     * answers the statement and this store can't hold the value or work it out: that is Drivine's own, never one of
     * Neo4j's. On Memgraph and Neptune, whatever their driver gives; null where there is none, as on FalkorDB, and for
     * every other failure.
     */
    readonly gqlStatus: string | null;

    /**
     * The GQLSTATE of each cause beneath {@link gqlStatus}, in Neo4j's order (`['22N01']` under `22G03`, a type
     * mismatch): empty where the failure has none, or no GQL status at all.
     */
    readonly gqlCauses: readonly string[];

    /**
     * Neo4j's error code for the failure, as its driver reports it beside the GQLSTATE
     * (`Neo.ClientError.Statement.TypeError`): on Neo4j the driver's, on a SQL store the one Neo4j gives the same failure.
     * Null where {@link gqlStatus} is `DRIVINE_NOT_HELD`, which is no error of Neo4j's, or null.
     */
    readonly neo4jCode: string | null;

    /** The error this one was raised for, as ES2022 names it: the same as {@link rootCause}. */
    declare readonly cause?: unknown;

    static withRootCause(cause: Error, spec?: QuerySpecification<any>): DrivineError {
        return new DrivineError(undefined, cause, spec);
    }

    /**
     * `gql` gives the failure's GQL status; left out, it is the status of the first error beneath that has one: a
     * DrivineError's, or the Neo4j driver's own error's.
     */
    constructor(message?: string, rootCause?: Error, spec?: QuerySpecification<any>, gql?: GqlStatus) {
        if (!message && rootCause && rootCause.message) {
            super(rootCause.message);
        } else {
            super(message);
        }
        if (rootCause !== undefined) {
            // As `super(message, { cause })` sets it on ES2022, which the project's target library predates.
            Object.defineProperty(this, 'cause', {
                value: rootCause,
                writable: true,
                configurable: true,
                enumerable: false
            });
        }
        this.rootCause = rootCause;
        this.spec = spec;
        const status = gql ?? gqlStatusBeneath(rootCause);
        this.gqlStatus = status?.gqlStatus ?? null;
        this.gqlCauses = status?.gqlCauses ?? [];
        this.neo4jCode = status?.neo4jCode ?? null;
    }
}

/**
 * The GQL status of the first error in `failure`'s chain that has one: a DrivineError's, or the Neo4j driver's error's
 * (which Memgraph's and Neptune's are too): its GQLSTATE, the GQLSTATE of each GQL error beneath it by its `cause`, in
 * order, and its code. Read off each error's fields alone, never its words.
 */
function gqlStatusBeneath(failure: unknown): GqlStatus | undefined {
    for (const it of errorChain(failure) as any[]) {
        if (it instanceof DrivineError && it.gqlStatus !== null) {
            return { gqlStatus: it.gqlStatus, gqlCauses: it.gqlCauses, neo4jCode: it.neo4jCode };
        }
        if (neo4jDriverError(it)) {
            const beneath = errorChain(it).slice(1) as any[];
            const end = beneath.findIndex((cause) => !gqlError(cause));
            return {
                gqlStatus: it.gqlStatus,
                gqlCauses: (end < 0 ? beneath : beneath.slice(0, end)).map((cause) => cause.gqlStatus as string),
                neo4jCode: typeof it.code === 'string' ? it.code : null
            };
        }
    }
    return undefined;
}

/**
 * Whether `it` is the Neo4j driver's `Neo4jError`, whose GQL status the driver gives from 5.27: told by its name and
 * fields, as Drivine loads the driver only where a graph engine is used, never in a page.
 */
function neo4jDriverError(it: any): boolean {
    return it?.name === 'Neo4jError' && typeof it.gqlStatus === 'string';
}

/** Whether `it` is one of the Neo4j driver's GQL errors, by which it chains a failure's causes. */
function gqlError(it: any): boolean {
    return (it?.name === 'GQLError' || it?.name === 'Neo4jError') && typeof it.gqlStatus === 'string';
}
