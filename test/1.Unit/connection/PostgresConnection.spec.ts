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
