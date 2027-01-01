import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DatabaseRegistry,
    DatabaseType,
    DrivineError,
    inDrivineContext,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    SqliteConnection,
    SqliteConnectionProvider,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { openSqlite, SqliteDatabase } from '@/connection/sqlite/SqliteDriver';
import { SqliteFunctions } from '@/connection/sqlite/SqliteFunctions';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { LONG_LOCK_MILLIS } from '@/connection/sqlite/SqliteConnection';
import { DrivineLogger } from '@/logger';

jest.setTimeout(30_000);

/**
 * A SQLite connection's account of its transaction is SQLite's own after every begin, commit, rollback and release,
 * however each ends, so a connection is never given back to the pool inside a transaction: there its write lock would
 * stop every other writer, the next user's `BEGIN` would be refused, and its reads would see the rows the transaction
 * left uncommitted (liberation-data/drivine#1020).
 */
describe("a SQLite connection's transaction, after it fails to end", () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-tx-state-')));
    const file = path.join(folder, 'state.db');
    let provider: SqliteConnectionProvider;

    const sql = (text: string, parameters: any[] = []): QuerySpecification<any> =>
        new QuerySpecification<any>(text).bind(parameters);
    /** A child whose parent isn't there: refused only as its transaction commits, the key being deferred. */
    const orphan = sql('INSERT INTO child (id, parent) VALUES (1, 99)');
    const insert = (v: string): QuerySpecification<any> => sql('INSERT INTO t (v) VALUES (?)', [v]);

    /** The rows of `table` in the file, read on a connection of its own, outside Drivine. */
    const counted = (table: string): number => {
        const db = openSqlite(file);
        try {
            return Number(Object.values(db.prepare(`SELECT count(*) FROM ${table}`).get() ?? {})[0]);
        } finally {
            db.close();
        }
    };
    const written = (): string[] => {
        const db = openSqlite(file);
        try {
            return db
                .prepare('SELECT v FROM t ORDER BY rowid')
                .all()
                .map((it: any) => String(it.v));
        } finally {
            db.close();
        }
    };

    /** The next connection of the pool, `previous`'s database again, which begins a transaction and sees no orphan. */
    const nextIsClean = async (previous: SqliteConnection): Promise<void> => {
        const next = (await provider.connect()) as SqliteConnection;
        try {
            expect(next.db).toBe(previous.db);
            expect(next.db.isTransaction).toBe(false);
            await next.startTransaction();
            expect(await next.query(sql('SELECT count(*) AS n FROM child'))).toEqual([{ n: 0 }]);
            expect(await next.query(sql('SELECT count(*) AS n FROM t'))).toEqual([{ n: 0 }]);
            await next.rollbackTransaction();
        } finally {
            await next.release();
        }
    };

    /**
     * A driver over the file whose `ROLLBACK` fails, as one SQLite refuses would, the first `failing` times, leaving
     * the transaction open: given to a connection that hands it back to `handedBack`.
     */
    type Failing = { db: SqliteDatabase; real: any };
    const failingRollbacks = (failing: number): Failing => {
        const { DatabaseSync }: any = require('node:sqlite');
        const real = new DatabaseSync(file);
        real.exec('PRAGMA busy_timeout = 0');
        SqliteFunctions.register(real);
        let left = failing;
        const db: SqliteDatabase = {
            get isTransaction() {
                return real.isTransaction;
            },
            prepare: (it) => real.prepare(it),
            exec: (it) => {
                if (it === 'ROLLBACK' && left-- > 0) {
                    throw new Error('the rollback failed');
                }
                real.exec(it);
            },
            close: () => real.close(),
            function: (...args) => real.function(...args)
        };
        return { db, real };
    };

    beforeAll(async () => {
        provider = new SqliteConnectionProvider('state', DatabaseType.SQLITE, file);
        const connection = await provider.connect();
        try {
            await connection.query(sql('CREATE TABLE parent (id INTEGER PRIMARY KEY)'));
            await connection.query(
                sql(
                    'CREATE TABLE child (id INTEGER PRIMARY KEY, ' +
                        'parent INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)'
                )
            );
            await connection.query(sql('CREATE TABLE t (v TEXT)'));
            await connection.query(
                sql(
                    `CREATE TRIGGER t_abort BEFORE INSERT ON t WHEN NEW.v = 'abort' ` +
                        `BEGIN SELECT RAISE(ROLLBACK, 'aborted'); END`
                )
            );
        } finally {
            await connection.release();
        }
    });

    beforeEach(async () => {
        const connection = await provider.connect();
        try {
            await connection.query(sql('DELETE FROM t'));
        } finally {
            await connection.release();
        }
    });

    afterAll(async () => {
        await provider.end();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('should roll back on release a transaction whose commit failed, and hand back a connection in none', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        await connection.startTransaction();
        await connection.query(orphan);
        await expect(connection.commitTransaction()).rejects.toThrow(/FOREIGN KEY constraint failed/);
        // SQLite is still in the transaction, and so is the connection: it is the caller's to roll back.
        expect(connection.db.isTransaction).toBe(true);
        expect(connection.inTransaction).toBe(true);
        await connection.release();
        expect(connection.db.isTransaction).toBe(false);
        expect(counted('child')).toBe(0);
        await nextIsClean(connection);
    });

    it('should roll back a transaction whose commit failed when the caller rolls it back', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(orphan);
            await expect(connection.commitTransaction()).rejects.toThrow(/FOREIGN KEY constraint failed/);
            await connection.rollbackTransaction();
            expect(connection.db.isTransaction).toBe(false);
            expect(connection.inTransaction).toBe(false);
        } finally {
            await connection.release();
        }
        await nextIsClean(connection);
    });

    it('should hand back as failed a connection whose transaction is still open after its rollbacks failed', async () => {
        const { db, real }: Failing = failingRollbacks(Infinity);
        const handedBack: boolean[] = [];
        const connection = new SqliteConnection(db, new PostgresResultMapper(), 30_000, (_, failed) =>
            handedBack.push(failed)
        );
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.rollbackTransaction()).rejects.toThrow(/the rollback failed/);
            expect(connection.inTransaction).toBe(true);
            await connection.release();
            expect(handedBack).toEqual([true]);
        } finally {
            real.close();
        }
        expect(written()).toEqual([]);
    });

    it('should roll back on release a transaction whose rollback failed, and hand it back healthy', async () => {
        const { db, real }: Failing = failingRollbacks(1);
        const handedBack: boolean[] = [];
        const connection = new SqliteConnection(db, new PostgresResultMapper(), 30_000, (_, failed) =>
            handedBack.push(failed)
        );
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.rollbackTransaction()).rejects.toThrow(/the rollback failed/);
            await connection.release();
            expect(handedBack).toEqual([false]);
            expect(real.isTransaction).toBe(false);
        } finally {
            real.close();
        }
        expect(written()).toEqual([]);
    });

    it("should roll back on release a transaction the user's own BEGIN opened", async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        await connection.query(sql('BEGIN'));
        await connection.query(insert('a'));
        expect(connection.inTransaction).toBe(true);
        await expect(connection.startTransaction()).rejects.toThrow(/within a transaction/);
        await connection.release();
        expect(written()).toEqual([]);
        await nextIsClean(connection);
    });

    it('should refuse to begin a transaction while the last one, rolled back by SQLite itself, is not rolled back', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.query(insert('abort'))).rejects.toThrow(/aborted/);
            expect(connection.inTransaction).toBe(false);
            await expect(connection.startTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
            await connection.startTransaction();
            expect(connection.inTransaction).toBe(true);
            await connection.rollbackTransaction();
        } finally {
            await connection.release();
        }
        expect(written()).toEqual([]);
    });

    it('should not take a transaction to be open where its BEGIN was turned away by a lock', async () => {
        const holder = (await provider.connect()) as SqliteConnection;
        const raw = openSqlite(file);
        raw.exec('PRAGMA busy_timeout = 0');
        const handedBack: boolean[] = [];
        const other = new SqliteConnection(raw, new PostgresResultMapper(), 50, (_, failed) => handedBack.push(failed));
        try {
            await holder.startTransaction();
            await expect(other.startTransaction()).rejects.toThrow();
            expect(other.inTransaction).toBe(false);
            expect(other.db.isTransaction).toBe(false);
        } finally {
            await holder.rollbackTransaction();
            await holder.release();
            await other.release();
            raw.close();
        }
        expect(handedBack).toEqual([false]);
    });

    it("should take the user's own COMMIT as ending the transaction, and not blame SQLite for a later failure", async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await connection.query(sql('COMMIT'));
            expect(connection.inTransaction).toBe(false);
            // Outside a transaction, the trigger's rollback fails only its own statement: the next runs.
            const failure = await connection.query(insert('abort')).then(
                () => undefined,
                (e) => e
            );
            expect(failure?.message).toMatch(/aborted/);
            expect(failure).not.toBeInstanceOf(DrivineError);
            await connection.query(insert('b'));
        } finally {
            await connection.release();
        }
        expect(written()).toEqual(['a', 'b']);
    });

    it("should take the user's own ROLLBACK as ending the transaction, so the caller's rollback finds it over", async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await connection.query(sql('ROLLBACK'));
            await connection.rollbackTransaction();
        } finally {
            await connection.release();
        }
        expect(written()).toEqual([]);
    });

    it('should warn once of a long lock held by a transaction whose commit failed, as it is rolled back or released', async () => {
        const warn = jest.spyOn(DrivineLogger.prototype, 'warn');
        const now = jest.spyOn(Date, 'now');
        try {
            for (const end of ['rollback', 'release'] as const) {
                warn.mockClear();
                now.mockReturnValue(1_000);
                const connection = (await provider.connect()) as SqliteConnection;
                await connection.startTransaction();
                await connection.query(orphan);
                now.mockReturnValue(1_000 + LONG_LOCK_MILLIS + 1);
                await expect(connection.commitTransaction()).rejects.toThrow(/FOREIGN KEY constraint failed/);
                if (end === 'rollback') {
                    await connection.rollbackTransaction();
                }
                await connection.release();
                const warned = warn.mock.calls
                    .map(([message]) => String(message))
                    .filter((it) => it.includes('write lock'));
                expect(warned).toEqual([expect.stringContaining(end === 'rollback' ? 'rolled back' : 'released')]);
            }
        } finally {
            now.mockRestore();
            warn.mockRestore();
        }
        expect(counted('child')).toBe(0);
    });

    it('should roll back on release a transaction whose commit failed, on a driver that does not say whether one is open', async () => {
        const { DatabaseSync }: any = require('node:sqlite');
        const real = new DatabaseSync(file);
        real.exec('PRAGMA foreign_keys = ON');
        SqliteFunctions.register(real);
        const db: SqliteDatabase = {
            prepare: (it) => real.prepare(it),
            exec: (it) => real.exec(it),
            close: () => real.close(),
            function: (...args) => real.function(...args)
        };
        const handedBack: boolean[] = [];
        const connection = new SqliteConnection(db, new PostgresResultMapper(), 30_000, (_, failed) =>
            handedBack.push(failed)
        );
        try {
            await connection.startTransaction();
            await connection.query(orphan);
            await expect(connection.commitTransaction()).rejects.toThrow(/FOREIGN KEY constraint failed/);
            expect(real.isTransaction).toBe(true);
            expect(connection.inTransaction).toBe(true);
            await connection.release();
            expect(real.isTransaction).toBe(false);
            expect(handedBack).toEqual([false]);
        } finally {
            real.close();
        }
        expect(counted('child')).toBe(0);
    });

    it('should keep a commit that fails with SQLite having rolled the transaction back, refuse the rest, and end it on rollback', async () => {
        const failing: Failing = failingRollbacks(0);
        const db: SqliteDatabase = failing.db;
        const real: any = failing.real;
        const raw = db.exec;
        let failCommit = true;
        db.exec = (it) => {
            if (it === 'COMMIT' && failCommit) {
                failCommit = false;
                real.exec('ROLLBACK');
                throw new Error('disk I/O error on commit');
            }
            raw(it);
        };
        const handedBack: boolean[] = [];
        const connection = new SqliteConnection(db, new PostgresResultMapper(), 30_000, (_, failed) =>
            handedBack.push(failed)
        );
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.commitTransaction()).rejects.toThrow(/disk I\/O error on commit/);
            expect(connection.inTransaction).toBe(false);
            await expect(connection.commitTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await expect(connection.startTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
            await connection.startTransaction();
            await connection.query(insert('b'));
            await connection.commitTransaction();
            await connection.release();
            expect(handedBack).toEqual([false]);
        } finally {
            real.close();
        }
        expect(written()).toEqual(['b']);
    });

    describe('in a unit of work', () => {
        let pm: PersistenceManager;

        beforeAll(() => {
            DatabaseRegistry.getInstance()
                .builder()
                .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: file })
                .register('state-unit');
            pm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('state-unit');
        });

        afterAll(async () => {
            await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
            DatabaseRegistry.tearDown();
        });

        it('should roll back a unit of work whose commit failed, and give the next one a clean connection', async () => {
            await expect(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await pm.execute(orphan);
                    })
            ).rejects.toThrow(/FOREIGN KEY constraint failed/);
            expect(counted('child')).toBe(0);
            const seen = await inDrivineContext()
                .withTransaction()
                .run(async () => pm.query<any>(sql('SELECT count(*) AS n FROM child')));
            expect(seen).toEqual([{ n: 0 }]);
            expect(await pm.query<any>(sql('SELECT count(*) AS n FROM child'))).toEqual([{ n: 0 }]);
        });
    });
});
