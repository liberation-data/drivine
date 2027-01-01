import type { SqliteDatabase, SqliteValue } from '@/connection/sqlite/SqliteDriver';
import { base64, cypherCompilerModule, cypherCompilerModuleIfAny } from '@/cypher/SharedCypherCompiler';
import { DrivineError } from '@/DrivineError';

/**
 * The SQLite host functions compiled Cypher calls that the shared compiler implements itself, by SQL name and number of
 * arguments (-1, as many as its operation takes): the module's `HostFunctions.all`, which its package lists by
 * `hostFunctions()`. Each reads only its arguments. Listed here, not read from the package, so they are registered
 * before it is loaded, and a page given no compiler registers them all the same (see checkHostVersion). A unit test
 * pins this list to the package's.
 */
export const SQLITE_HOST_FUNCTIONS: Readonly<Record<string, number>> = {
    drivine_float_text: 1,
    drivine_equal: 2,
    drivine_add: 2,
    drivine_canonical: 1,
    drivine_sort_key: 1,
    drivine_list_order: 2,
    drivine_percentile: 3,
    drivine_round: 3,
    regexp: 2,
    drivine_regex_group: 3,
    drivine_regexp_replace: 3,
    drivine_temporal: -1,
    drivine_zone: -1,
    drivine_temporal_arithmetic: 3,
    drivine_trunc: 1,
    drivine_to_char: 2,
    drivine_value_key: 1,
    drivine_list_text: 1,
    drivine_key_text: 1,
    drivine_to_float: 1,
    drivine_to_integer: 1,
    drivine_fts_words: 1,
    drivine_lower: 1,
    drivine_upper: 1,
    drivine_text: -1,
    drivine_vector_pack: 2,
    drivine_similarity: 3,
    drivine_host_version: 0,
    drivine_writes_1: 0
};

/**
 * Registers on `db` each of the module's host functions ({@link SQLITE_HOST_FUNCTIONS}) as a call of the package's
 * `hostCall` (liberation-data/drivine#757), so compiled SQL runs the module's one copy of each, as drivine4j registers
 * the module's functions and Python loads its native extension. A whole number is given to one as a bigint, so it
 * tells `2` from `2.0`, and one it gives back is a bigint, which SQLite holds as an integer. Where a function fails its
 * statement, the call throws its message.
 *
 * Each is registered with `varargs`, as node:sqlite otherwise counts a function's arguments by its JavaScript
 * parameters: `hostCall` refuses a call of the wrong number by name.
 */
export function registerHostFunctions(db: SqliteDatabase): void {
    for (const name of Object.keys(SQLITE_HOST_FUNCTIONS)) {
        db.function(name, { deterministic: true, varargs: true, useBigIntArguments: true }, (...args) => {
            let request = '';
            for (const arg of args) {
                request += written(arg);
            }
            return answered(cypherCompilerModule().hostCall(name, request));
        });
    }
}

/** The statement that reads the version of the host functions registered on a connection: one row, one whole number. */
export const HOST_VERSION_SQL = 'SELECT drivine_host_version()';

/**
 * Checks the host functions registered on `db` are those the compiled SQL calls: that `drivine_host_version()` gives the
 * module's `hostVersion()`, as drivine4j's `SqliteHostFunction.check` does, once on each connection, as its functions
 * are registered (the spec's host.yaml, `drivine_host_version`). Throws a DrivineError where it gives another version,
 * or where SQLite has no such function: then the functions are not the ones the compiled SQL calls, and the connection
 * is not handed out.
 *
 * It loads the module, as the first connection to a store that is there already does to judge its layout. In a page
 * given no compiler (see useCypherCompiler) there is none to check against and nothing is checked: plain SQL runs, and
 * each host function fails its statement, as it calls the module.
 */
export function checkHostVersion(db: SqliteDatabase): void {
    const module = cypherCompilerModuleIfAny();
    if (module === undefined) {
        return;
    }
    const problem = hostVersionProblem(reportedHostVersion(db), module.hostVersion());
    if (problem !== undefined) {
        throw new DrivineError(problem);
    }
}

/** What `drivine_host_version()` gives on `db`, or undefined where SQLite has no such function, or it gives null. */
function reportedHostVersion(db: SqliteDatabase): number | undefined {
    let value: SqliteValue | undefined;
    try {
        const statement = db.prepare(HOST_VERSION_SQL);
        statement.setReturnArrays(true);
        value = (statement.get() as unknown as SqliteValue[] | undefined)?.[0];
    } catch (e) {
        if (/no such function/.test((e as Error).message)) {
            return undefined;
        }
        throw e;
    }
    return value === null || value === undefined ? undefined : Number(value);
}

/**
 * What the check throws with, worded as the module's `HostCheck.problem`, which drivine4j throws, or undefined where
 * `reported` is `needed`. `reported` is undefined where SQLite has no `drivine_host_version()`.
 */
export function hostVersionProblem(reported: number | undefined, needed: number): string | undefined {
    if (reported === needed) {
        return undefined;
    }
    const meaning =
        "they are not the functions the compiler's SQL calls, so the connection is refused: register the module's " +
        'host functions (SqliteFunctions.register), and no others of their names over them.';
    if (reported === undefined) {
        return (
            `SQLite has no drivine_host_version(): its drivine_ functions are older than version ${needed}, the ` +
            `compiler's, or not registered: ${meaning}`
        );
    }
    return `SQLite's drivine_ functions are version ${reported}, the compiler needs ${needed}: ${meaning}`;
}

/**
 * `text` lowercased by the module's `drivine_lower`, as compiled SQL lowers it: for a copy Drivine writes itself, which a
 * lookup compares with what `drivine_lower` gives. JavaScript's `toLowerCase()` follows a later Unicode than the module.
 */
export function hostLower(text: string): string {
    return answered(cypherCompilerModule().hostCall('drivine_lower', written(text))) as string;
}

/** `text` as an argument of the kind `kind`: its kind, its length in UTF-16 units as JavaScript counts, a colon, itself. */
function item(kind: string, text: string): string {
    return kind + text.length + ':' + text;
}

/** An argument as `hostCall` reads one, typed as SQLite handed it over. */
export function written(value: SqliteValue): string {
    if (value === null || value === undefined) {
        return 'n';
    }
    if (typeof value === 'bigint') {
        return item('i', value.toString());
    }
    if (typeof value === 'number') {
        // `String` writes -0 as `0`: the sign is kept, as a float's.
        return item('r', Object.is(value, -0) ? '-0' : String(value));
    }
    if (typeof value === 'string') {
        return item('t', value);
    }
    return item('b', base64(value));
}

/** A `hostCall` answer as SQLite takes the value, or thrown where the function fails its statement. */
export function answered(answer: string): SqliteValue {
    const rest = answer.substring(1);
    switch (answer[0]) {
        case 'n':
            return null;
        case 'i':
            return BigInt(rest);
        case 'r':
            // Java's text of a double (`1.0E21`, `NaN`, `Infinity`), which Number reads as the same double.
            return Number(rest);
        case 't':
            return rest;
        case 'b':
            return bytes(rest);
        default:
            throw new Error(rest);
    }
}

/** `text`, base64, as bytes, by `atob`, which Node and a page both have: a page has no `Buffer`. */
function bytes(text: string): Uint8Array {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}
