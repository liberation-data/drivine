import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CaseInsensitive,
    CursorSpecification,
    DatabaseRegistry,
    DatabaseType,
    FullTextIndex,
    GraphObjectManagerFactory,
    NodeFragment,
    NodeId,
    PersistenceManagerFactory,
    QuerySpecification,
    rangeIndex,
    SqliteConnection,
    SqliteConnectionProvider,
    TransactionContextHolder,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import { openSqlite } from '@/connection/sqlite/SqliteDriver';
import { SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { RAISES_FLOOR, WritePlan } from '@/backend/sql/WritePlan';
import { BoundWrite, PostgresWriteStatement } from '@/backend/postgres/PostgresWriteStatement';
import { HeldAsLoaded } from '@/cypher/ValueLayout';

jest.setTimeout(30_000);

/** A node whose saves write a lowercased copy, a full-text index's words and a vector index's embedding. */
@NodeFragment({ labels: ['Floored'] })
class Floored {
    @NodeId() id: string;
    @CaseInsensitive() email?: string;
    @FullTextIndex() body?: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

/** A moment in a time zone by name, as Neo4j writes it: compiled Cypher on SQLite holds its zone (compiler 0.72.0). */
const ZONED = "CREATE (n:Z {d: datetime('2020-06-01T12:00[Europe/Stockholm]')})";

/**
 * A store that may hold a moment in a time zone by name has a write floor, so an earlier Drivine, which would write one
 * back at its offset with its zone lost, is refused its updates and keeps its reads (liberation-data/drivine-cypher-spec#255).
 * Before a statement or a save that may write one runs, the store's `raiseFloor` statements run, once for each store in
 * each process, counted raised only once the transaction they ran in commits.
 */
describe('the write floor of a SQLite store', () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-floor-')));
    let made = 0;

    interface Store {
        file: string;
        provider: SqliteConnectionProvider;
    }

    /** A store of its own, in a file of its own, over the graph `floor`. */
    const store = (): Store => {
        const file = path.join(folder, `floor-${made++}.db`);
        return { file, provider: providerOf(file) };
    };

    /** A provider of `file`, over `graph`. */
    const providerOf = (file: string, graph = 'floor'): SqliteConnectionProvider =>
        new SqliteConnectionProvider('floor', DatabaseType.SQLITE, file, { graph });

    /** The floor's table and triggers dropped, outside Drivine. */
    const dropFloor = (file: string): void =>
        outside(file, (db) => {
            db.exec('DROP TRIGGER floor_floor_nu');
            db.exec('DROP TRIGGER floor_floor_eu');
            db.exec('DROP TABLE floor_floor');
        });

    /** A save's statement whose plan writes back a moment in a zone by name, `tag`, as the store held it, on node `id`. */
    const zonedSave = (id: string, tag: Record<string, any>): BoundWrite => {
        const plan = new WritePlan();
        plan.node(plan.shape(['Z'], 'id'), 'id', id, id, ['Z'], {
            set: { id, d: new HeldAsLoaded('2020-06-01T12:00:00+02:00', tag) }
        });
        return PostgresWriteStatement.bound(new SqliteGraph('floor').writeCall('COUNT'), plan, 'sqlite');
    };

    const TAG = { $t: 'datetime', v: '2020-06-01T12:00:00+02:00', s: 'k Europe/Stockholm', z: 'Europe/Stockholm' };

    /** `work` on a connection of `provider`'s, given back after. */
    const on = async <R>(provider: SqliteConnectionProvider, work: (it: SqliteConnection) => Promise<R>): Promise<R> => {
        const connection = (await provider.connect()) as SqliteConnection;
        try {
            return await work(connection);
        } finally {
            await connection.release();
        }
    };

    const cypher = (text: string): QuerySpecification<any> => new QuerySpecification<any>({ text, language: 'CYPHER' });

    /** `read` of the file, on a connection of its own, outside Drivine: an earlier client, with no host functions. */
    const outside = <R>(file: string, read: (db: ReturnType<typeof openSqlite>) => R): R => {
        const db = openSqlite(file);
        try {
            return read(db);
        } finally {
            db.close();
        }
    };

    /** The floor's table and triggers in the file, by name. */
    const floor = (file: string): string[] =>
        outside(file, (db) =>
            db
                .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'floor_floor%' ORDER BY name`)
                .all()
                .map((it: any) => String(it.name))
        );

    const FLOOR = ['floor_floor', 'floor_floor_eu', 'floor_floor_nu'];

    afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

    it('is raised before compiled Cypher that writes a moment in a zone by name, which an earlier client then may not update', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => {
            await it.query(cypher("CREATE (n:Z {d: datetime('2020-06-01T12:00+02:00')})"));
            expect(floor(file)).toEqual([]);
            await it.query(cypher(ZONED));
            expect(floor(file)).toEqual(FLOOR);
            expect(await it.query(cypher('MATCH (n:Z) WHERE n.d IS NOT NULL SET n.seen = true RETURN count(n)'))).toEqual([2]);
        });
        const props = outside(file, (db) => db.prepare(`SELECT props FROM floor_node WHERE props LIKE '%"z"%'`).all());
        expect(JSON.parse(String((props[0] as any).props)).d.z).toEqual('Europe/Stockholm');
        expect(outside(file, (db) => db.prepare('SELECT writes FROM floor_floor').all())).toEqual([{ writes: 1 }]);
        // An earlier client, which registers no drivine_writes_1, keeps its reads and inserts, and is refused its updates.
        expect(outside(file, (db) => db.prepare('SELECT count(*) AS n FROM floor_node').get())).toEqual({ n: 2 });
        expect(() => outside(file, (db) => db.prepare(`UPDATE floor_node SET props = props`).run())).toThrow(
            /no such function: drivine_writes_1/
        );
        await provider.end();
    });

    it('is raised once for each store in each process', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => it.query(cypher(ZONED)));
        expect(floor(file)).toEqual(FLOOR);
        dropFloor(file);
        await on(provider, async (it) => it.query(cypher(ZONED)));
        expect(floor(file)).toEqual([]);
        await provider.end();
    });

    it('is counted raised only once its transaction commits: one rolled back leaves none, and it is raised again', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => {
            await it.startTransaction();
            await it.query(cypher(ZONED));
            await it.query(cypher(ZONED));
            await it.rollbackTransaction();
        });
        expect(floor(file)).toEqual([]);
        await on(provider, async (it) => {
            await it.startTransaction();
            await it.query(cypher(ZONED));
            await it.commitTransaction();
        });
        expect(floor(file)).toEqual(FLOOR);
        await provider.end();
    });

    it('is raised before a save whose plan writes back a moment in a zone by name as the store held it', async () => {
        const { file, provider }: Store = store();
        const tag = TAG;
        const write: BoundWrite = zonedSave('z1', tag);
        expect(write.text.startsWith(RAISES_FLOOR)).toBe(true);
        await on(provider, async (it) => it.query(new QuerySpecification<any>(write.text).bind(write.bindings)));
        expect(floor(file)).toEqual(FLOOR);
        const props = outside(file, (db) => db.prepare(`SELECT props FROM floor_node WHERE props LIKE '%z1%'`).get());
        expect(JSON.parse(String((props as any).props)).d).toEqual(tag);
        await provider.end();
    });

    it('is raised once for each store, whichever provider opens the file', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => it.query(cypher(ZONED)));
        dropFloor(file);
        const other = providerOf(file);
        await on(other, async (it) => it.query(cypher(ZONED)));
        expect(floor(file)).toEqual([]);
        await other.end();
        await provider.end();
    });

    it('is not counted raised where SQLite rolls back the transaction it was raised in, and is raised again', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => it.query(cypher('CREATE (:Ready)')));
        outside(file, (db) =>
            db.exec(
                `CREATE TRIGGER floor_abort BEFORE INSERT ON floor_node WHEN instr(NEW.labels, '"Abort"') > 0 ` +
                    `BEGIN SELECT RAISE(ROLLBACK, 'aborted'); END`
            )
        );
        await on(provider, async (it) => {
            await it.startTransaction();
            await expect(
                it.query(cypher("CREATE (n:Abort {d: datetime('2020-06-01T12:00[Europe/Stockholm]')})"))
            ).rejects.toThrow(/aborted/);
            expect(it.inTransaction).toBe(false);
            await it.rollbackTransaction();
        });
        expect(floor(file)).toEqual([]);
        await on(provider, async (it) => {
            await it.startTransaction();
            await it.query(cypher(ZONED));
            await it.commitTransaction();
        });
        expect(floor(file)).toEqual(FLOOR);
        await provider.end();
    });

    it('is raised before a cursor whose statement writes a moment in a zone by name', async () => {
        const { file, provider }: Store = store();
        const write: BoundWrite = zonedSave('c1', TAG);
        await on(provider, async (it) => {
            const cursor = await it.openCursor<any>(new CursorSpecification<any>(write.text).bind(write.bindings));
            const rows: any[] = [];
            for await (const row of cursor) {
                rows.push(row);
            }
            expect(rows.length).toBeGreaterThan(0);
        });
        expect(floor(file)).toEqual(FLOOR);
        const props = outside(file, (db) => db.prepare(`SELECT props FROM floor_node WHERE props LIKE '%c1%'`).get());
        expect(JSON.parse(String((props as any).props)).d).toEqual(TAG);
        await provider.end();
    });

    it('is raised for each graph of a file, a floor of its own', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => it.query(cypher(ZONED)));
        const other = providerOf(file, 'second');
        await on(other, async (it) => it.query(cypher(ZONED)));
        expect(
            outside(file, (db) =>
                db
                    .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'second_floor%' ORDER BY name`)
                    .all()
                    .map((it: any) => String(it.name))
            )
        ).toEqual(['second_floor', 'second_floor_eu', 'second_floor_nu']);
        expect(() => outside(file, (db) => db.prepare(`UPDATE second_node SET props = props`).run())).toThrow(
            /no such function: drivine_writes_1/
        );
        await other.end();
        await provider.end();
    });

    it('leaves no floor and no transaction where raising it fails partway, and is raised by the next statement', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => {
            const exec = it.db.exec.bind(it.db);
            const failing = jest.spyOn(it.db, 'exec').mockImplementation((sql: string) => {
                if (sql.includes('floor_floor_eu')) {
                    throw new Error('disk I/O error');
                }
                exec(sql);
            });
            try {
                await expect(it.query(cypher(ZONED))).rejects.toThrow(/disk I\/O error/);
            } finally {
                failing.mockRestore();
            }
            expect(it.inTransaction).toBe(false);
            expect(floor(file)).toEqual([]);
            expect(await it.query(cypher('MATCH (n:Z) RETURN count(n)'))).toEqual([0]);
            await it.query(cypher(ZONED));
        });
        expect(floor(file)).toEqual(FLOOR);
        await provider.end();
    });

    it('is raised in each database in memory, which no file names and no other connection opens', async () => {
        for (let each = 0; each < 2; each++) {
            const provider = providerOf(':memory:');
            await on(provider, async (it) => {
                await it.query(cypher(ZONED));
                expect(await it.query(new QuerySpecification('SELECT writes FROM floor_floor'))).toEqual([{ writes: 1 }]);
            });
            await provider.end();
        }
    });

    it('is raised again in a transaction whose savepoint rolled back the floor it raised', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => {
            await it.startTransaction();
            await it.query(new QuerySpecification('SAVEPOINT s'));
            await it.query(cypher(ZONED));
            await it.query(new QuerySpecification('ROLLBACK TO s'));
            await it.query(new QuerySpecification('RELEASE s'));
            expect(it.inTransaction).toBe(true);
            await it.query(cypher(ZONED));
            await it.commitTransaction();
        });
        expect(floor(file)).toEqual(FLOOR);
        await provider.end();
    });

    it('is in the file after a transaction whose savepoint rolled it back and that ran no zoned statement after', async () => {
        const { file, provider }: Store = store();
        await on(provider, async (it) => {
            await it.startTransaction();
            await it.query(new QuerySpecification('SAVEPOINT s'));
            await it.query(cypher(ZONED));
            await it.query(new QuerySpecification('ROLLBACK TO s'));
            await it.query(new QuerySpecification('RELEASE s'));
            await it.commitTransaction();
        });
        // Counted raised by the commit, so the floor must be in the file: no later statement raises it again.
        expect(floor(file)).toEqual(FLOOR);
        await provider.end();
    });
});

/**
 * Drivine's own updates of a graph go on once its floor is raised, as each connection registers `drivine_writes_1`: a
 * save of a node that is there, a patch, the fill of lowercased copies, and the full-text and vector indexes' catch-ups.
 */
describe("Drivine's own updates of a SQLite store whose write floor is raised", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-floor-updates-'));

    beforeAll(() => {
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({
                databaseType: DatabaseType.SQLITE,
                host: '',
                databaseName: path.join(folder, 'updates.db'),
                defaultGraphPath: 'floored'
            })
            .register('floored');
    });

    afterAll(() => {
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('saves, patches, fills lowercased copies and catches its search indexes up', async () => {
        const factory = new GraphObjectManagerFactory(
            new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance())
        );
        const gom = factory.get('floored');
        const pm = factory.persistenceManagerFactory.get('floored');
        const cypher = async (text: string): Promise<any[]> =>
            pm.query<any>(new QuerySpecification<any>({ text, language: 'CYPHER' }));
        await gom.indexes.ensure(vectorIndex('Floored', 'embedding', 3));
        await gom.save(
            Object.assign(new Floored(), { id: 'a', email: 'A@X', body: 'hello world', embedding: [1, 0, 0] })
        );
        await cypher(ZONED);
        expect(await pm.query(new QuerySpecification('SELECT writes FROM floored_floor'))).toEqual([{ writes: 1 }]);

        const loaded = (await gom.load(Floored, 'a'))!;
        await gom.save(Object.assign(loaded, { body: 'goodbye world', embedding: [0, 1, 0] }));
        await gom.patch(Floored, 'a', { set: { body: 'patched text' } });
        await cypher("MATCH (n:Floored {id: 'a'}) SET n.email = 'C@Z'");
        await gom.indexes.recreate(rangeIndex('Floored', 'email', { ignoreCase: true }));

        const props = await pm.query<any>(
            new QuerySpecification(`SELECT props FROM floored_node WHERE labels LIKE '%Floored%'`)
        );
        expect(JSON.parse(String(props[0].props))).toMatchObject({
            body: 'patched text',
            embedding: [0, 1, 0],
            '__drivine.lower.email': 'c@z'
        });
        expect((await gom.loadMatching(Floored, 'patched', { topK: 5 })).map((it) => it.value.id)).toEqual(['a']);
        expect((await gom.loadNearest(Floored, [0, 1, 0], { topK: 5 })).map((it) => it.value.id)).toEqual(['a']);
        expect(
            await cypher("MATCH (z:Z) SET z.d = datetime('2021-06-01T12:00[Europe/Paris]') RETURN z.d.timezone")
        ).toEqual(['Europe/Paris']);
    });
});
