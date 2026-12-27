import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DatabaseRegistry,
    DatabaseType,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    TransactionContextHolder
} from '@liberation-data/drivine';

// The batch took a minute and a half before it was fixed: long enough for it to end, and the ratio to say so.
jest.setTimeout(300_000);

const NODES = 800;
const ROWS = 40;

/** The batch was about 3,200 times its rows one at a time on Drivine 3.5.1, and is about 2 since: far from either. */
const RATIO = 100;

/**
 * On SQLite, a batch that matches two nodes by key for each row it unwinds takes about as long as its rows one at a time
 * (#654). It took minutes and gigabytes for a few dozen rows. Both are timed on the same machine, over the same graph,
 * with no index, and only their ratio is held to a limit, so a slow or busy runner passes alike.
 */
describe('UNWIND rows, then MATCH two nodes by key, on SQLite', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-unwind-'));
    const rows = Array.from({ length: ROWS }, (_, i) => ({ s: `p${i}`, d: `p${NODES - 1 - i}` }));
    let pm: PersistenceManager;

    const cypher = async (text: string, parameters: Record<string, unknown> = {}): Promise<any[]> =>
        pm.query(new QuerySpecification<any>({ text, language: 'CYPHER' }).bind(parameters));

    /** The milliseconds `work` takes. */
    const timed = async (work: () => Promise<unknown>): Promise<number> => {
        const start = performance.now();
        await work();
        return performance.now() - start;
    };

    /** The milliseconds the rows take one at a time: the read, which no row of the batch is cheaper than. */
    const oneAtATime = async (): Promise<number> => {
        const single = async (row: object): Promise<any[]> =>
            cypher('MATCH (a:Person {id: $s}) MATCH (b:Person {id: $d}) RETURN count(*) AS n', { ...row });
        await single(rows[0]);
        return timed(async () => {
            for (const row of rows) {
                expect(await single(row)).toEqual([1]);
            }
        });
    };

    beforeAll(async () => {
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({
                databaseType: DatabaseType.SQLITE,
                host: '',
                databaseName: path.join(folder, 'graph.db'),
                defaultGraphPath: 'unwind_matches'
            })
            .register('unwind');
        const factory = new PersistenceManagerFactory(
            DatabaseRegistry.getInstance(),
            TransactionContextHolder.getInstance()
        );
        pm = factory.get('unwind');
        await cypher('UNWIND range(0, $last) AS i CREATE (:Person {id: "p" + toString(i)})', { last: NODES - 1 });
    });

    afterAll(() => {
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    const MATCHES = 'UNWIND $rows AS row MATCH (a:Person {id: row.s}) MATCH (b:Person {id: row.d})';

    it('should read the rows in about the time they take one at a time', async () => {
        const single = await oneAtATime();
        const batch = await timed(async () => {
            expect(await cypher(`${MATCHES} RETURN count(*) AS n`, { rows })).toEqual([ROWS]);
        });
        expect(batch / single).toBeLessThan(RATIO);
    });

    it('should write a relationship for each row in about the time they take to match one at a time', async () => {
        const single = await oneAtATime();
        const batch = await timed(async () => cypher(`${MATCHES} CREATE (a)-[:FOLLOWS]->(b)`, { rows }));
        expect(batch / single).toBeLessThan(RATIO);
        expect(
            await cypher('MATCH (a:Person)-[:FOLLOWS]->(b:Person) RETURN {s: a.id, d: b.id} AS pair ORDER BY a.id')
        ).toEqual([...rows].sort((x, y) => (x.s < y.s ? -1 : 1)));
    });
});
