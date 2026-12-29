import { timerStart } from '@/utils/Timing';
import { randomHex } from '@/utils/Random';
import { Connection } from '@/connection/Connection';
import { QuerySpecification } from '@/query/QuerySpecification';
import { ResultMapper } from '@/mapper/ResultMapper';
import { CursorSpecification } from '@/cursor/CursorSpecification';
import { StatementLogger } from '@/logger/StatementLogger';
import { DrivineLogger } from '@/logger';
import { ensuringGraph, JSON_ROWS, SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { SqliteSpecCompiler } from '@/connection/sqlite/SqliteSpecCompiler';
import { SqliteCursor } from '@/connection/sqlite/SqliteCursor';
import { readVectorIndexes, searchesVectors } from '@/backend/sqlite/SqliteVectorIndexes';
import {
    refuseCompiledCypherOn,
    sqliteContended,
    SqliteDatabase,
    SqliteValue,
    sqliteVersionOf,
    waitingOutLocks
} from '@/connection/sqlite/SqliteDriver';
import type { SearchCatchUp } from '@/backend/GraphStatement';
import { compiledSpecification } from '@/cypher/CompiledSpecification';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { DEFAULT_GRAPH } from '@/backend/sql/SqlGraph';
import { readLayout, readLayoutAfter } from '@/cypher/ValueLayout';
import { DrivineError } from '@/DrivineError';

/** How long a transaction may hold the file's write lock before its end is warned of: drivine4j's five seconds. */
export const LONG_LOCK_MILLIS = 5_000;

/**
 * A connection to a SQLite file, through Node's own synchronous driver. A Cypher statement is compiled to SQL over the
 * graph's tables by the shared compiler, so a statement written for a graph engine runs here and gives the same rows:
 * one value a row, from the compiled statement's one column, read as JSON.
 *
 * - A transaction takes the file's write lock as it begins (`BEGIN IMMEDIATE`), so one that reads and then writes is
 *   never turned away for what another wrote in between: two such transactions wait their turn. One that holds the lock
 *   longer than five seconds is warned of when it ends, committed, rolled back or released.
 * - A connection that finds the file locked waits for it, up to the provider's busy timeout, without holding up the
 *   process: the driver is synchronous, so SQLite's own wait would stop every other connection of the process too,
 *   the one holding the lock among them. Each try is made again after a pause, which lets the others run.
 * - A statement Drivine writes whose text values are each JSON opens with `/* drivine:json *\/`, and each of its text
 *   values is read as the JSON it is; a statement written by hand is read as it is.
 * - The graph's `ensuring` text, many statements, makes the store when it is not all there (see SqliteGraph).
 * - A Cypher statement is refused on a SQLite before 3.53.2, where compiled Cypher is wrong or refused (see
 *   refuseCompiledCypherOn); plain SQL runs all the same.
 * - A search that reads an index's side table, a full-text index's FTS5 table or a vector index's packed embeddings,
 *   catches the table up first, its check, catch-up and read in one snapshot (see searched); a cursor reads without it.
 * - A transaction SQLite rolls back itself, as it does on a full disk, an I/O error or a trigger's `RAISE(ROLLBACK)`, is
 *   over: each statement after it, and the commit, is refused, until it is rolled back (see guarded). Run on, they would
 *   each be committed at once, in autocommit, and the rollback would undo none of them (#1019).
 */
export class SqliteConnection implements Connection {
    private readonly logger = new DrivineLogger(SqliteConnection.name);
    private readonly id = randomHex(4);
    /** When the open transaction took the write lock, or undefined outside one. */
    private lockedAt?: number;
    /** The cursors opened on the connection, closed as it is given back. */
    private readonly cursors: SqliteCursor<any>[] = [];
    /** The failure of the open transaction's statement that SQLite rolled the transaction back for, if it did. */
    private endedBy?: Error;

    /**
     * @param busyTimeoutMillis how long a statement waits for a locked file before it is turned away
     * @param handBack gives the connection back to its provider, or closes it when it failed
     * @param graph the graph a Cypher statement is compiled against: its tables are `<graph>_node` and `<graph>_edge`
     * @param sqlite the SQLite `db` runs on, as `sqlite_version()` gives it: asked of `db` when not given
     */
    constructor(
        readonly db: SqliteDatabase,
        readonly resultMapper: ResultMapper,
        private readonly busyTimeoutMillis: number,
        private readonly handBack: (db: SqliteDatabase, failed: boolean) => void,
        private readonly graph: string = DEFAULT_GRAPH,
        private readonly sqlite: string = sqliteVersionOf(db)
    ) {}

    sessionId(): string {
        return this.id;
    }

    /** Whether a transaction is open on the connection. */
    get inTransaction(): boolean {
        return this.lockedAt !== undefined;
    }

    async query<T>(spec: QuerySpecification<T>): Promise<any[]> {
        this.refuseEnded();
        const given = spec.finalizedCopy('SQL');
        const cypher = given.statement.language === 'CYPHER' ? await this.compiled(given) : undefined;
        const finalizedSpec = cypher ?? given;
        const ensuring = ensuringGraph(finalizedSpec.statement.text);
        if (ensuring) {
            await this.waitingOutLocks(() => ensure(this.db, ensuring, this.inTransaction));
            return [];
        }
        const compiled = new SqliteSpecCompiler(finalizedSpec).compile();
        const hrStart = timerStart();
        const catchUp = cypher ? undefined : finalizedSpec._searchCatchUp;
        const rows = catchUp
            ? await this.searched(compiled, catchUp, () =>
                  catchUp.without ? new SqliteSpecCompiler(replanned(finalizedSpec)).compile() : compiled
              )
            : await this.waitingOutLocks(() => this.db.prepare(compiled.statement).all(...bound(compiled.parameters)));
        new StatementLogger(this.sessionId()).log(spec, hrStart);
        // Read into arrays of this realm: the driver's are its own, which a test's deep equality tells apart.
        // A whole number past 2^53 in a JSON row, compiled Cypher's or the object manager's own, is kept as a bigint (#741).
        const json = compiled.statement.startsWith(JSON_ROWS);
        const read = Array.from(rows, (it) => (json ? jsonRow(it) : { ...it }));
        return this.resultMapper.mapQueryResults<T>(cypher ? read.map((it) => it.result) : read, finalizedSpec);
    }

    async openCursor<T>(spec: CursorSpecification<T>): Promise<SqliteCursor<T>> {
        this.refuseEnded();
        const finalizedSpec = spec.finalizedCopy('SQL');
        // A cursor's statement isn't run by `searched`, which catches a side table up first: a full-text search that would
        // read its FTS5 table is opened as the plan that reads no part of it, and a vector search as it is, each as a search
        // that can't catch up is run, slower but never stale.
        const compiled = new SqliteSpecCompiler(
            finalizedSpec._searchCatchUp?.without ? replanned(finalizedSpec) : finalizedSpec
        ).compile();
        const rows = this.guarded(() => this.db.prepare(compiled.statement).iterate(...bound(compiled.parameters)));
        const json = compiled.statement.startsWith(JSON_ROWS);
        const cursor = new SqliteCursor<T>(
            this.sessionId(),
            finalizedSpec,
            rows,
            json ? (it) => jsonRow(it) : (it) => ({ ...it }),
            this.resultMapper,
            (next) => this.guarded(next)
        );
        this.cursors.push(cursor);
        return Promise.resolve(cursor);
    }

    /** Takes the file's write lock, waiting for it where another connection holds it. */
    async startTransaction(): Promise<void> {
        await this.waitingOutLocks(() => this.db.exec('BEGIN IMMEDIATE'));
        this.lockedAt = Date.now();
    }

    /** Commits the transaction: refused where SQLite rolled it back itself, which only a rollback ends. */
    async commitTransaction(): Promise<void> {
        this.refuseEnded();
        this.warnOfLongLock('committed');
        this.db.exec('COMMIT');
        return Promise.resolve();
    }

    /**
     * Rolls the transaction back. One SQLite already rolled back, as it does on a full disk or an I/O error, is over:
     * the failure that ended it is the one given, by the statement that failed, and this ends it here too. A rollback
     * that fails otherwise is raised, "no transaction is active" too, while a transaction is open: something ended it
     * that no statement of this connection's told it of. Outside one, as after a commit that failed, there is nothing
     * open to roll back.
     */
    async rollbackTransaction(): Promise<void> {
        const open = this.lockedAt !== undefined;
        const ended = this.endedBy !== undefined;
        this.endedBy = undefined;
        this.warnOfLongLock('rolled back');
        if (ended && !this.stillInTransaction()) {
            return Promise.resolve();
        }
        try {
            this.db.exec('ROLLBACK');
        } catch (e) {
            if (open || !/no transaction is active/.test((e as Error).message ?? '')) {
                throw e;
            }
        }
        return Promise.resolve();
    }

    /**
     * Gives the connection back. A transaction still open, as one whose work failed may leave it, is rolled back first,
     * so the file's lock goes with it. A cursor still open is closed: a statement not read to its end keeps the file as
     * it was when the statement began, and the connection's next user would read that.
     */
    async release(err?: Error): Promise<void> {
        if (err) {
            this.logger.warn(`Closing session with error: ${err}`);
        }
        await Promise.all(this.cursors.splice(0).map(async (it) => it.close()));
        let failed = !!err;
        const ended = this.endedBy !== undefined;
        this.endedBy = undefined;
        if (this.lockedAt !== undefined) {
            this.warnOfLongLock('released');
            if (!ended || this.stillInTransaction()) {
                try {
                    this.db.exec('ROLLBACK');
                } catch {
                    failed = true;
                }
            }
        }
        this.handBack(this.db, failed);
        return Promise.resolve();
    }

    /**
     * The Cypher statement of `spec` compiled to SQL over the graph's tables, as a specification of that SQL, which opens
     * with `/* drivine:json *\/`: each of its text values is JSON. Refused on a SQLite before 3.53.2.
     *
     * A statement that may search a vector index by name, `db.index.vector.queryNodes`, is compiled knowing the graph's
     * vector indexes and their side tables, read from its catalog on this connection as they are now (see
     * SqliteVectorIndexes); any other reads nothing. The compiled search reads each node queued since its side table was
     * caught up by its JSON, so it runs as it is, needing no catch-up.
     */
    private async compiled<T>(spec: QuerySpecification<T>): Promise<QuerySpecification<T>> {
        refuseCompiledCypherOn(this.sqlite);
        const vectors = searchesVectors(spec.statement.text)
            ? await this.waitingOutLocks(() => readVectorIndexes(this.db, new SqliteGraph(this.graph).catalog))
            : undefined;
        const compiled = compiledSpecification(
            spec,
            new SharedCypherCompiler('sqlite', {
                name: this.graph,
                vectorIndexes: vectors?.indexes,
                vectorTables: vectors?.tables
            })
        ).spec;
        return Object.freeze(
            new QuerySpecification<T>()
                .withStatement({ text: `${JSON_ROWS}\n${compiled.statement.text}`, language: 'SQL' })
                .skip(compiled._skip)
                .limit(compiled._limit)
                .bind(compiled.parameters)
                .addPostProcessors(...compiled.postProcessors)
        );
    }

    /**
     * Warns where the transaction ending held the write lock for longer than LONG_LOCK_MILLIS: no other writer could
     * write meanwhile. Warned before the transaction ends, so a failure to end it still reports it.
     */
    private warnOfLongLock(ended: string): void {
        if (this.lockedAt === undefined) {
            return;
        }
        const held = Date.now() - this.lockedAt;
        this.lockedAt = undefined;
        if (held > LONG_LOCK_MILLIS) {
            this.logger.warn(
                `A SQLite transaction held the file's write lock for ${held} ms before it was ${ended}: no other ` +
                    `writer can write while one holds it. Keep transactions on SQLite short.`
            );
        }
    }

    /**
     * The rows of a search that reads an index's side table, a full-text index's FTS5 table or a vector index's packed
     * embeddings, the table caught up first, as the shared module's plan asks (liberation-data/drivine-cypher-spec#834):
     * `behind`, a read, says whether the node table's triggers have queued a node the table doesn't hold yet, and only
     * then is the catch-up run, then the search. A statement that
     * writes takes the file's write lock even where it writes nothing, so a catch-up run before every search would make
     * each search a writer.
     *
     * All three read one snapshot of the file: they run in a transaction of the search's own, begun deferred before
     * `behind` is read, or, within a caller's transaction, under a savepoint of the search's own. Run apart, `behind` and
     * the search could read two states: a write landing between them that changes nothing a search reads still has a
     * trigger take its node out of the side table (and, of an FTS5 table, move the label's figures), and the search would
     * miss a node the write never changed. So a node written after `behind` read the file isn't found by this search, nor half read; the
     * next one finds it.
     *
     * The catch-up asks for the write lock without waiting for it (see caughtUp). Where it can't write (see cannotWrite),
     * it is undone and `without()` is run in its place in the same snapshot: a full-text search planned with no FTS5 table,
     * which reads no part of the index, or a vector search as it is, which reads each node queued since by its JSON:
     * slower, not stalled, and never stale. A caller's transaction goes on as it was.
     * Where SQLite itself ended the transaction as the catch-up failed, the search's own is begun again and `without()`
     * read in it, in one snapshot of its own; a caller's transaction SQLite ended is gone, and the
     * failure is raised, so as not to hide that. Any other failure undoes the search's transaction or savepoint, and is
     * raised. Inside a caller's transaction, which Drivine begins `IMMEDIATE`, only a connection that can't write or
     * `SQLITE_LOCKED` can stop the catch-up.
     */
    private async searched(
        compiled: { statement: string; parameters: Record<string, SqliteValue> | SqliteValue[] },
        catchUp: SearchCatchUp,
        without: () => { statement: string; parameters: Record<string, SqliteValue> | SqliteValue[] }
    ): Promise<Record<string, SqliteValue>[]> {
        const run = (it: typeof compiled): Record<string, SqliteValue>[] =>
            this.db.prepare(it.statement).all(...bound(it.parameters));
        if (this.inTransaction || this.db.isTransaction === true) {
            return this.guarded(() => {
                this.db.exec(`SAVEPOINT ${SEARCH_SAVEPOINT}`);
                try {
                    const rows = this.inOneSnapshot(catchUp, run, compiled, without, false);
                    this.db.exec(`RELEASE ${SEARCH_SAVEPOINT}`);
                    return rows;
                } catch (e) {
                    // A failure SQLite rolls the whole transaction back for, as a full disk, leaves no savepoint to undo.
                    undone(this.db, SEARCH_SAVEPOINT);
                    throw e;
                }
            });
        }
        // Only the read of the snapshot, or its commit, waits for a lock, which a write-ahead log seldom has it do; each
        // try is a transaction of its own, rolled back before the next.
        return waitingOutLocks(() => {
            this.db.exec('BEGIN DEFERRED');
            try {
                const rows = this.inOneSnapshot(catchUp, run, compiled, without, true);
                this.db.exec('COMMIT');
                return rows;
            } catch (e) {
                rolledBack(this.db);
                throw e;
            }
        }, this.busyTimeoutMillis);
    }

    /** `searched`'s check, catch-up and search, in the transaction or savepoint it opened, its `own` or not. */
    private inOneSnapshot<C>(
        catchUp: SearchCatchUp,
        run: (it: C) => Record<string, SqliteValue>[],
        compiled: C,
        without: () => C,
        own: boolean
    ): Record<string, SqliteValue>[] {
        if (!Number(Object.values(this.db.prepare(catchUp.behind).get() ?? {})[0] ?? 0)) {
            return run(compiled);
        }
        const failure = caughtUp(this.db, catchUp.statements);
        if (failure === undefined) {
            return run(compiled);
        }
        if (!cannotWrite(failure.cause) || (failure.ended && !own)) {
            throw failure.cause;
        }
        if (failure.ended) {
            // SQLite ended the search's own transaction: `without()` reads in a new one, which `searched` commits.
            this.db.exec('BEGIN DEFERRED');
        }
        this.logger.debug(
            `A search index's catch-up couldn't write (${(failure.cause as Error)?.message}); the search runs ` +
                'without it.'
        );
        return run(without());
    }

    /**
     * Runs `statement`, again after a pause while SQLite turns it away because another connection holds the file's
     * lock, until the busy timeout has passed (see waitingOutLocks). Inside a transaction the lock is this connection's,
     * and nothing waits.
     */
    private async waitingOutLocks<R>(statement: () => R): Promise<R> {
        const run = (): R => this.guarded(statement);
        return this.lockedAt !== undefined ? run() : waitingOutLocks(run, this.busyTimeoutMillis);
    }

    /**
     * Runs `statement`, refused where SQLite has rolled the open transaction back itself. Where it fails in a
     * transaction, SQLite is asked whether it is still in one: where it isn't, it rolled the transaction back for the
     * failure, which is kept, and each statement after it, and the commit, is refused until it is rolled back.
     */
    private guarded<R>(statement: () => R): R {
        this.refuseEnded();
        try {
            return statement();
        } catch (e) {
            if (this.lockedAt !== undefined && !this.stillInTransaction()) {
                this.endedBy = e instanceof Error ? e : new Error(String(e));
            }
            throw e;
        }
    }

    /** Refuses a statement, or the commit, of a transaction SQLite rolled back itself, naming why it did. */
    private refuseEnded(): void {
        if (this.endedBy !== undefined) {
            throw new DrivineError(
                `The SQLite transaction was rolled back by SQLite when a statement of it failed ` +
                    `(${this.endedBy.message}), so nothing it wrote is kept. Roll it back to end it, and run the unit ` +
                    `of work again.`,
                this.endedBy
            );
        }
    }

    /**
     * Whether SQLite is in a transaction on the connection: node:sqlite's `isTransaction` (Node 22.16 and later), or,
     * on a driver that can't tell, whether a `BEGIN` is refused as one inside a transaction. A `BEGIN` it takes, a
     * deferred one that locks nothing, is rolled back at once.
     */
    private stillInTransaction(): boolean {
        if (typeof this.db.isTransaction === 'boolean') {
            return this.db.isTransaction;
        }
        try {
            this.db.exec('BEGIN DEFERRED');
        } catch {
            // Only one inside a transaction is refused: where BEGIN failed for another reason, take it to be open.
            return true;
        }
        this.db.exec('ROLLBACK');
        return false;
    }
}

/** The savepoint a search that reads an index's side table runs under in a caller's transaction (see searched). */
const SEARCH_SAVEPOINT = 'drivine_fts_search';

/** The savepoint a search index's catch-up runs under, so one turned away is undone (see caughtUp). */
const CATCH_UP_SAVEPOINT = 'drivine_fts_catch_up';

/** SQLite's primary result codes for a locked file, a locked table and a file the connection may not write. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;

/** A catch-up that failed: what failed it, and whether SQLite ended the transaction it ran in as it did. */
interface CatchUpFailure {
    cause: unknown;
    ended: boolean;
}

/**
 * `statements` run under a savepoint of their own, taking the write lock without waiting for it: a busy timeout of 0
 * for the catch-up alone, as each of Drivine's connections has (it waits for a lock by trying again, see
 * waitingOutLocks), set and put back where a caller's statement set another. Undone where a statement fails, and the
 * failure given back; undefined where it caught the table up.
 */
function caughtUp(db: SqliteDatabase, statements: string[]): CatchUpFailure | undefined {
    db.exec(`SAVEPOINT ${CATCH_UP_SAVEPOINT}`);
    const timeout = Number(Object.values(db.prepare('PRAGMA busy_timeout').get() ?? {})[0] ?? 0);
    try {
        if (timeout !== 0) {
            db.exec('PRAGMA busy_timeout = 0');
        }
        try {
            statements.forEach((it) => db.prepare(it).run());
        } finally {
            if (timeout !== 0) {
                db.exec(`PRAGMA busy_timeout = ${timeout}`);
            }
        }
    } catch (cause) {
        return { cause, ended: !undone(db, CATCH_UP_SAVEPOINT) };
    }
    db.exec(`RELEASE ${CATCH_UP_SAVEPOINT}`);
    return undefined;
}

/**
 * Whether a catch-up failed because it can't write: a connection that may not write the file (`SQLITE_READONLY`),
 * another holding the file's lock or a table (`SQLITE_BUSY`, `SQLITE_LOCKED`), or a snapshot of the file that is no
 * longer its latest (`SQLITE_BUSY_SNAPSHOT`, whose primary code is `SQLITE_BUSY`). Told by the error's extended code,
 * whose low byte is the primary code, or by its message where it has lost its code.
 */
function cannotWrite(failure: any): boolean {
    if (typeof failure?.errcode === 'number') {
        const code = failure.errcode & 0xff;
        return code === SQLITE_BUSY || code === SQLITE_LOCKED || code === SQLITE_READONLY;
    }
    return sqliteContended(failure) || /attempt to write a readonly database/.test(failure?.message ?? '');
}

/**
 * What was done since `savepoint` began undone, and the savepoint ended, so the transaction it is in goes on. False where
 * there is no such savepoint, as SQLite ended the transaction it was in.
 */
function undone(db: SqliteDatabase, savepoint: string): boolean {
    if (db.isTransaction === false) {
        return false;
    }
    try {
        db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
        return true;
    } catch {
        return false;
    }
}

/** Rolls back the transaction open on `db`, where SQLite hasn't already: the failure that ended it is the one to give. */
function rolledBack(db: SqliteDatabase): void {
    try {
        db.exec('ROLLBACK');
    } catch {
        // No transaction is active: SQLite rolled it back itself.
    }
}

/**
 * The full-text search `spec` planned with no FTS5 table (its catch-up's `without`), with its values: the caller's and
 * the view's, which the search planned again binds alike, and its own.
 */
function replanned<T>(spec: QuerySpecification<T>): QuerySpecification<T> {
    const without = spec._searchCatchUp!.without!();
    return new QuerySpecification<T>()
        .withStatement({ text: without.text, language: 'SQL' })
        .skip(spec._skip)
        .limit(spec._limit)
        .bind({ ...(spec.parameters as Record<string, any>), ...without.bindings })
        .addPostProcessors(...spec.postProcessors);
}

/** The values a statement is run with: a list in turn, names as one map. */
function bound(parameters: Record<string, SqliteValue> | SqliteValue[]): any[] {
    return Array.isArray(parameters) ? parameters : [parameters];
}

/**
 * NaN as SQLite's JSON text writes it, where its JSON holds no NaN: the map drivine4j's statements given NaN write, and
 * the one map that is NaN.
 */
const NAN_TEXT = '{"$numberDouble":"NaN"}';

/** The key and the value of the map that is NaN: see {@link NAN_TEXT}. */
const NAN_KEY = '$numberDouble';
const NAN_VALUE = 'NaN';

/**
 * A row whose text values are each JSON, as the values they are: NaN, which SQLite's JSON writes as {@link NAN_TEXT}, read
 * as NaN where a value's text holds it, as drivine4j's `JdbcResultMapper.sqliteRows` reads it. A statement given no NaN
 * can still work one out, as `∞ + -∞`.
 */
function jsonRow(row: Record<string, SqliteValue>): Record<string, any> {
    return Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, typeof value === 'string' ? jsonValue(value) : value])
    );
}

/**
 * The JSON `text` as the value it is, a whole number past 2^53 a `bigint` of its digits (see parseExactIntegers), as
 * compiled Cypher's and the object manager's own rows are (#735, #741), and each map of {@link NAN_TEXT} in it NaN where the text holds one. A text value
 * that holds those characters holds each quote escaped, so only a map holds them: the look is a cheap pass over a row
 * that holds no NaN, which most do, and {@link withNaN} takes only the exact map. The column is read in the store layout
 * (see readLayout).
 */
function jsonValue(text: string): any {
    // NaN's map read on the column as SQLite wrote it, where a map of the user's with that key holds it escaped.
    return text.includes(NAN_TEXT) ? readLayoutAfter(text, withNaN) : readLayout(text);
}

/** `value` with each map in it, at any depth, that is exactly NaN's, `{"$numberDouble": "NaN"}`, NaN. */
function withNaN(value: any): any {
    if (Array.isArray(value)) {
        return value.map(withNaN);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === NAN_KEY && value[NAN_KEY] === NAN_VALUE) {
        return NaN;
    }
    return Object.fromEntries(keys.map((key) => [key, withNaN(value[key])]));
}

/**
 * Makes the graph's store: counts what of its statements make is there, and runs each, in one transaction, unless all
 * of it is. A user who may only read the file is refused even a `CREATE ... IF NOT EXISTS` over a table that is there,
 * so it is looked for first. A store whose tables give a deleted row's id again is refused (see SqliteGraph.ensure).
 * Inside a transaction it is made in that transaction. Two processes that each find it missing make it one after the other.
 */
function ensure(db: SqliteDatabase, graph: SqliteGraph, inTransaction: boolean): void {
    graph.ensure(
        (statement) => Object.values(db.prepare(statement).get() ?? {})[0],
        (statements) => {
            if (inTransaction) {
                statements.forEach((it) => db.exec(it));
                return;
            }
            db.exec('BEGIN IMMEDIATE');
            try {
                statements.forEach((it) => db.exec(it));
                db.exec('COMMIT');
            } catch (e) {
                db.exec('ROLLBACK');
                throw e;
            }
        }
    );
}
