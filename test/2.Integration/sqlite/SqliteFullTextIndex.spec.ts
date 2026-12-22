import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CursorSpecification,
    DatabaseRegistry,
    DatabaseType,
    FullTextIndex,
    fullTextIndex,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    SqliteBackend,
    StatelessGraphObjectManager,
    TargetModel,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { SqliteConnection } from '@/connection/sqlite/SqliteConnection';
import { SqliteDatabase } from '@/connection/sqlite/SqliteDriver';
import { SqliteFunctions } from '@/connection/sqlite/SqliteFunctions';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { GraphStatement } from '@/backend/GraphStatement';

jest.setTimeout(60_000);

@NodeFragment({ labels: ['Note'] })
class Note {
    @NodeId() id: string;
    title?: string;
    @FullTextIndex() body?: string;
}

/** A node of the index's label and one more: its search finds its candidates by the FTS5 table's `MATCH`. */
@NodeFragment({ labels: ['Note', 'Tagged'] })
class TaggedNote {
    @NodeId() id: string;
    @FullTextIndex() body?: string;
}

const CORPUS: { id: string; title: string; body: string }[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'manager', 'fulltext', 'docs-corpus.json'), 'utf8')
);

/** Queries of the corpus, of each form the module reads: words, a phrase, required and excluded terms, a prefix. */
const QUERIES = [
    'GraphObjectManager',
    'agent process persistence',
    'full-text search',
    'vector index',
    '"vector index"',
    '+schema marker',
    'cascade -delete',
    'transact*',
    'Cypher on a relational database',
    'connection provider',
    'title:query'
];

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-fts-'));
const file = path.join(folder, 'fts.db');
const NAME = 'fts';

const registry = new ModelRegistry();
const backend = new SqliteBackend();
const note: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(Note) };
const tagged: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(TaggedNote) };
const spec = fullTextIndex('Note', 'body');
const make = (id: string, body: string, title?: string): Note => Object.assign(new Note(), { id, body, title });

/** The statements a connection's file was given, each as it was prepared or run. */
class Recorded {
    readonly statements: string[] = [];
    private readonly restores: (() => void)[] = [];

    /** @param before run, where given, as each statement that was prepared is first read */
    constructor(
        readonly db: SqliteDatabase,
        before?: (sql: string) => void
    ) {
        const prepare = db.prepare.bind(db);
        const exec = db.exec.bind(db);
        const prepared = jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
            this.statements.push(sql);
            const statement = prepare(sql);
            if (before) {
                const get = statement.get.bind(statement);
                statement.get = (...values: any[]) => {
                    const row = get(...values);
                    before(sql);
                    return row;
                };
            }
            return statement;
        });
        const ran = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
            this.statements.push(sql);
            exec(sql);
        });
        this.restores.push(
            () => prepared.mockRestore(),
            () => ran.mockRestore()
        );
    }

    restore(): void {
        this.restores.splice(0).forEach((it) => it());
    }

    ran(text: string): boolean {
        return this.statements.some((it) => it.includes(text));
    }
}

describe('a SQLite full-text index (liberation-data/drivine-cypher-spec#834)', () => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;
    let fts5: string;
    /** The catch-up's statements and its check, as the module plans them for the index. */
    let behind: string;
    let catchUpStatements: string[];

    const connect = async (): Promise<SqliteConnection> =>
        (await DatabaseRegistry.getInstance().connectionProvider(NAME)!.connect()) as SqliteConnection;

    /** A connection to the file that may only read it, as Drivine opens one, with Drivine's functions. */
    const readOnly = (): SqliteConnection => {
        const { DatabaseSync }: any = require('node:sqlite');
        const db: SqliteDatabase = new DatabaseSync(file, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 0');
        SqliteFunctions.register(db);
        return new SqliteConnection(db, new PostgresResultMapper(), 30_000, (it) => it.close());
    };

    /** The search of `text` on `connection`, the index looked up as the object manager looks it up. */
    const statementOn = async (
        connection: SqliteConnection,
        text: string,
        target: TargetModel = note
    ): Promise<GraphStatement> => {
        const lookup = backend.fullTextIndex('Note', ['body']);
        const index = lookup.found(await connection.query(lookup.statement.spec()));
        return backend.matching(target, { label: 'Note', properties: ['body'], text, index, limit: 50 });
    };

    const searchOn = async (connection: SqliteConnection, text: string, target: TargetModel = note) => {
        const statement = await statementOn(connection, text, target);
        const rows = await connection.query<{ value: any; score: number }>(statement.spec());
        return rows.map((it: any) => [it.value.props.id, it.score]);
    };

    const ids = (hits: any[][]): string[] => hits.map((it) => it[0]);

    const queued = async (): Promise<number> =>
        Number((await pm.query<any>(new QuerySpecification(`SELECT COUNT(*) AS n FROM ${fts5}_q`)))[0].n);

    const scores = async (target: typeof Note | typeof TaggedNote) =>
        Promise.all(
            QUERIES.map(async (query) =>
                (await gom.loadMatching(target as typeof Note, query, { topK: 50 })).map((it) => [
                    it.value.id,
                    it.score
                ])
            )
        );

    beforeAll(async () => {
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: file })
            .register(NAME);
        pm = new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance()).get(
            NAME,
            'NON_TRANSACTIONAL'
        );
        gom = new StatelessGraphObjectManager(pm, backend, registry);
        await gom.saveAll(CORPUS.map((it) => make(it.id, it.body, it.title)));
        await gom.saveAll(
            CORPUS.slice(0, 40).map((it) => Object.assign(new TaggedNote(), { id: `tagged-${it.id}`, body: it.body }))
        );
    });

    afterAll(async () => {
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('should find through the FTS5 table what a search of every node finds, in the same order, scored alike', async () => {
        const bare = await scores(Note);
        const bareTagged = await scores(TaggedNote);
        await gom.indexes.ensure(spec);
        const connection = await connect();
        try {
            const lookup = backend.fullTextIndex('Note', ['body']);
            fts5 = lookup.found(await connection.query(lookup.statement.spec())).fts5!;
            expect(fts5).toBeDefined();
            const statement = await statementOn(connection, 'vector index');
            expect(statement.text).toContain(fts5);
            behind = statement.catchUp!.behind;
            catchUpStatements = statement.catchUp!.statements;
            expect((await statementOn(connection, 'vector index', tagged)).text).toContain(`${fts5} MATCH`);
        } finally {
            await connection.release();
        }
        const indexed = await scores(Note);
        const indexedTagged = await scores(TaggedNote);
        expect(indexed.flat().length).toBeGreaterThan(QUERIES.length);
        // Ids in the same order, each score to the last bit, as the module scores with the table as without (Fts5ScoresGateTest).
        expect(indexed).toEqual(bare);
        expect(indexedTagged).toEqual(bareTagged);
    });

    it("should read the label's figures from its statistics row, which drivine_fail guards without failing a search", async () => {
        const connection = await connect();
        try {
            const statement = await statementOn(connection, 'GraphObjectManager');
            expect(statement.text).toContain('drivine_ft_stats');
            expect(statement.text).toContain('drivine_fail(');
            // Registered as not deterministic, drivine_fail is called only where the figures are gone.
            expect(ids(await searchOn(connection, 'GraphObjectManager')).length).toBeGreaterThan(0);
            await connection.startTransaction();
            try {
                await connection.query(
                    new QuerySpecification(`DELETE FROM drivine_ft_stats WHERE object_name = $name`).bind({
                        name: fts5
                    })
                );
                await expect(searchOn(connection, 'GraphObjectManager')).rejects.toThrow(/figures for .* are missing/);
                expect(connection.db.isTransaction).toBe(true);
            } finally {
                await connection.rollbackTransaction();
            }
            expect(ids(await searchOn(connection, 'GraphObjectManager')).length).toBeGreaterThan(0);
        } finally {
            await connection.release();
        }
    });

    it('should catch the table up with a node written after the index was made, then find it', async () => {
        await gom.save(make('late', 'zanzibar quoll'));
        expect(await queued()).toBe(1);
        const connection = await connect();
        const recorded = new Recorded(connection.db);
        try {
            expect(ids(await searchOn(connection, 'quoll'))).toEqual(['late']);
            expect(recorded.ran(catchUpStatements[0])).toBe(true);
            expect(recorded.ran(`${fts5}_v`)).toBe(true);
        } finally {
            recorded.restore();
            await connection.release();
        }
        expect(await queued()).toBe(0);
    });

    it('should run no catch-up where nothing is queued, so a connection that may only read still reads the index', async () => {
        expect(await queued()).toBe(0);
        const connection = readOnly();
        const recorded = new Recorded(connection.db);
        try {
            expect(ids(await searchOn(connection, 'quoll'))).toEqual(['late']);
            expect(recorded.ran(behind)).toBe(true);
            expect(catchUpStatements.some((it) => recorded.ran(it))).toBe(false);
            expect(recorded.ran(`${fts5}_v`)).toBe(true);
        } finally {
            recorded.restore();
            await connection.release();
        }
    });

    it('should search every node where a connection that may only read finds a node queued, and still find it', async () => {
        await gom.save(make('queued-ro', 'quoll wombat'));
        const connection = readOnly();
        const recorded = new Recorded(connection.db);
        try {
            expect(ids(await searchOn(connection, 'wombat'))).toEqual(['queued-ro']);
            expect(recorded.ran(catchUpStatements[0])).toBe(true);
            expect(recorded.ran('ROLLBACK TO drivine_fts_catch_up')).toBe(true);
            // The search run last is the one planned without the table.
            const last = recorded.statements.filter((it) => it.includes('drivine:json')).pop()!;
            expect(last).not.toContain(fts5);
        } finally {
            recorded.restore();
            await connection.release();
        }
        expect(await queued()).toBe(1);
    });

    it('should search every node at once where another connection holds the write lock, not wait for it', async () => {
        await gom.save(make('queued-busy', 'numbat'));
        const holder = await connect();
        const connection = await connect();
        const recorded = new Recorded(connection.db);
        await holder.startTransaction();
        try {
            const started = Date.now();
            expect(ids(await searchOn(connection, 'numbat'))).toEqual(['queued-busy']);
            // The provider waits 30 seconds for a lock; the catch-up doesn't wait at all.
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(recorded.ran('BEGIN DEFERRED')).toBe(true);
            expect(recorded.ran('ROLLBACK TO drivine_fts_catch_up')).toBe(true);
            expect(recorded.statements.filter((it) => it.includes('drivine:json')).pop()).not.toContain(fts5);
            expect(connection.db.isTransaction).toBe(false);
        } finally {
            recorded.restore();
            await holder.rollbackTransaction();
            await holder.release();
            await connection.release();
        }
        expect(await queued()).toBeGreaterThan(0);
        // With the lock free, the next search catches the table up.
        const next = await connect();
        try {
            expect(ids(await searchOn(next, 'numbat'))).toEqual(['queued-busy']);
        } finally {
            await next.release();
        }
        expect(await queued()).toBe(0);
    });

    it("should catch up under a savepoint of its own inside a caller's transaction, which goes on", async () => {
        const connection = await connect();
        const recorded = new Recorded(connection.db);
        await connection.startTransaction();
        try {
            // The caller's own write, which the search sees, as its transaction does.
            await connection.query(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["Note"]', '{"id":"in-tx","body":"bilby"}')`
                )
            );
            expect(ids(await searchOn(connection, 'bilby'))).toEqual(['in-tx']);
            expect(recorded.ran('SAVEPOINT drivine_fts_search')).toBe(true);
            expect(recorded.ran('BEGIN DEFERRED')).toBe(false);
            expect(recorded.ran(catchUpStatements[0])).toBe(true);
            expect(connection.inTransaction).toBe(true);
        } finally {
            await connection.rollbackTransaction();
            recorded.restore();
            await connection.release();
        }
        // The caller's rollback undid its write and the catch-up with it.
        expect(await gom.loadMatching(Note, 'bilby', { topK: 5 })).toEqual([]);
    });

    it("should roll back only the catch-up's savepoint where it can't write inside a caller's transaction", async () => {
        const connection = await connect();
        const recorded = new Recorded(connection.db);
        await connection.startTransaction();
        try {
            await connection.query(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["Note"]', '{"id":"kept","body":"potoroo"}')`
                )
            );
            // The catch-up's writes are refused as a read-only file's are (SQLITE_READONLY).
            connection.db.exec('PRAGMA query_only = 1');
            expect(ids(await searchOn(connection, 'potoroo'))).toEqual(['kept']);
            connection.db.exec('PRAGMA query_only = 0');
            expect(recorded.ran('ROLLBACK TO drivine_fts_catch_up')).toBe(true);
            expect(recorded.ran('RELEASE drivine_fts_search')).toBe(true);
            expect(connection.db.isTransaction).toBe(true);
            await connection.commitTransaction();
        } catch (e) {
            await connection.rollbackTransaction();
            throw e;
        } finally {
            recorded.restore();
            await connection.release();
        }
        // The caller's write was committed; its node, still queued, is caught up by the next search.
        expect(await queued()).toBe(1);
        expect((await gom.loadMatching(Note, 'potoroo', { topK: 5 })).map((it) => it.value.id)).toEqual(['kept']);
        expect(await queued()).toBe(0);
    });

    it('should read the check and the search in one snapshot, so a write between them leaves no node out', async () => {
        expect(await queued()).toBe(0);
        const writer = await connect();
        const connection = await connect();
        let wrote = false;
        // Between `behind` and the search, another connection writes a node whose words the table holds, changing
        // nothing a search reads: its trigger takes the node's words out of the table and queues it again.
        const recorded = new Recorded(connection.db, (sql) => {
            if (sql === behind && !wrote) {
                wrote = true;
                writer.db
                    .prepare(
                        `UPDATE drivine_node SET props = json_set(props, '$.body', props ->> '$.body') ` +
                            `WHERE props ->> '$.id' = 'late'`
                    )
                    .run();
            }
        });
        try {
            expect(ids(await searchOn(connection, 'zanzibar'))).toEqual(['late']);
            expect(wrote).toBe(true);
        } finally {
            recorded.restore();
            await connection.release();
            await writer.release();
        }
        expect(await queued()).toBe(1);
        expect((await gom.loadMatching(Note, 'zanzibar', { topK: 5 })).map((it) => it.value.id)).toEqual(['late']);
    });

    it('should refuse a cursor over a search that reads the FTS5 table, which would read it uncaught', async () => {
        const connection = await connect();
        try {
            const statement = await statementOn(connection, 'quoll');
            await expect(
                connection.openCursor(
                    new CursorSpecification<any>(statement.text)
                        .bind(statement.bindings)
                        .catchesUpFullText(statement.catchUp!)
                )
            ).rejects.toThrow(/catches the table up before it runs/);
        } finally {
            await connection.release();
        }
    });

    it('should drop the FTS5 table with the index, and search every node again, writes going on without its triggers', async () => {
        await gom.indexes.drop(spec);
        const tables = await pm.query<any>(
            new QuerySpecification(`SELECT name FROM sqlite_master WHERE name LIKE $prefix`).bind({
                prefix: `${fts5}%`
            })
        );
        expect(tables).toEqual([]);
        await gom.save(make('after-drop', 'quokka'));
        const connection = await connect();
        try {
            const statement = await statementOn(connection, 'quokka');
            expect(statement.catchUp).toBeUndefined();
            expect(statement.text).not.toContain(fts5);
            expect(ids(await searchOn(connection, 'quokka'))).toEqual(['after-drop']);
        } finally {
            await connection.release();
        }
    });
});
