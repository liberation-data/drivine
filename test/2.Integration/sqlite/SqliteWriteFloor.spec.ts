import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseType, QuerySpecification, SqliteConnection, SqliteConnectionProvider } from '@liberation-data/drivine';
import { openSqlite } from '@/connection/sqlite/SqliteDriver';
import { SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { RAISES_FLOOR, WritePlan } from '@/backend/sql/WritePlan';
import { BoundWrite, PostgresWriteStatement } from '@/backend/postgres/PostgresWriteStatement';
import { HeldAsLoaded } from '@/cypher/ValueLayout';

jest.setTimeout(30_000);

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
        return { file, provider: new SqliteConnectionProvider('floor', DatabaseType.SQLITE, file, { graph: 'floor' }) };
    };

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
        outside(file, (db) => {
            db.exec('DROP TRIGGER floor_floor_nu');
            db.exec('DROP TRIGGER floor_floor_eu');
            db.exec('DROP TABLE floor_floor');
        });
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
        const tag = { $t: 'datetime', v: '2020-06-01T12:00:00+02:00', s: 'k Europe/Stockholm', z: 'Europe/Stockholm' };
        const plan = new WritePlan();
        plan.node(plan.shape(['Z'], 'id'), 'id', 'z1', 'z1', ['Z'], {
            set: { id: 'z1', d: new HeldAsLoaded('2020-06-01T12:00:00+02:00', tag) }
        });
        const write: BoundWrite = PostgresWriteStatement.bound(new SqliteGraph('floor').writeCall('COUNT'), plan, 'sqlite');
        expect(write.text.startsWith(RAISES_FLOOR)).toBe(true);
        await on(provider, async (it) => it.query(new QuerySpecification<any>(write.text).bind(write.bindings)));
        expect(floor(file)).toEqual(FLOOR);
        const props = outside(file, (db) => db.prepare(`SELECT props FROM floor_node WHERE props LIKE '%z1%'`).get());
        expect(JSON.parse(String((props as any).props)).d).toEqual(tag);
        await provider.end();
    });
});
