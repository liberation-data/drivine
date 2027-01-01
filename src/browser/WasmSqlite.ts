import type { SqliteDatabase, SqliteStatement, SqliteValue } from '@/connection/sqlite/SqliteDriver';
import { WasmSqliteStatement } from '@/browser/WasmSqliteStatement';
import { functionFailed, nodeSqliteError, wasmSqliteValue, wasmText } from '@/browser/WasmSqliteValues';

/** A function registered on a database: its pointer, and what it calls, which a connection replaces. */
interface SharedFunction {
    pointer: number;
    fn: (...args: SqliteValue[]) => SqliteValue | boolean | undefined;
    big: boolean;
}

/** A database of SQLite's wasm build and its functions by name and arity. */
interface SharedDatabase {
    db: any;
    functions: Map<string, SharedFunction>;
}

/**
 * As much of node:sqlite's `DatabaseSync` as Drivine uses, over a database of SQLite's wasm build that the connections
 * to one path share (see wasmSqliteDriver).
 */
export class WasmSqliteDatabase implements SqliteDatabase {
    private readonly shared: SharedDatabase;
    private closed = false;
    /** How many of a read-only connection's functions are being called. */
    private calls = 0;

    constructor(
        private readonly sqlite3: any,
        open: Map<string, SharedDatabase>,
        path: string,
        private readonly readOnly: boolean = false
    ) {
        let shared = open.get(path);
        if (readOnly) {
            this.shared = { db: snapshot(sqlite3, shared?.db), functions: new Map() };
            return;
        }
        if (!shared) {
            shared = { db: new sqlite3.oo1.DB(':memory:', 'c'), functions: new Map() };
            open.set(path, shared);
        }
        this.shared = shared;
    }

    /** Whether a transaction is open on the database, as node:sqlite's `isTransaction`: SQLite isn't in autocommit. */
    get isTransaction(): boolean {
        return this.sqlite3.capi.sqlite3_get_autocommit(this.shared.db.pointer) === 0;
    }

    prepare(sql: string): SqliteStatement {
        return new WasmSqliteStatement(this.sqlite3, this.shared.db, sql);
    }

    exec(sql: string): void {
        try {
            this.shared.db.exec(sql);
        } catch (e) {
            throw nodeSqliteError(e);
        }
    }

    /**
     * Closes this connection. The database stays, as a file outlives the connections to it: a connection closed
     * because its statement failed, or because its provider ended, is often the only one open. A connection closed
     * twice is refused, as node:sqlite's.
     */
    close(): void {
        if (this.closed) {
            throw new Error('database is not open');
        }
        if (this.readOnly && this.calls > 0) {
            // The statement that called the function is still running.
            throw new Error('database cannot be closed while in a callback');
        }
        this.closed = true;
        if (this.readOnly) {
            // Its own: the database of the connections that write is none of it.
            this.shared.db.close();
            this.shared.functions.forEach((it) => this.sqlite3.wasm.uninstallFunction(it.pointer));
            this.shared.functions.clear();
        }
    }

    /**
     * Registers `fn` as SQLite function `name`, given each argument as SQLite holds it, an integer a bigint where
     * `useBigIntArguments`, as node:sqlite's. It is installed as a raw function pointer: the wasm build's own wrapper
     * would convert the arguments itself, an integer past 2^53 to a rounded number, and give a whole number back as an
     * integer, where node:sqlite gives every number back as a float.
     *
     * Each connection registers its functions again, on the one database. SQLite refuses to replace a function while
     * any statement on the database is running (a cursor on another connection), so a function is installed once, and
     * a later registration only changes what it calls.
     */
    function(
        name: string,
        options: { deterministic?: boolean; varargs?: boolean; useBigIntArguments?: boolean },
        fn: (...args: SqliteValue[]) => SqliteValue | boolean | undefined
    ): void {
        const arity = options?.varargs ? -1 : fn.length;
        const key = `${name}/${arity}`;
        const big = !!options?.useBigIntArguments;
        const registered = this.shared.functions.get(key);
        if (registered) {
            registered.fn = fn;
            registered.big = big;
            return;
        }
        const { capi, wasm }: { capi: any; wasm: any } = this.sqlite3;
        const flags = capi.SQLITE_UTF8 | (options?.deterministic ? capi.SQLITE_DETERMINISTIC : 0);
        const entry: SharedFunction = { pointer: 0, fn, big };
        const xFunc = (pCtx: number, argc: number, pArgv: number): void => {
            this.calls++;
            try {
                const args: SqliteValue[] = [];
                for (let i = 0; i < argc; i++) {
                    const pv = wasm.peekPtr(pArgv + wasm.ptr.size * i);
                    const read = {
                        int64: () => BigInt(capi.sqlite3_value_int64(pv)),
                        double: () => capi.sqlite3_value_double(pv),
                        text: () =>
                            wasmText(wasm, wasm.exports.sqlite3_value_text(pv), wasm.exports.sqlite3_value_bytes(pv)),
                        // The wasm build gives an empty blob as null; node:sqlite gives it as no bytes.
                        blob: () => capi.sqlite3_value_to_js(pv) ?? new Uint8Array(0)
                    };
                    args.push(wasmSqliteValue(capi, capi.sqlite3_value_type(pv), read, entry.big));
                }
                const result = entry.fn(...args);
                if (typeof result === 'number') {
                    capi.sqlite3_result_double(pCtx, result);
                } else if (typeof result === 'bigint' && BigInt.asIntN(64, result) === result) {
                    // The wasm build's own conversion makes one past 2^31 a float (#896). One past 64 bits it refuses.
                    capi.sqlite3_result_int64(pCtx, result);
                } else {
                    capi.sqlite3_result_js(pCtx, typeof result === 'boolean' ? (result ? 1 : 0) : result);
                }
            } catch (e) {
                // Thrown again as the statement's error, as node:sqlite does: its result code and its text whole.
                capi.sqlite3_result_error(pCtx, functionFailed(e), -1);
            } finally {
                this.calls--;
            }
        };
        entry.pointer = wasm.installFunction('v(pip)', xFunc);
        const rc = capi.sqlite3_create_function_v2(
            this.shared.db.pointer,
            name,
            arity,
            flags,
            0,
            entry.pointer,
            0,
            0,
            0
        );
        if (rc !== 0) {
            wasm.uninstallFunction(entry.pointer);
            throw new Error(`SQLite refused function ${name}: ${capi.sqlite3_errstr(rc)}`);
        }
        this.shared.functions.set(key, entry);
    }
}

/**
 * `copy`, refused what reaches past it: ATTACH, by which a URI that names its mode twice opens even a read-only
 * handle's to write (VACUUM INTO attaches too), and the pragmas that set what every handle of the wasm build shares.
 */
function confined(capi: any, copy: any): any {
    const shared = /^((hard|soft)_heap_limit|temp_store_directory)$/i;
    const authorize = (_: number, action: number, name: string, value: unknown): number =>
        action === capi.SQLITE_ATTACH ||
        (action === capi.SQLITE_PRAGMA && typeof value === 'string' && shared.test(name))
            ? capi.SQLITE_DENY
            : capi.SQLITE_OK;
    copy.checkRc(capi.sqlite3_set_authorizer(copy.pointer, authorize, 0));
    return copy;
}

/**
 * A copy of `db` as it is now, in a handle of its own that SQLite refuses each write. It is refused while a transaction
 * or a statement is writing to `db`, as what it has written would be copied before it is committed: as a locked file
 * is, so it is waited out.
 */
function snapshot(sqlite3: any, db: any): any {
    const { capi, wasm }: { capi: any; wasm: any } = sqlite3;
    if (!db) {
        // As SQLite says of a file that is not there, which a connection that only reads doesn't make.
        throw new Error('unable to open database file');
    }
    if (capi.sqlite3_txn_state(db.pointer, null) === capi.SQLITE_TXN_WRITE) {
        throw new Error('database is locked');
    }
    const copy = new sqlite3.oo1.DB(':memory:', 'r');
    try {
        if (db.selectValue('PRAGMA page_count') === 0) {
            // Nothing to copy, and exporting it would have SQLite write its first page.
            return confined(capi, copy);
        }
        const bytes: Uint8Array = capi.sqlite3_js_db_export(db);
        // SQLite frees the bytes as the copy closes, and where it doesn't take them.
        const flags = capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_READONLY;
        const held = wasm.allocFromTypedArray(bytes);
        copy.checkRc(capi.sqlite3_deserialize(copy.pointer, 'main', held, bytes.length, bytes.length, flags));
        return confined(capi, copy);
    } catch (e) {
        copy.close();
        throw e;
    }
}

/**
 * As much of node:sqlite as Drivine uses (see SqliteDriver), over SQLite's official wasm build
 * (`@sqlite.org/sqlite-wasm`), so Drivine runs on SQLite in a page. Pass what the package's default export resolves to:
 *
 *     useSqliteDriver(wasmSqliteDriver(await sqlite3InitModule()));
 *
 * A page has no files: each database is held in memory, one for each path, shared by the connections that open it as
 * one file is, so Drivine's connections all see the one graph. It lasts as long as the page, or the driver, as a file
 * would, through any number of connections closing.
 *
 * A connection opened with `readOnly` reads a copy of the database as it was when it opened, in a handle of its own
 * that SQLite itself refuses each write: nothing it runs reaches what the others hold, their functions, pragmas and
 * transactions included, and it keeps no write waiting (#892). Open one for each read that is to see the latest, and
 * close it: the copy is as large as the database.
 */
export function wasmSqliteDriver(sqlite3: any): {
    DatabaseSync: new (path: string, options?: Record<string, unknown>) => SqliteDatabase;
} {
    const open = new Map<string, SharedDatabase>();
    // A constructor that gives the database it makes, as `new` takes it: one class to the file.
    const DatabaseSync = function (path: string, options?: Record<string, unknown>): SqliteDatabase {
        return new WasmSqliteDatabase(sqlite3, open, path, options?.readOnly === true);
    } as unknown as new (path: string, options?: Record<string, unknown>) => SqliteDatabase;
    return { DatabaseSync };
}
