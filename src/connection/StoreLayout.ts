import { DrivineError } from '@/DrivineError';
import { QuerySpecification } from '@/query/QuerySpecification';

/** What a store made by an earlier version needs, and how to give it, for the store layout 17 (drivine-cypher-spec#346). */
export const STORE_LAYOUT_URL = 'https://drivine.org/store-layout/17/';

/**
 * The error a statement fails with where it calls the graph's function of a list's text, `<graph>_list_text`, which
 * `toString()` of a list of open kind calls (drivine-cypher-spec#346), and the store has none: one made by an earlier
 * version, that no user with DDL rights has ensured since. Postgres says so as SQLSTATE 42883 (no such function), and
 * Oracle as ORA-00904 or ORA-06575; drivine4j and drivine-python say it in the same words. Undefined for any other
 * error, which is the statement's to report as it is.
 *
 * @param engine the store, as the error names it: `Postgres` or `Oracle`
 */
export function missingListText(
    e: unknown,
    engine: string,
    graph: string,
    spec?: QuerySpecification<unknown>
): DrivineError | undefined {
    const failure = e as { code?: string; errorNum?: number; message?: string };
    const named = (failure.message ?? '').toLowerCase().includes(`${graph}_list_text`.toLowerCase());
    const noSuchFunction = failure.code === '42883' || failure.errorNum === 904 || failure.errorNum === 6575;
    if (!named || !noSuchFunction) {
        return undefined;
    }
    return new DrivineError(
        `The ${engine} graph '${graph}' has no function ${graph}_list_text, which toString() of a list calls: the store ` +
            `was made by an earlier version of Drivine, and needs ensuring by a user with DDL rights - see ${STORE_LAYOUT_URL}`,
        e as Error,
        spec
    );
}

/**
 * The error the first connection to a graph fails with where its store is of an earlier version and the user may not
 * make it this version's: Postgres refuses the ensuring block's DDL as SQLSTATE 42501 (insufficient privilege), as for
 * a read-only user of a store made before the list's text function (drivine-cypher-spec#346). drivine4j and
 * drivine-python say it in the same words. Undefined for any other error.
 */
export function ensuringRefused(e: unknown, engine: string, graph: string): DrivineError | undefined {
    if ((e as { code?: string }).code !== '42501') {
        return undefined;
    }
    return new DrivineError(
        `The ${engine} graph '${graph}' is of an earlier version of Drivine's store, which this user may not bring up to ` +
            `date (${(e as Error).message}): it needs ensuring by a user with DDL rights - see ${STORE_LAYOUT_URL}`,
        e as Error
    );
}
