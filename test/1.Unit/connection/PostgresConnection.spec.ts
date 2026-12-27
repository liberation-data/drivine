import { PoolClient } from 'pg';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { DrivineLogger } from '@/logger';
import { STORE_LAYOUT_URL } from '@/connection/StoreLayout';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { QuerySpecification } from '@/query/QuerySpecification';
import { div, ModelRegistry, PostgresBackend, PostgresGraph, TargetModel } from '@liberation-data/drivine';
import { Movie } from '../golden/GoldenModels';

type Released = { connection: PostgresConnection; release: jest.Mock };

/** A connection over a client of no pool, whose `release` is recorded. */
const connection = (): Released => {
    const release = jest.fn();
    const client = { query: async () => Promise.resolve({ rows: [] }), release } as unknown as PoolClient;
    return { connection: new PostgresConnection(client, new PostgresResultMapper()), release };
};

/**
 * A session an index build ran on is closed for good when released, rather than pooled, whether the build passed or
 * failed: node-postgres closes a client released with `true` or an error (#641, liberation-data/drivine4j#626).
 */
describe('PostgresConnection release', () => {
    it('should close the session, released with true, once an index build ran on it', async () => {
        const { connection: built, release }: Released = connection();
        built.buildingIndex();
        await built.release();
        expect(release.mock.calls).toEqual([[true]]);
    });

    it('should pass the error it was released with, whether an index build ran on it or not', async () => {
        const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const failure = new Error('could not resize shared memory segment');
        for (const building of [true, false]) {
            const { connection: failed, release }: Released = connection();
            if (building) {
                failed.buildingIndex();
            }
            await failed.release(failure);
            expect(release.mock.calls).toEqual([[failure]]);
        }
        warn.mockRestore();
    });

    it('should give the session back to the pool, released with nothing, where no index build ran on it', async () => {
        const { connection: plain, release }: Released = connection();
        await plain.release();
        expect(release.mock.calls).toEqual([[undefined]]);
    });
});

/**
 * A store made before the store layout drivine:18 has no `<graph>_to_float`, which a Cypher statement's toFloat() of a
 * text calls on Postgres (drivine-cypher-spec#633), as does the query DSL's div(): the statement fails saying what to
 * do, and plain SQL's failure is its own.
 */
describe('PostgresConnection on a store an earlier version made', () => {
    /** A connection to the graph `g` whose every statement fails as Postgres does where `<g>_to_float` is missing. */
    const missing = (): PostgresConnection => {
        const failure = Object.assign(new Error('function g_to_float(text) does not exist'), { code: '42883' });
        const client = {
            query: async () => Promise.reject(failure),
            release: jest.fn()
        } as unknown as PoolClient;
        return new PostgresConnection(client, new PostgresResultMapper(), 'g');
    };

    it("should say a Cypher statement's toFloat() of a text needs the graph ensured", async () => {
        const text = 'MATCH (n:T) RETURN toFloat(n.s)';
        expect(new SharedCypherCompiler('postgres', { name: 'g' }).compile(text).sql).toContain('g_to_float(');
        await expect(missing().query(new QuerySpecification({ text, language: 'CYPHER' }))).rejects.toThrow(
            `The graph 'g' needs ensuring by a user with DDL rights: its function g_to_float, which toFloat() of a ` +
                `text calls, is missing (it came with the store layout drivine:18) - see ${STORE_LAYOUT_URL}`
        );
    });

    it("should say so of the object manager's own statement, a query DSL order by div() calling the text's float", async () => {
        const backend = new PostgresBackend(new PostgresGraph('g'));
        const target: TargetModel = { kind: 'NODE_FRAGMENT', model: new ModelRegistry().fragment(Movie) };
        const rendered = backend.renderQuery((q: any) => ({ orderBy: [div(q.released, 2).desc()] }), target);
        const statement = backend.loadAllFragments(target.model, rendered.where, { orderBy: rendered.orderBy });
        expect(statement.text).toContain('g_to_float(');
        await expect(missing().query(statement.spec())).rejects.toThrow(
            `its function g_to_float, which toFloat() of a text calls, is missing (it came with the store layout drivine:18)`
        );
    });

    it("should leave a plain SQL statement's failure as it is", async () => {
        await expect(missing().query(new QuerySpecification("SELECT g_to_float('1')"))).rejects.toThrow(
            'function g_to_float(text) does not exist'
        );
    });
});

/**
 * A refusal as a row reaches it calls the graph's `<graph>_fail` where the store keeps it and the session may execute it
 * (drivine-cypher-spec#400): asked only of a statement that has one, and compiled again to cast the message to a number
 * where the store has none. A statement that finds it dropped or revoked has the next one ask again.
 */
describe('PostgresConnection and the function of failure', () => {
    const KEYS_OF_LIST = 'MATCH (n:T) RETURN keys(collect(n.vn)[0])';
    let graphs = 0;
    /** A graph of its own for each test: what a session found is remembered for the process. */
    const graph = (): string => `pgfail_${++graphs}_${Date.now()}`;

    /**
     * A connection to `g` whose probes find the function as `found` says in turn, whose first statement that calls it
     * fails with `failure` where one is given, and whose every statement run is recorded.
     */
    type Recorded = { connection: PostgresConnection; run: string[] };
    const connection = (g: string, found: boolean[], failure?: Error, listTextStored = false): Recorded => {
        const run: string[] = [];
        const client = {
            query: async (sql: string | { text: string }) => {
                const text = typeof sql === 'string' ? sql : sql.text;
                run.push(text);
                if (text.includes('has_function_privilege')) {
                    return Promise.resolve({ rows: [{ found: found.shift() }] });
                }
                if (failure && text.includes(`${g}_fail(`)) {
                    const it = failure;
                    failure = undefined;
                    return Promise.reject(it);
                }
                return Promise.resolve({ rows: [] });
            },
            getTypeParser: () => (it: string) => it,
            release: jest.fn()
        } as unknown as PoolClient;
        return { connection: new PostgresConnection(client, new PostgresResultMapper(), g, listTextStored), run };
    };
    const cypher = (text: string): QuerySpecification<unknown> => new QuerySpecification({ text, language: 'CYPHER' });
    const probes = (run: string[]): number => run.filter((it) => it.includes('has_function_privilege')).length;

    it('should call it where the store keeps it, asking once', async () => {
        const g = graph();
        const { connection: it, run }: Recorded = connection(g, [true]);
        await it.query(cypher(KEYS_OF_LIST));
        await it.query(cypher(KEYS_OF_LIST));
        expect(probes(run)).toEqual(1);
        expect(run[run.length - 1]).toContain(`${g}_fail(`);
    });

    it('should compile again to cast the message where the store has none', async () => {
        const g = graph();
        const { connection: it, run }: Recorded = connection(g, [false]);
        await it.query(cypher(KEYS_OF_LIST));
        expect(probes(run)).toEqual(1);
        expect(run[run.length - 1]).not.toContain(`${g}_fail(`);
    });

    it.each([
        [true, true],
        [false, false]
    ])('should hand listTextStored=%s to both compiles, the one that casts the message too', async (set, called) => {
        const g = graph();
        const both = 'MATCH (n:T) RETURN keys(collect(n.vn)[0]), toString(n.l)';
        const { connection: it, run }: Recorded = connection(g, [false], undefined, set);
        await it.query(cypher(both));
        const statement = run[run.length - 1];
        expect(statement).not.toContain(`${g}_fail(`);
        expect(statement.includes(`${g}_list_text(`)).toBe(called);
    });

    it('should ask nothing of a statement that has no such refusal', async () => {
        const { connection: it, run }: Recorded = connection(graph(), []);
        await it.query(cypher('MATCH (n:T) RETURN n.vn'));
        expect(probes(run)).toEqual(0);
    });

    it.each([
        ['dropped', '42883', 'function %s_fail(text) does not exist'],
        ['revoked', '42501', 'permission denied for function %s_fail']
    ])('should ask again once a statement finds it %s', async (_, code, message) => {
        const g = graph();
        const failure = Object.assign(new Error(message.replace('%s', g.toLowerCase())), { code });
        const { connection: it, run }: Recorded = connection(g, [true, false], failure);
        await expect(it.query(cypher(KEYS_OF_LIST))).rejects.toBe(failure);
        await it.query(cypher(KEYS_OF_LIST));
        expect(probes(run)).toEqual(2);
        expect(run[run.length - 1]).not.toContain(`${g}_fail(`);
    });
});
