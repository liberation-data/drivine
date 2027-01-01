import type { SqliteValue } from '@/connection/sqlite/SqliteDriver';

/** How a value is read, for the one of SQLite's types it holds. */
export interface WasmSqliteReaders {
    int64(): bigint;
    double(): number;
    text(): string;
    blob(): Uint8Array;
}

/**
 * A value of SQLite's `type`, read by `read`, as node:sqlite gives it: an integer a bigint where `big`, else a number,
 * and refused where it is past 2^53, which a number can't hold. `capi` is the wasm build's C API, which names the types.
 */
export function wasmSqliteValue(capi: any, type: number, read: WasmSqliteReaders, big: boolean): SqliteValue {
    switch (type) {
        case capi.SQLITE_INTEGER: {
            const n = read.int64();
            if (big) {
                return n;
            }
            if (n < BigInt(Number.MIN_SAFE_INTEGER) || n > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new Error(`Value is too large to be represented as a JavaScript number: ${n}`);
            }
            return Number(n);
        }
        case capi.SQLITE_FLOAT:
            return read.double();
        case capi.SQLITE_TEXT:
            return read.text();
        case capi.SQLITE_BLOB:
            return read.blob();
        default:
            return null;
    }
}

// Keeps a byte-order mark a text begins with, as node:sqlite does: the wasm build's own reads drop one (#901).
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * The text of `n` bytes at `at` in the wasm build's memory, `wasm`, as node:sqlite reads it: every character, a
 * byte-order mark it begins with too. Read in place, or copied where the memory is shared, as a decoder takes no view
 * of shared memory.
 */
export function wasmText(wasm: any, at: number, n: number): string {
    if (n === 0) {
        return '';
    }
    const heap: Uint8Array = wasm.heap8u();
    return UTF8.decode(heap.buffer instanceof ArrayBuffer ? heap.subarray(at, at + n) : heap.slice(at, at + n));
}

/** A value as SQLite binds it: a boolean as 1 or 0, as node:sqlite binds one. */
export function bindable(v: unknown): unknown {
    return typeof v === 'boolean' ? (v ? 1 : 0) : v;
}

/** What the wasm build puts before SQLite's own message: the result code's name and number. */
const WASM_PREFIX = /^SQLITE_\w+: sqlite3 result code \d+: /;

/** The error a function threw as SQLite last called it, until the statement that called it fails (see functionFailed). */
let thrown: { error: unknown; message: string } | undefined;

/**
 * Keeps `error`, which a function Drivine registered threw as SQLite called it, and gives the message SQLite fails the
 * statement with: the statement's error is then `error` itself, as node:sqlite throws a function's error as it was
 * thrown, its result code among its fields (a compiled write's store error inside Drivine's function), never in its words.
 */
export function functionFailed(error: unknown): string {
    const message = String((error as Error)?.message ?? error);
    thrown = { error, message };
    return message;
}

/**
 * `e` as node:sqlite gives it: the error a function threw where the statement failed with it (see functionFailed); else
 * with SQLite's message alone, as the wasm build's error names the result code first, which a page would show before the
 * message of a failed query, and its extended result code as `errcode`, node:sqlite's field.
 */
export function nodeSqliteError(e: unknown): unknown {
    const functions = thrown;
    thrown = undefined;
    if (e instanceof Error && typeof (e as { resultCode?: unknown }).resultCode === 'number') {
        e.message = e.message.replace(WASM_PREFIX, '');
        if (functions !== undefined && e.message === functions.message) {
            return functions.error;
        }
        const failure = e as Error & { resultCode: number; errcode?: number };
        if (failure.errcode === undefined) {
            failure.errcode = failure.resultCode;
        }
    }
    return e;
}
