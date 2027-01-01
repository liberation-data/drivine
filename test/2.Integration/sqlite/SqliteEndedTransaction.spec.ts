import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CursorSpecification,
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

jest.setTimeout(30_000);

/**
 * SQLite ends a transaction itself on some failures: a trigger's `RAISE(ROLLBACK, …)`, a full disk (`SQLITE_FULL`), an
 * I/O error or running out of memory among them. The statements after it in the same unit of work would run in
 * autocommit, each committed at once, and the rollback its caller expects would undo nothing. Each is refused instead,
 * and the commit, until the unit of work is rolled back (liberation-data/drivine#1019).
 */
describe('a SQLite transaction that SQLite rolled back itself', () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-ended-')));
    const file = path.join(folder, 'ended.db');
    let provider: SqliteConnectionProvider;

    const sql = (text: string, parameters: any[] = []): QuerySpecification<any> =>
        new QuerySpecification<any>(text).bind(parameters);
    const insert = (v: string): QuerySpecification<any> => sql('INSERT INTO t (v) VALUES (?)', [v]);

    /** The values of `t` in the file, read on a connection of its own, outside Drivine. */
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
    const failureOf = async (work: Promise<unknown>): Promise<any> =>
        work.then(
            () => undefined,
            (e) => e
        );

    /** A transaction on `connection` that wrote 'a', then inserted 'abort', which the trigger rolls back. */
    const abortedBySqlite = async (connection: SqliteConnection): Promise<void> => {
        await connection.startTransaction();
        await connection.query(insert('a'));
        await expect(connection.query(insert('abort'))).rejects.toThrow(/aborted/);
        expect(connection.db.isTransaction).toBe(false);
    };

    beforeAll(async () => {
        provider = new SqliteConnectionProvider('ended', DatabaseType.SQLITE, file);
        const connection = await provider.connect();
        try {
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

    it('should refuse a later write and the commit, keep none of its writes once rolled back, and work after', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await abortedBySqlite(connection);

            const later = await failureOf(connection.query(insert('after')));
            expect(later).toBeInstanceOf(DrivineError);
            expect(later.message).toMatch(/rolled back by SQLite/);
            expect(later.message).toMatch(/aborted/);
            expect(later.rootCause?.message).toMatch(/aborted/);
            expect(written()).toEqual([]);

            await expect(connection.commitTransaction()).rejects.toThrow(/rolled back by SQLite/);
            expect(written()).toEqual([]);

            await connection.rollbackTransaction();
            expect(written()).toEqual([]);

            await connection.startTransaction();
            await connection.query(insert('ok'));
            await connection.commitTransaction();
            expect(written()).toEqual(['ok']);
        } finally {
            await connection.release();
        }
    });

    it('should refuse a read, a cursor opened after, and a cursor opened before', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.query(insert('x'));
            await connection.query(insert('y'));
            await connection.startTransaction();
            const before = await connection.openCursor(new CursorSpecification<any>('SELECT v FROM t ORDER BY rowid'));
            expect(await before.read(1)).toEqual([{ v: 'x' }]);
            await expect(connection.query(insert('abort'))).rejects.toThrow(/aborted/);

            await expect(connection.query(sql('SELECT v FROM t'))).rejects.toThrow(/rolled back by SQLite/);
            await expect(connection.openCursor(new CursorSpecification<any>('SELECT v FROM t'))).rejects.toThrow(
                /rolled back by SQLite/
            );
            await expect(before.read(1)).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
        } finally {
            await connection.release();
        }
        expect(written()).toEqual(['x', 'y']);
    });

    it("should refuse the rest where SQLite ended it as a cursor's statement stepped, not as it opened", async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            // A statement runs as its cursor steps: SQLite makes an INSERT … RETURNING's changes at its first step, so
            // the trigger's RAISE(ROLLBACK) comes at the cursor's read, after it opened.
            const cursor = await connection.openCursor(
                new CursorSpecification<any>(`INSERT INTO t (v) VALUES ('b'), ('abort'), ('c') RETURNING v`)
            );
            expect(connection.inTransaction).toBe(true);
            await expect(cursor.read(1)).rejects.toThrow(/aborted/);
            expect(connection.db.isTransaction).toBe(false);

            await expect(connection.query(insert('after'))).rejects.toThrow(/rolled back by SQLite/);
            await expect(connection.commitTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
            await connection.query(insert('ok'));
        } finally {
            await connection.release();
        }
        expect(written()).toEqual(['ok']);
    });

    it('should hand the connection back where it is released without a rollback', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        await abortedBySqlite(connection);
        await connection.release();
        const next = (await provider.connect()) as SqliteConnection;
        try {
            expect(next.db).toBe(connection.db);
            await next.query(insert('ok'));
        } finally {
            await next.release();
        }
        expect(written()).toEqual(['ok']);
    });

    it('should still give a rollback that fails where SQLite is not known to have ended the transaction', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            // Ended behind the connection's back: no failure of a statement of its own told it so.
            connection.db.exec('ROLLBACK');
            await expect(connection.rollbackTransaction()).rejects.toThrow(/no transaction is active/);
        } finally {
            await connection.release();
        }
        expect(written()).toEqual([]);
    });

    it('should refuse the rest where a full disk ended it (SQLITE_FULL)', async () => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            const pages = Number((await connection.query<any>(sql('PRAGMA page_count')))[0].page_count);
            await connection.query(sql(`PRAGMA max_page_count = ${pages + 2}`));
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.query(insert('x'.repeat(1_000_000)))).rejects.toThrow(/disk is full/);
            expect(connection.db.isTransaction).toBe(false);
            await expect(connection.query(insert('after'))).rejects.toThrow(/rolled back by SQLite/);
            await expect(connection.commitTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
            await connection.query(sql('PRAGMA max_page_count = 1073741823'));
        } finally {
            await connection.release();
        }
        expect(written()).toEqual([]);
    });

    it('should tell on a driver that does not say whether a transaction is open', async () => {
        const { DatabaseSync }: any = require('node:sqlite');
        const real = new DatabaseSync(file);
        SqliteFunctions.register(real);
        const db: SqliteDatabase = {
            prepare: (it) => real.prepare(it),
            exec: (it) => real.exec(it),
            close: () => real.close(),
            function: (...args) => real.function(...args)
        };
        const connection = new SqliteConnection(db, new PostgresResultMapper(), 30_000, (it) => it.close());
        try {
            await connection.startTransaction();
            await connection.query(insert('a'));
            await expect(connection.query(insert('abort'))).rejects.toThrow(/aborted/);
            await expect(connection.query(insert('after'))).rejects.toThrow(/rolled back by SQLite/);
            await expect(connection.commitTransaction()).rejects.toThrow(/rolled back by SQLite/);
            await connection.rollbackTransaction();
            expect(real.isTransaction).toBe(false);
        } finally {
            await connection.release();
        }
        expect(written()).toEqual([]);
    });

    describe('in a unit of work', () => {
        let pm: PersistenceManager;

        beforeAll(() => {
            DatabaseRegistry.getInstance()
                .builder()
                .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: file })
                .register('ended-unit');
            pm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('ended-unit');
        });

        afterAll(async () => {
            await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
            DatabaseRegistry.tearDown();
        });

        it('should keep none of the writes of a unit of work that went on after SQLite ended it', async () => {
            const failure = await failureOf(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await pm.execute(insert('a'));
                        // The caller catches the failure and goes on.
                        await pm.execute(insert('abort')).catch(() => undefined);
                        await pm.execute(insert('after'));
                    })
            );
            expect(failure?.message).toMatch(/rolled back by SQLite/);
            expect(written()).toEqual([]);
            await pm.execute(insert('ok'));
            expect(written()).toEqual(['ok']);
        });

        it('should refuse the commit of a unit of work that caught every failure, and roll it back', async () => {
            const failure = await failureOf(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await pm.execute(insert('a'));
                        await pm.execute(insert('abort')).catch(() => undefined);
                        await pm.execute(insert('after')).catch(() => undefined);
                    })
            );
            expect(failure?.message).toMatch(/rolled back by SQLite/);
            expect(written()).toEqual([]);
            await pm.execute(insert('ok'));
            expect(written()).toEqual(['ok']);
        });
    });
});
