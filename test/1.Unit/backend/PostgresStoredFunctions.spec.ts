import { PostgresStoredFunctions } from '@/backend/postgres/PostgresStoredFunctions';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';

/** A session of `user` whose probes give `outcomes` in turn: whether the function was found, or an error. */
function session(
    user: string,
    ...outcomes: (boolean | Error)[]
): { query: jest.Mock; host: string; database: string; user: string } {
    const query = jest.fn();
    for (const outcome of outcomes) {
        if (outcome instanceof Error) {
            query.mockRejectedValueOnce(outcome);
        } else {
            query.mockResolvedValueOnce({ rows: [{ found: outcome }] });
        }
    }
    return { query, host: 'pg', database: 'db', user };
}

describe("Whether a Postgres graph's store keeps its function of failure", () => {
    const clock = PostgresStoredFunctions.clock;
    let now = 0;
    let graphs = 0;
    /** A graph of its own for each test: what a session found is remembered for the process. */
    const graph = (): string => `unit_${++graphs}_${Date.now()}`;

    beforeEach(() => {
        now = 1_000;
        PostgresStoredFunctions.clock = () => now;
    });

    afterEach(() => {
        PostgresStoredFunctions.clock = clock;
    });

    it('asks whether the session may execute the function, by the catalog, so a transaction is left as it was', () => {
        expect(PostgresStoredFunctions.probe('g')).toBe(
            `SELECT coalesce(has_function_privilege(to_regprocedure('g_fail(text)'), 'EXECUTE'), false) AS "found"`
        );
    });

    it('asks once, and remembers a yes for the server, the database, the user and the graph', async () => {
        const g = graph();
        const found = session('me', true);
        expect(await PostgresStoredFunctions.fail(found, g)).toBe(true);
        expect(await PostgresStoredFunctions.fail(found, g)).toBe(true);
        expect(found.query).toHaveBeenCalledTimes(1);
        expect(found.query).toHaveBeenCalledWith(PostgresStoredFunctions.probe(g));
        // Another user, or another graph, is asked of its own.
        const other = session('other', false);
        expect(await PostgresStoredFunctions.fail(other, g)).toBe(false);
        expect(other.query).toHaveBeenCalledTimes(1);
    });

    it('remembers a no for a while, and asks again after it, or once the graph is ensured', async () => {
        const g = graph();
        const s = session('me', false, false, true);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(false);
        now += PostgresStoredFunctions.ABSENT_FOR_MS - 1;
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(false);
        expect(s.query).toHaveBeenCalledTimes(1);
        now += 1;
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(false);
        expect(s.query).toHaveBeenCalledTimes(2);
        PostgresStoredFunctions.ensured(g);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(true);
        expect(s.query).toHaveBeenCalledTimes(3);
    });

    it("doesn't remember a probe that fails, as in a transaction an earlier statement aborted", async () => {
        const g = graph();
        const s = session('me', new Error('current transaction is aborted'), true);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(false);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(true);
        expect(s.query).toHaveBeenCalledTimes(2);
    });

    it('asks again of a function found, once a statement finds it dropped or revoked', async () => {
        const g = graph();
        const s = session('me', true, false);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(true);
        PostgresStoredFunctions.dropped(g);
        expect(await PostgresStoredFunctions.fail(s, g)).toBe(false);
        expect(s.query).toHaveBeenCalledTimes(2);
    });

    it("tells Postgres's errors for the graph's function gone or revoked from any other", () => {
        const gone = (code: string, message: string): boolean =>
            PostgresStoredFunctions.gone(Object.assign(new Error(message), { code }), 'myGraph');
        expect(gone('42883', 'function mygraph_fail(text) does not exist')).toBe(true);
        expect(gone('42501', 'permission denied for function mygraph_fail')).toBe(true);
        // Another function, another graph's, or another error, is not.
        expect(gone('42883', 'function mygraph_list_text(jsonb) does not exist')).toBe(false);
        expect(gone('42501', 'permission denied for function mygraph_fail_other')).toBe(false);
        expect(gone('42501', 'permission denied for table mygraph_node')).toBe(false);
        expect(gone('22P02', 'invalid input syntax for type integer: "mygraph_fail("')).toBe(false);
    });
});

describe('A statement compiled to call the function of failure', () => {
    const KEYS_OF_LIST = 'MATCH (n:T) RETURN keys(collect(n.vn)[0])';

    it.each(['postgres', 'oracle'] as const)(
        'calls it on %s only where asked to, and says so where it has a refusal as a row reaches it',
        (store) => {
            const asked = new SharedCypherCompiler(store, { name: 'g', failStored: true });
            expect(asked.compile(KEYS_OF_LIST).sql).toContain('g_fail(');
            expect(asked.callsStoredFail).toBe(true);
            // A write's guard over values only the row tells, which Postgres runs before the statement, calls it too.
            asked.compile('MATCH (n:DivP) WHERE n.i = 3 MERGE (n)-[r:DB {w: n.flag + 1}]->(n) RETURN r.w');
            expect(asked.callsStoredFail).toBe(true);
            // A statement with no such refusal calls none, asked to or not.
            asked.compile('MATCH (n:T) RETURN n.vn');
            expect(asked.callsStoredFail).toBe(false);
            const left = new SharedCypherCompiler(store, { name: 'g' });
            expect(left.compile(KEYS_OF_LIST).sql).not.toContain('g_fail(');
            expect(left.callsStoredFail).toBe(false);
        }
    );
});
