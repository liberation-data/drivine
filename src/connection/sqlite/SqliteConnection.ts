import { timerStart } from '@/utils/Timing';
import { randomHex } from '@/utils/Random';
import { Connection } from '@/connection/Connection';
import { QuerySpecification } from '@/query/QuerySpecification';
import { ResultMapper } from '@/mapper/ResultMapper';
import { CursorSpecification } from '@/cursor/CursorSpecification';
import { StatementLogger } from '@/logger/StatementLogger';
import { DrivineLogger } from '@/logger';
import { DATABASE_FILE, ensuringGraph, JSON_ROWS, SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { RAISES_FLOOR, raisesFloor } from '@/backend/sql/WritePlan';
import { storeStatements } from '@/backend/StoreStatements';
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
import { CompiledSpecification, compiledSpecification } from '@/cypher/CompiledSpecification';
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
 * - The connection's account of its transaction is SQLite's own: after each begin, commit, rollback and release,
 *   whatever its outcome, and each statement, SQLite is asked whether it is in a transaction (see synced). A commit
 *   that fails with SQLite still in the transaction, as a deferred foreign key left unsatisfied does, leaves it open to
 *   be rolled back, and a connection is never given back inside a transaction (#1020).
 */
export class SqliteConnection implements Connection {
    private readonly logger = new DrivineLogger(SqliteConnection.name);
    private readonly id = randomHex(4);
    /** When the open transaction took the write lock, or undefined where SQLite is in none (see synced). */
    private lockedAt?: number;
    /** The cursors opened on the connection, closed as it is given back. */
    private readonly cursors: SqliteCursor<any>[] = [];
    /** The failure of the open transaction's statement that SQLite rolled the transaction back for, if it did. */
    private endedBy?: Error;
    /** The store whose write floor the open transaction raised, counted raised only once it commits (see raisedFloor). */
    private floorRaising?: string;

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

    /** Whether a transaction is open on the connection, as SQLite last told it (see synced). */
    get inTransaction(): boolean {
        return this.lockedAt !== undefined;
    }

    async query<T>(spec: QuerySpecification<T>): Promise<any[]> {
        this.refuseEnded();
        const given = spec.finalizedCopy('SQL');
        const cypher = given.statement.language === 'CYPHER' ? await this.compiled(given) : undefined;
        const finalizedSpec = cypher ?? given;
        if (raisesFloor(finalizedSpec.statement.text)) {
            await this.raisedFloor();
        }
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
        if (raisesFloor(finalizedSpec.statement.text)) {
            await this.raisedFloor();
        }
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

    /**
     * Takes the file's write lock, waiting for it where another connection holds it. Refused where SQLite rolled the
     * last transaction back itself, until that is rolled back.
     */
    async startTransaction(): Promise<void> {
        await this.waitingOutLocks(() => this.db.exec('BEGIN IMMEDIATE'), 'begun');
    }

    /**
     * Commits the transaction: refused where SQLite rolled it back itself, which only a rollback ends. A commit that
     * fails with SQLite still in the transaction leaves it open, for the rollback to end.
     */
    async commitTransaction(): Promise<void> {
        if (this.floorRaising !== undefined && !this.endedBy) {
            // A savepoint rolled back since the floor was raised may have undone it, and no statement after it may have
            // raised it again: the statements are safe to run again, and the store is counted raised only after the
            // commit (see synced).
            const statements = storeStatements('sqlite', this.graph).raiseFloor ?? [];
            this.guarded(() => statements.forEach((it) => this.db.exec(it)));
        }
        this.guarded(() => this.db.exec('COMMIT'), 'committed');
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
        const ended = this.endedBy !== undefined;
        this.endedBy = undefined;
        try {
            if (!ended || this.stillInTransaction()) {
                this.db.exec('ROLLBACK');
            }
        } catch (e) {
            if (this.lockedAt !== undefined || !/no transaction is active/.test((e as Error).message ?? '')) {
                throw e;
            }
        } finally {
            // A rollback that failed with SQLite still in the transaction leaves it open, for release to roll back.
            this.synced('rolled back');
        }
        return Promise.resolve();
    }

    /**
     * Gives the connection back. A transaction SQLite still has open, as one whose work or commit failed may leave it,
     * is rolled back first, so the file's lock goes with it; where that fails, the connection is given back as failed,
     * to be closed, never to be used again inside it. A cursor still open is closed: a statement not read to its end
     * keeps the file as it was when the statement began, and the connection's next user would read that.
     */
    async release(err?: Error): Promise<void> {
        if (err) {
            this.logger.warn(`Closing session with error: ${err}`);
        }
        await Promise.all(this.cursors.splice(0).map(async (it) => it.close()));
        this.endedBy = undefined;
        if (this.stillInTransaction()) {
            try {
                this.db.exec('ROLLBACK');
            } catch {
                // Still in the transaction: given back as failed, below.
            }
        }
        this.synced('released');
        this.handBack(this.db, !!err || this.lockedAt !== undefined);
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
        const cypher: CompiledSpecification<T> = compiledSpecification(
            spec,
            new SharedCypherCompiler('sqlite', {
                name: this.graph,
                vectorIndexes: vectors?.indexes,
                vectorTables: vectors?.tables
            })
        );
        const compiled = cypher.spec;
        // One that may write a moment in a time zone by name raises the store's write floor first (see raisedFloor).
        const marks = cypher.raisesFloor ? `${JSON_ROWS}\n${RAISES_FLOOR}` : JSON_ROWS;
        return Object.freeze(
            new QuerySpecification<T>()
                .withStatement({ text: `${marks}\n${compiled.statement.text}`, language: 'SQL' })
                .skip(compiled._skip)
                .limit(compiled._limit)
                .bind(compiled.parameters)
                .addPostProcessors(...compiled.postProcessors)
        );
    }

    /**
     * Brings the connection's account of its transaction into step with SQLite's own, as stillInTransaction reads it:
     * run after each begin, commit, rollback and release, whatever its outcome, and after each statement (see guarded).
     * Where SQLite is in a transaction, the connection is; where it is in none, the transaction the connection had open
     * has ended, `ending` as it was, and its long hold of the write lock is warned of. A `failure` that ended it, as
     * SQLite rolls a transaction back itself for a full disk, is kept, and the rest of the unit of work refused (see
     * refuseEnded).
     */
    private synced(ending: string, failure?: unknown): void {
        if (this.stillInTransaction()) {
            this.lockedAt ??= Date.now();
            return;
        }
        if (this.lockedAt !== undefined && failure !== undefined) {
            this.endedBy = failure instanceof Error ? failure : new Error(String(failure));
        }
        if (this.floorRaising !== undefined) {
            // Raised only where its transaction committed: one rolled back, or ended another way, leaves no floor, and
            // it is raised again.
            if (ending === 'committed' && failure === undefined) {
                floorsRaised.add(this.floorRaising);
            }
            this.floorRaising = undefined;
        }
        this.warnOfLongLock(ending);
    }

    /**
     * Raises the store's write floor, its `raiseFloor` statements (StoreStatements), before a statement that opens with
     * RAISES_FLOOR: a save or compiled Cypher that may write a moment in a time zone by name, which an earlier Drivine
     * would write back at its offset, its zone lost. The floor's triggers call `drivine_writes_1()`, which Drivine
     * registers on each connection and an earlier one doesn't, so an earlier client is refused its updates and keeps its
     * reads (the spec's README, "Values in the store", liberation-data/drivine-cypher-spec#255).
     *
     * Once for each store, its file and graph, in each process, and counted raised only once the transaction it ran in
     * commits: inside a transaction it is raised in it, ahead of the statement, and a rollback leaves no floor; outside
     * one, in a transaction of its own, committed before the statement runs.
     */
    private async raisedFloor(): Promise<void> {
        const store = this.floorStore();
        // Raised again in a transaction that raised it already, as its statements may run again: a savepoint rolled
        // back since may have undone it.
        if (floorsRaised.has(store)) {
            return;
        }
        const statements = storeStatements('sqlite', this.graph).raiseFloor;
        if (!statements?.length) {
            throw new DrivineError(
                `The statement writes a moment in a time zone by name, and the shared module wrote no statements ` +
                    `that raise the SQLite store's write floor for it.`
            );
        }
        const raise = (): void => statements.forEach((it) => this.db.exec(it));
        if (this.inTransaction) {
            this.guarded(raise);
            this.floorRaising = store;
            return;
        }
        await this.startTransaction();
        try {
            this.guarded(raise);
            this.floorRaising = store;
            await this.commitTransaction();
        } catch (e) {
            await this.rollbackTransaction().catch(() => undefined);
            throw e;
        }
    }

    /**
     * The store a write floor is raised on, as floorsRaised keys it: the file the connection has open and the graph, in
     * any case, as SQLite reads a table's name; a database in memory or a temporary one by the connection's own database,
     * as no other opens it.
     */
    private floorStore(): string {
        const file = String(Object.values(this.db.prepare(DATABASE_FILE).get() ?? {})[0] ?? '');
        return `${file === '' ? unnamedStore(this.db) : `file:${file}`}\u0000${this.graph.toLowerCase()}`;
    }

    /**
     * Warns where the transaction that ended held the write lock for longer than LONG_LOCK_MILLIS: no other writer could
     * write meanwhile. Warned once, as SQLite's transaction ends, however it ends (see synced).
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
        // try is a transaction of its own, rolled back before the next. One SQLite is left in, as where the rollback
        // fails, is the connection's to roll back (see guarded).
        return this.waitingOutLocks(() => {
            this.db.exec('BEGIN DEFERRED');
            try {
                const rows = this.inOneSnapshot(catchUp, run, compiled, without, true);
                this.db.exec('COMMIT');
                return rows;
            } catch (e) {
                rolledBack(this.db);
                throw e;
            }
        });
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
     * and nothing waits. `ending` is as guarded's.
     */
    private async waitingOutLocks<R>(statement: () => R, ending?: string): Promise<R> {
        const run = (): R => this.guarded(statement, ending);
        return this.lockedAt !== undefined ? run() : waitingOutLocks(run, this.busyTimeoutMillis);
    }

    /**
     * Runs `statement`, refused where SQLite has rolled the open transaction back itself, and then brings the
     * connection's account of its transaction into step with SQLite's (see synced). Where it fails in a transaction and
     * SQLite is in none, SQLite rolled the transaction back for the failure, which is kept, and each statement after it,
     * and the commit, is refused until it is rolled back. A statement that succeeds and leaves SQLite in a transaction,
     * or out of one, as the user's own `BEGIN` or `COMMIT` does, is taken as it is.
     *
     * `ending` names a statement that begins or ends a transaction, after which SQLite is always asked. After any other
     * that succeeds, SQLite is asked only where it can say at no cost (`isTransaction`): a driver that can't is asked
     * by a `BEGIN`, too dear for every statement, and is set right at the latest as the connection is given back.
     */
    private guarded<R>(statement: () => R, ending?: string): R {
        this.refuseEnded();
        let result: R;
        try {
            result = statement();
        } catch (e) {
            this.synced(ending ?? 'ended', e);
            throw e;
        }
        if (ending !== undefined || typeof this.db.isTransaction === 'boolean') {
            this.synced(ending ?? 'ended');
        }
        return result;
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

/** The stores whose write floor this process raised, and saw committed: see SqliteConnection's raisedFloor. */
const floorsRaised = new Set<string>();

/** A name for each database in memory or temporary database a floor is raised on, which no file names. */
const unnamedStores = new WeakMap<SqliteDatabase, string>();

/** The name of `db`, a database in memory or a temporary one, for floorsRaised: its own, for as long as it is open. */
function unnamedStore(db: SqliteDatabase): string {
    let name = unnamedStores.get(db);
    if (name === undefined) {
        name = `unnamed:${randomHex(8)}`;
        unnamedStores.set(db, name);
    }
    return name;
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
