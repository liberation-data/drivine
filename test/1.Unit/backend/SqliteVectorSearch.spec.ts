import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CursorSpecification,
    DatabaseRegistry,
    DatabaseType,
    DrivineError,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    SqliteBackend,
    SqliteGraph,
    StatelessGraphObjectManager,
    TargetModel,
    TransactionContextHolder,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import type { NearestSearch } from '@/backend/GraphBackend';
import { GraphStatement } from '@/backend/GraphStatement';
import { vectorRequest } from '@/backend/sqlite/SqliteSearch';
import { SqliteConnection } from '@/connection/sqlite/SqliteConnection';
import { SqliteDatabase } from '@/connection/sqlite/SqliteDriver';
import { SqliteFunctions } from '@/connection/sqlite/SqliteFunctions';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { vectorRequestJson, vectorSearch } from '@/cypher/SharedCypherCompiler';

@NodeFragment({ labels: ['Doc', 'Kept'] })
class Doc {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

const SIDE = 'drivine_v2_Docembedding_1a2b3c';

/**
 * A nearest search on SQLite is the shared module's (liberation-data/drivine-cypher-spec#834): the request Drivine for
 * TypeScript sends, byte for byte as drivine-python sends it, the module's candidates read with no second join of the node
 * table, and the side table's catch-up, which the connection runs first and passes over where it can't write, as the
 * search is right without it.
 */
describe('A SQLite nearest search from the shared module', () => {
    const doc: TargetModel = { kind: 'NODE_FRAGMENT', model: new ModelRegistry().fragment(Doc) };
    const backend = new SqliteBackend(new SqliteGraph());
    const search: NearestSearch = {
        label: 'Doc',
        property: 'embedding',
        similarity: 'COSINE',
        k: 5,
        dimensions: 3,
        vector: [1, 0, 0]
    };

    it('should send the request as drivine-python sends it, each key in its place and only where given', () => {
        expect(vectorRequestJson('sqlite', 'drivine', vectorRequest(doc, search))).toEqual(
            '{"store":"sqlite","graph":{"name":"drivine"},"vector":{"labels":["Doc","Kept"],"property":"embedding",' +
                '"similarity":"COSINE","size":3,"topK":5}}'
        );
        expect(
            vectorRequestJson(
                'sqlite',
                'drivine',
                vectorRequest(doc, {
                    ...search,
                    label: 'TenantA',
                    similarity: 'EUCLIDEAN',
                    k: 20,
                    limit: 4,
                    partitionLabel: 'TenantA',
                    index: { dimensions: 3, table: SIDE }
                })
            )
        ).toEqual(
            '{"store":"sqlite","graph":{"name":"drivine"},"vector":{"labels":["Doc","Kept"],"property":"embedding",' +
                '"similarity":"EUCLIDEAN","size":3,"topK":4,"searchK":20,"partitionLabel":"TenantA",' +
                `"index":{"dimensions":3,"table":"${SIDE}"}}}`
        );
        // A k or a limit past a Java int, which SQLite's LIMIT took, is asked for as the largest one holds, as a full-text
        // search's is, where the module would refuse the number.
        expect(
            vectorRequestJson('sqlite', 'drivine', vectorRequest(doc, { ...search, k: 2 ** 40, limit: 2 ** 35 }))
        ).toContain('"topK":2147483647,"searchK":2147483647');
        expect(vectorRequestJson('sqlite', 'drivine', vectorRequest(doc, { ...search, k: 2 ** 40 }))).toContain(
            '"topK":2147483647}'
        );
        // A record of an earlier form names no table: the size alone.
        expect(
            vectorRequestJson('sqlite', 'drivine', vectorRequest(doc, { ...search, index: { dimensions: 3 } }))
        ).toContain('"index":{"dimensions":3}}');
    });

    it("should read the module's candidates as the row a filter reads, bind its parameters and the vector by its name", () => {
        const planned = vectorSearch('sqlite', 'drivine', vectorRequest(doc, { ...search, k: 20, limit: 4 }));
        const statement = backend.nearest(doc, { ...search, k: 20, limit: 4, threshold: true, where: 'n_.nid > 0' });
        expect(statement.text).toContain(`FROM (${planned.statement}) n_\n`);
        expect(statement.text).toContain('WHERE n_.score >= $_threshold AND (n_.nid > 0)\n');
        expect(statement.text).toContain('ORDER BY n_.score DESC, n_.nid\nLIMIT 4');
        // The node table is read only within the module's candidates.
        expect(statement.text.split('JOIN drivine_node').length).toEqual(planned.statement.split('JOIN drivine_node').length);
        expect(statement.bindings).toEqual({ ...planned.parameters, [planned.vector]: [1, 0, 0] });
        expect(planned.vector).toEqual('_cy_vec1');
    });

    it('should carry the side table’s catch-up only where the search reads it, with nothing to run in its place', () => {
        expect(backend.nearest(doc, search).catchUp).toBeUndefined();
        expect(backend.nearest(doc, { ...search, index: { dimensions: 3 } }).catchUp).toBeUndefined();
        const statement = backend.nearest(doc, { ...search, index: { dimensions: 3, table: SIDE } });
        const planned = vectorSearch(
            'sqlite',
            'drivine',
            vectorRequest(doc, { ...search, index: { dimensions: 3, table: SIDE } })
        );
        expect(statement.text).toContain(SIDE);
        expect(statement.catchUp!.behind).toEqual(planned.behind);
        expect(statement.catchUp!.statements).toEqual(planned.catchUp);
        expect(statement.catchUp!.without).toBeUndefined();
        expect(statement.spec().finalizedCopy('SQL')._searchCatchUp).toBe(statement.catchUp);
        // A vector of another size than the index's measures each node's JSON, with no catch-up.
        const other = backend.nearest(doc, { ...search, dimensions: 2, index: { dimensions: 3, table: SIDE } });
        expect(other.catchUp).toBeUndefined();
        expect(other.text).not.toContain(SIDE);
    });

    it("should give the module's refusal of a side table that isn't a name Drivine makes, and ask for the vector's size", () => {
        expect(() =>
            backend.nearest(doc, { ...search, index: { dimensions: 3, table: 'drivine_v2_x; DROP TABLE drivine_node' } })
        ).toThrow(
            new DrivineError("The vector index's side table 'drivine_v2_x; DROP TABLE drivine_node' isn't a name Drivine makes.")
        );
        expect(() => backend.nearest(doc, { ...search, dimensions: undefined })).toThrow(/gives the size of its vector/);
    });

    describe('run on a SQLite file', () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-vector-'));
        const file = path.join(folder, 'v.db');
        const NAME = 'vector-catch-up';
        let pm: PersistenceManager;
        let gom: StatelessGraphObjectManager;
        let table: string;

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

        /** The search on `connection`, its index looked up as the object manager looks it up. */
        const statementOn = async (connection: SqliteConnection): Promise<GraphStatement> => {
            const lookup = backend.vectorIndex('Doc', 'embedding');
            const index = lookup.found(await connection.query(lookup.statement.spec()));
            return backend.nearest(doc, { ...search, k: 10, index });
        };

        const searchOn = async (connection: SqliteConnection): Promise<string[]> => {
            const rows = await connection.query<any>((await statementOn(connection)).spec());
            return rows.map((it: any) => it.value.props.id);
        };

        const queued = async (): Promise<number> =>
            Number((await pm.query<any>(new QuerySpecification(`SELECT COUNT(*) AS n FROM ${table}_q`)))[0].n);

        /** The statements a connection prepared or ran, and a stand-in for the catch-up's first, where given. */
        const recorded = (db: SqliteDatabase, failure?: Error, ends = false) => {
            const statements: string[] = [];
            const prepare = db.prepare.bind(db);
            const exec = db.exec.bind(db);
            const prepared = jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
                statements.push(sql);
                const statement = prepare(sql);
                if (failure && sql.startsWith(`DELETE FROM ${table} WHERE`)) {
                    statement.run = () => {
                        if (ends) {
                            db.exec('ROLLBACK');
                        }
                        throw failure;
                    };
                }
                return statement;
            });
            const ran = jest.spyOn(db, 'exec').mockImplementation((sql: string) => {
                statements.push(sql);
                exec(sql);
            });
            return {
                statements,
                times: (text: string) => statements.filter((it) => it.includes(text)).length,
                last: () => statements.filter((it) => it.includes('drivine:json') && it.includes('score')).pop()!,
                restore: () => {
                    prepared.mockRestore();
                    ran.mockRestore();
                }
            };
        };

        const sqliteError = (message: string, errcode: number): Error =>
            Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode });

        const make = (id: string, embedding: number[]): Doc => Object.assign(new Doc(), { id, embedding });

        beforeAll(async () => {
            DatabaseRegistry.getInstance()
                .builder()
                .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: file })
                .register(NAME);
            pm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get(NAME, 'NON_TRANSACTIONAL');
            gom = new StatelessGraphObjectManager(pm, backend, new ModelRegistry());
            await gom.saveAll([make('a', [1, 0, 0]), make('b', [0, 1, 0]), make('c', [0.9, 0.1, 0])]);
            await gom.indexes.ensure(vectorIndex('Doc', 'embedding', 3));
            const lookup = backend.vectorIndex('Doc', 'embedding');
            table = lookup.found(await pm.query(lookup.statement.spec()))!.table!;
        });

        afterAll(async () => {
            await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
            DatabaseRegistry.tearDown();
            fs.rmSync(folder, { recursive: true, force: true });
        });

        it('should find the side table through the catalog, and catch it up before the search', async () => {
            expect(table).toMatch(/^drivine_v2_Docembedding_[0-9a-f]+$/);
            expect(await queued()).toBeGreaterThan(0);
            const connection = await connect();
            const record = recorded(connection.db);
            try {
                expect(await searchOn(connection)).toEqual(['a', 'c', 'b']);
                expect(record.times(`DELETE FROM ${table}_q`)).toBe(1);
                expect(record.times('BEGIN DEFERRED')).toBe(1);
            } finally {
                record.restore();
                await connection.release();
            }
            expect(await queued()).toBe(0);
        });

        it('should run no catch-up where nothing is queued', async () => {
            const connection = readOnly();
            const record = recorded(connection.db);
            try {
                expect(await searchOn(connection)).toEqual(['a', 'c', 'b']);
                expect(record.times(`DELETE FROM ${table}`)).toBe(0);
            } finally {
                record.restore();
                await connection.release();
            }
        });

        it('should run the search as it is where a connection that may only read finds a node queued', async () => {
            await gom.save(make('d', [0.95, 0.05, 0]));
            const connection = readOnly();
            const record = recorded(connection.db);
            try {
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                expect(record.times('ROLLBACK TO drivine_fts_catch_up')).toBe(1);
                // The search is run as it is, once, after the catch-up: through the side table, and the queued node's JSON.
                expect(record.times(record.last())).toBe(1);
                expect(record.last()).toContain(table);
            } finally {
                record.restore();
                await connection.release();
            }
            expect(await queued()).toBe(1);
        });

        it('should run the search at once where another connection holds the write lock', async () => {
            const holder = await connect();
            const connection = await connect();
            const record = recorded(connection.db);
            await holder.startTransaction();
            try {
                const started = Date.now();
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                expect(Date.now() - started).toBeLessThan(5_000);
                expect(record.times('ROLLBACK TO drivine_fts_catch_up')).toBe(1);
                expect(record.last()).toContain(table);
                expect(connection.db.isTransaction).toBe(false);
            } finally {
                record.restore();
                await holder.rollbackTransaction();
                await holder.release();
                await connection.release();
            }
            expect(await queued()).toBe(1);
        });

        it('should run the search as it is where the catch-up meets a locked table (SQLITE_LOCKED)', async () => {
            const connection = await connect();
            const record = recorded(connection.db, sqliteError('database table is locked', 6));
            try {
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                expect(record.times('ROLLBACK TO drivine_fts_catch_up')).toBe(1);
                expect(connection.db.isTransaction).toBe(false);
            } finally {
                record.restore();
                await connection.release();
            }
            expect(await queued()).toBe(1);
        });

        it('should run the search in a new transaction where SQLite ended its own as the catch-up failed', async () => {
            const connection = await connect();
            const record = recorded(connection.db, sqliteError('database is locked', 5), true);
            try {
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                expect(record.times('BEGIN DEFERRED')).toBe(2);
                expect(record.last()).toContain(table);
                expect(connection.db.isTransaction).toBe(false);
            } finally {
                record.restore();
                await connection.release();
            }
            expect(await queued()).toBe(1);
        });

        it('should fail the search where the catch-up fails other than for writing', async () => {
            const connection = await connect();
            const record = recorded(connection.db, sqliteError('database or disk is full', 13));
            try {
                await expect(searchOn(connection)).rejects.toThrow(/disk is full/);
                expect(connection.db.isTransaction).toBe(false);
            } finally {
                record.restore();
                await connection.release();
            }
            expect(await queued()).toBe(1);
        });

        it("should catch up under a savepoint inside a caller's transaction, or pass over one that can't write", async () => {
            const connection = await connect();
            await connection.startTransaction();
            try {
                connection.db.exec('PRAGMA query_only = 1');
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                connection.db.exec('PRAGMA query_only = 0');
                expect(connection.db.isTransaction).toBe(true);
                expect(await searchOn(connection)).toEqual(['a', 'd', 'c', 'b']);
                expect(connection.inTransaction).toBe(true);
                await connection.commitTransaction();
            } catch (e) {
                await connection.rollbackTransaction();
                throw e;
            } finally {
                await connection.release();
            }
            expect(await queued()).toBe(0);
        });

        it('should refuse a topK or a searchK too large for a JS number to hold exactly, as a full-text search does', async () => {
            await expect(gom.loadNearest(Doc, [1, 0, 0], { topK: 2 ** 53 })).rejects.toThrow(
                'topK must be a whole number from 1 to Number.MAX_SAFE_INTEGER.'
            );
            await expect(gom.loadNearest(Doc, [1, 0, 0], { topK: 1, searchK: 1e21 })).rejects.toThrow(
                'searchK must be a whole number from topK (1) to Number.MAX_SAFE_INTEGER'
            );
            expect(
                (await gom.loadNearest(Doc, [1, 0, 0], { topK: 1, searchK: Number.MAX_SAFE_INTEGER })).map(
                    (it) => it.value.id
                )
            ).toEqual(['a']);
        });

        it('should open a cursor over the search as it is, without the catch-up', async () => {
            await gom.save(make('e', [0, 0, 1]));
            const connection = await connect();
            try {
                const statement = await statementOn(connection);
                const cursor = await connection.openCursor(
                    new CursorSpecification<any>(statement.text).bind(statement.bindings).catchesUp(statement.catchUp!)
                );
                const viaCursor: any[] = [];
                for await (const row of cursor) {
                    viaCursor.push(row);
                }
                expect(await queued()).toBe(1);
                const viaQuery = await connection.query(
                    new QuerySpecification<any>(statement.text).bind(statement.bindings).catchesUp(statement.catchUp!)
                );
                expect(viaQuery.map((it: any) => it.result.value.props.id)).toEqual(['a', 'd', 'c', 'b', 'e']);
                expect(viaCursor).toEqual(viaQuery);
            } finally {
                await connection.release();
            }
            expect(await queued()).toBe(0);
        });
    });
});
