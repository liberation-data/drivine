import { DrivineError } from '@/DrivineError';
import { QuerySpecification } from '@/query/QuerySpecification';

/** The store layout the module's statements mark a graph with, as the node table's comment names it. */
export const STORE_LAYOUT = 'drivine:23';

/**
 * What a store made by an earlier version needs, and how to give it, for the store layout {@link STORE_LAYOUT}: the page
 * of the current layout, as drivine4j's `NeedsEnsuring.PAGE` is.
 */
export const STORE_LAYOUT_URL = `https://drivine.org/store-layout/${STORE_LAYOUT.substring('drivine:'.length)}/`;

/**
 * The graph's functions compiled SQL calls that a store made by an earlier version may lack, by the suffix of their
 * name: what calls each, and the store layout it came with. A Postgres graph gains each where it is ensured.
 */
const STORE_FUNCTIONS: ReadonlyArray<{ suffix: string; calledBy: string; layout: number }> = [
    // toString() of a list of open kind, on Oracle (drivine-cypher-spec#346), and on Postgres where the pool's probe found
    // the function (drivine-cypher-spec#566, liberation-data/drivine#953); Postgres otherwise writes it inline.
    { suffix: '_list_text', calledBy: 'toString() of a list', layout: 17 },
    // toFloat() of a text that isn't a plain decimal, on Postgres (drivine-cypher-spec#633).
    { suffix: '_to_float', calledBy: 'toFloat() of a text', layout: 18 },
    // toString() of a map, which writes each key by it, on Oracle where temporal arithmetic's flag is set and on Postgres
    // (drivine-cypher-spec#966).
    { suffix: '_key_text', calledBy: 'toString() of a map', layout: 23 },
    // The functions of casing (drivine-cypher-spec#919, #953): toLower() and toUpper() on Oracle where casingStored is set,
    // and a @CaseInsensitive copy's lowering on Postgres and Oracle. A name that holds another is listed before it, as the
    // first suffix the error's message holds is the one named.
    { suffix: '_lower_short', calledBy: 'toLower() of a text, or a lowercased copy', layout: 23 },
    { suffix: '_upper_short', calledBy: 'toUpper() of a text', layout: 23 },
    { suffix: '_lower', calledBy: 'toLower() of a text, or a lowercased copy', layout: 23 },
    { suffix: '_upper', calledBy: 'toUpper() of a text', layout: 23 }
];

/**
 * The error a statement fails with where it calls one of the graph's functions a store made by an earlier version
 * lacks ({@link STORE_FUNCTIONS}), as no user with DDL rights has ensured it since: `<graph>_list_text`, which
 * `toString()` of a list of open kind calls on Oracle, and on Postgres where the pool's probe found it,
 * `<graph>_to_float`, which `toFloat()` of a text calls on Postgres, or one of the store layout drivine:23's:
 * `<graph>_key_text`, which `toString()` of a map calls, or a function of casing, `<graph>_lower`, `_lower_short`,
 * `_upper` or `_upper_short`.
 * Postgres says so as SQLSTATE 42883 (no such function), and Oracle as ORA-00904 or ORA-06575, within an ORA-06550
 * where a PL/SQL block calls it; drivine4j and drivine-python say it in the same words. Undefined for any other error, which is the statement's to report as it is.
 */
export function missingStoreFunction(
    e: unknown,
    graph: string,
    spec?: QuerySpecification<unknown>
): DrivineError | undefined {
    const failure = e as { code?: string; errorNum?: number; message?: string };
    const message = (failure.message ?? '').toLowerCase();
    // A compiled write is a PL/SQL block, which Oracle fails as ORA-06550 with the ORA-00904 of its statement within.
    const noSuchFunction =
        failure.code === '42883' ||
        failure.errorNum === 904 ||
        failure.errorNum === 6575 ||
        (failure.errorNum === 6550 && /ora-0(0904|6575)\b/.test(message));
    const missing = STORE_FUNCTIONS.find((it) => message.includes(`${graph}${it.suffix}`.toLowerCase()));
    if (!missing || !noSuchFunction) {
        return undefined;
    }
    return new DrivineError(
        `The graph '${graph}' needs ensuring by a user with DDL rights: its function ${graph}${missing.suffix}, which ` +
            `${missing.calledBy} calls, is missing (it came with the store layout drivine:${missing.layout}) - see ` +
            STORE_LAYOUT_URL,
        e as Error,
        spec
    );
}

/**
 * The error the first connection to a graph fails with where its store is of an earlier version and the user may not
 * make it this version's: Postgres refuses the ensuring block's DDL as SQLSTATE 42501 (insufficient privilege), as for
 * a read-only user of a store made before the list's text function (drivine-cypher-spec#346) or the text's float
 * (drivine-cypher-spec#633). drivine4j and drivine-python say it in the same words. Undefined for any other error.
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
