import {
    ModelRegistry,
    NodeFragment,
    NodeId,
    OracleBackend,
    OracleGraph,
    TargetModel,
    times
} from '@liberation-data/drivine';
import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { OracleConnection } from '@/connection/oracle/OracleConnection';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { OracleResultMapper } from '@/connection/oracle/OracleResultMapper';
import { QuerySpecification } from '@/query/QuerySpecification';
import { storeStatements } from '@/backend/StoreStatements';

/**
 * A session whose check of the graph's nulls_equal gives `check`, of its era functions `era`, of its temporal
 * arithmetic `arithmetic`, of its list's text `listText`, of its text's float `textFloat`, of its function of failure
 * `fail` and of its functions of casing `casing` (drivine-cypher-spec#919), and whose every other statement gives no rows.
 */
function session(
    check: 'found' | number,
    era: 'found' | number = 'found',
    arithmetic: 'found' | number = 'found',
    listText: 'found' | number = 'found',
    textFloat: 'found' | number = 'found',
    fail: 'found' | number = 'found',
    casing: 'found' | number = 'found',
    keyText: 'found' | number = 'found'
): { execute: jest.Mock } {
    const outcome = async (it: 'found' | number): Promise<unknown> =>
        it === 'found'
            ? Promise.resolve({ rows: [[1]] })
            : Promise.reject(Object.assign(new Error(`ORA-${it}`), { errorNum: it }));
    // What each function's call gives, by the text that calls it. A flag's probe calls every function the flag gates,
    // and each one's statement calls it alone: nulls_equal's flag gates the text's float (drivine-cypher-spec#624), the
    // era's the era functions, and temporal arithmetic's the list's text (drivine-cypher-spec#346) and the key's text it
    // calls (#966).
    const calls: Array<[string, 'found' | number]> = [
        ["_nulls_equal(JSON('[1]'), JSON('[1]'))", check],
        ["_text_float('1')", textFloat],
        ["_era('0000-01-01')", era],
        ["_temporal_arith('+', JSON(", arithmetic],
        ["_list_text(JSON('[1]'))", listText],
        ["_key_text('a')", keyText],
        ['_fail(NULL)', fail],
        ["_lower(TO_CLOB('A'))", casing],
        ["_lower_short('A')", casing],
        ["_upper(TO_CLOB('a'))", casing],
        ["_upper_short('a')", casing]
    ];
    return {
        execute: jest.fn(async (sql: string) => {
            const called = sql.startsWith('SELECT ') ? calls.filter(([text]) => sql.includes(text)) : [];
            if (called.length === 0) {
                return Promise.resolve({ rows: [] });
            }
            return outcome(called.map(([, it]) => it).find((it) => it !== 'found') ?? 'found');
        })
    };
}

const cypher = (text: string): QuerySpecification<unknown> => new QuerySpecification({ text, language: 'CYPHER' });

/** A Cypher statement comparing two lists that may hold a null (#367). */
const COMPARED = 'WITH [null] AS a, [1] AS b RETURN a = b';

/**
 * A Cypher statement that adds to a stored date, whose year may be BC, through the era functions
 * (liberation-data/drivine#609). A literal date's arithmetic is worked out as the statement compiles, and calls none.
 */
const BC = "MATCH (n:T) RETURN toString(n.day + duration('P1D'))";

/** A Cypher statement that does both, a write, whose block calls the store's functions alone. */
const BOTH =
    "MATCH (n:T) WITH n, [null] AS a, [1] AS b CREATE (m:T {day: n.day + duration('P1D')}) RETURN [a = b, toString(m.day)]";

/**
 * Which function a Cypher statement compares values that may hold a null by on Oracle: the store's, where the session
 * may call it, and none of the store's where it may not (#367).
 */
describe('OracleConnection', () => {
    let graphs = 0;
    /** A graph of its own for each test: what a session found is remembered for the process. */
    const graph = (): string => `conn_${++graphs}_${Date.now()}`;

    // What the catalog lists of the graph's labelled indexes is read apart (see OracleIndexedProperties): none here.
    beforeEach(() => jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue([]));
    afterEach(() => jest.restoreAllMocks());

    it("should compile a Cypher statement with the graph's labelled indexes, as the catalog lists them (#753)", async () => {
        const g = graph();
        const indexed: Array<[string, string]> = [['Person', 'email']];
        const of = jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue(indexed);
        const it = session('found');
        const keyed = "MATCH (n:Person {email: 'a@b'}) RETURN n.email";
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(keyed));
        expect(of).toHaveBeenCalledWith(it, 'db|me', g);
        const sql = new SharedCypherCompiler('oracle', { name: g, indexedProperties: indexed }).compile(keyed).sql;
        expect(sql).not.toEqual(new SharedCypherCompiler('oracle', { name: g }).compile(keyed).sql);
        expect(it.execute.mock.calls.map(([run]) => run as string)).toContain(sql);
    });

    it('should keep the labelled indexes when it compiles again to call none of the store (#753)', async () => {
        const g = graph();
        const indexed: Array<[string, string]> = [['Person', 'email']];
        jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue(indexed);
        const it = session(904);
        const keyed = "MATCH (n:Person {email: 'a@b'}) WITH n, [null] AS a, [1] AS b RETURN a = b";
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(keyed));
        const options = { name: g, nullsEqualStored: false, eraStored: true };
        const sql = new SharedCypherCompiler('oracle', { ...options, indexedProperties: indexed }).compile(keyed).sql;
        expect(sql).not.toEqual(new SharedCypherCompiler('oracle', options).compile(keyed).sql);
        expect(sql).toContain('cy_nulls_equal(');
        expect(it.execute.mock.calls.map(([run]) => run as string)).toContain(sql);
    });

    it("should call the store's function where the session may call it", async () => {
        const g = graph();
        const it = session('found');
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(COMPARED));
        const run = it.execute.mock.calls.map(([sql]) => sql as string);
        expect(run).toHaveLength(2);
        expect(run[1]).toContain(`${g}_nulls_equal(`);
        expect(run[1]).not.toContain('cy_nulls_equal');
    });

    it('should compile again to call none of the store where the session may not call it', async () => {
        const g = graph();
        const it = session(904);
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(COMPARED));
        const run = it.execute.mock.calls.map(([sql]) => sql as string);
        // The flag's probe, then each function it gates alone, to name the one the session may not call.
        expect(run).toHaveLength(4);
        expect(run[3]).not.toContain(`${g}_nulls_equal`);
        expect(run[3]).toContain('cy_nulls_equal(');
    });

    it("should compile again to call neither nulls_equal nor the text's float where the session may call only nulls_equal", async () => {
        // A store ensured before drivine-cypher-spec#624 has nulls_equal and not the text's float, which the same flag
        // gates: a statement that writes and calls both is compiled to call neither.
        const g = graph();
        const it = session('found', 'found', 'found', 'found', 904);
        const text = "CREATE (n:T {s: '1_000'}) WITH n, [null] AS a, [1] AS b RETURN [a = b, toFloat(n.s)]";
        expect(new SharedCypherCompiler('oracle', { name: g }).compile(text).sql).toContain(`${g}_text_float(`);
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(text));
        const run = it.execute.mock.calls.map(([sql]) => sql as string);
        expect(run.slice(1, 3)).toEqual([
            expect.stringContaining(`${g}_nulls_equal(JSON('[1]'), JSON('[1]')) FROM DUAL`),
            expect.stringContaining(`${g}_text_float('1') FROM DUAL`)
        ]);
        const statement = run[run.length - 1]!;
        expect(statement).not.toContain(`${g}_nulls_equal(`);
        expect(statement).not.toContain(`${g}_text_float(`);
    });

    it.each([
        ['call', 'found' as const],
        ['not call', 904]
    ])(
        "should %s the store's function of failure for a refusal as a row reaches it, as the session may call it",
        async (_, fail) => {
            const g = graph();
            const it = session('found', 'found', 'found', 'found', 'found', fail);
            const text = 'MATCH (n:T) RETURN keys(collect(n.vn)[0])';
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(text));
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            expect(run.filter((sql) => sql.includes(`${g}_fail(NULL)`))).toHaveLength(1);
            expect(run[run.length - 1]!.includes(`${g}_fail(`)).toBe(fail === 'found');
        }
    );

    it.each([
        ['call', 'found' as const],
        ['not call', 904]
    ])(
        'should %s the function of failure that a statement compiled again without the others newly calls, as the session may call it',
        async (_, fail) => {
            // Without the list's text, toString() of a date is written inline, and refuses a row the store can't hold.
            const g = graph();
            const text = 'MATCH (n:T) RETURN toString(n.day)';
            const first = new SharedCypherCompiler('oracle', { name: g, failStored: true });
            first.compile(text);
            expect(first.callsStoredFail).toBe(false);
            const it = session('found', 'found', 904, 904, 'found', fail);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(text));
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            expect(run.filter((sql) => sql.includes(`${g}_fail(NULL)`))).toHaveLength(1);
            const statement = run[run.length - 1]!;
            expect(statement).not.toContain(`${g}_list_text(`);
            expect(statement.includes(`${g}_fail(`)).toBe(fail === 'found');
        }
    );

    it('should bind an iterator in a parameter as its items when it compiles again, as the first compile does (#662)', async () => {
        function* ids(): Generator<string> {
            yield 'a';
            yield 'b';
        }
        const text = 'WITH [null] AS a, $p.ids AS b RETURN [a = b, b]';
        const bound = async (items: Iterable<string>): Promise<unknown> => {
            const it = session(904);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', graph(), 'db|me').query(
                cypher(text).bind({ p: { ids: items } })
            );
            const run = it.execute.mock.calls;
            expect(run).toHaveLength(4);
            expect(run[3][0]).toContain('cy_nulls_equal(');
            return run[3][1];
        };
        expect(await bound(ids())).toEqual(await bound(['a', 'b']));
    });

    it.each([
        ['both', 'found', 'found', true, true],
        ['nulls_equal alone', 'found', 904, true, false],
        ['the era functions alone', 904, 'found', false, true],
        ['neither', 904, 904, false, false]
    ] as const)(
        "should ask of nulls_equal and the era functions apart, and call those of the store's the session may: %s",
        async (_, nullsEqual, era, callsNullsEqual, callsEra) => {
            const g = graph();
            const it = session(nullsEqual, era);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(BOTH));
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            // toString() of a property calls the list's text function where its value is a list, which the flag of
            // temporal arithmetic gates (drivine-cypher-spec#346): asked of third. The write may refuse a row, so the
            // store's function of failure is asked of fourth. nulls_equal's probe is followed by each function its
            // flag gates alone where it fails.
            const nullsEqualAsked = nullsEqual === 'found' ? 1 : 3;
            expect(run).toHaveLength(nullsEqualAsked + 4);
            expect(run[0]).toContain(`${g}_nulls_equal(JSON('[1]')`);
            expect(run[nullsEqualAsked]).toContain(`${g}_era('0000-01-01')`);
            expect(run[nullsEqualAsked + 1]).toContain(`${g}_list_text(JSON('[1]'))`);
            expect(run[nullsEqualAsked + 2]).toContain(`${g}_fail(NULL)`);
            const statement = run[nullsEqualAsked + 3]!;
            expect(statement.includes(`${g}_nulls_equal(`)).toBe(callsNullsEqual);
            expect(statement.includes(`${g}_era`)).toBe(callsEra);
        }
    );

    it('should ask of the era functions alone for a statement that renumbers a year and compares no list', async () => {
        const g = graph();
        const it = session(904, 904);
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(BC));
        const run = it.execute.mock.calls.map(([sql]) => sql as string);
        // Compiled again without the era functions, the statement may refuse a row, so the function of failure is asked of.
        expect(run).toHaveLength(3);
        expect(run[0]).toContain(`${g}_era('0000-01-01')`);
        expect(run[1]).toContain(`${g}_fail(NULL)`);
        expect(run[2]).not.toContain('_era');
        expect(run[2]).not.toContain('nulls_equal');
    });

    it('should ask nothing of a statement that compares no value that may hold a null', async () => {
        const g = graph();
        const it = session(904);
        await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
            cypher('RETURN 1 = 1')
        );
        expect(it.execute).toHaveBeenCalledTimes(1);
        expect(it.execute.mock.calls[0][0]).not.toContain('nulls_equal');
    });

    it("should keep a statement compiled from Cypher out of the driver's cache, and a SQL one in it", async () => {
        // A kept compiled statement holds megabytes of Oracle's memory (liberation-data/drivine4j#313); Drivine's own SQL
        // is cheap to keep.
        const it = session(904);
        const connection = new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', graph(), 'db|me');
        await connection.query(cypher('MATCH (n) RETURN n'));
        await connection.query(new QuerySpecification('SELECT 1 FROM dual'));
        const kept = it.execute.mock.calls.map((call) => (call as any[])[2].keepInStmtCache);
        expect(kept).toEqual([false, true]);
    });

    it('should report a check that fails for any reason but there being no function, and run no statement', async () => {
        const g = graph();
        const it = session(3113);
        await expect(
            new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(cypher(COMPARED))
        ).rejects.toMatchObject({ errorNum: 3113 });
        expect(it.execute).toHaveBeenCalledTimes(1);
    });

    describe("an object manager's statement that the query DSL's fragments say calls the graph's functions", () => {
        /** The DSL's count of a map property equal to one holding a null, which the module compares by nulls_equal. */
        const counted = (g: string): QuerySpecification<unknown> => {
            const backend = new OracleBackend(new OracleGraph(g));
            const target: TargetModel = { kind: 'NODE_FRAGMENT', model: new ModelRegistry().fragment(Metered) };
            const where = backend.renderWhere((q: any) => q.meta.eq({ a: null }), target);
            return backend.countFragments(target.model as any, where.where).spec(where.bindings);
        };

        it('should run where the session may call them, asking once', async () => {
            const g = graph();
            const it = session('found');
            const connection = new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me');
            await connection.query(counted(g));
            await connection.query(counted(g));
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            expect(run).toHaveLength(3);
            expect(run[1]).toContain(`${g}_nulls_equal(`);
        });

        it('should be refused, saying why, where the session may not call them, and not run', async () => {
            const g = graph();
            const it = session(904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(counted(g))
            ).rejects.toThrow(
                `calls ${g}_nulls_equal, a function the Oracle graph '${g}' keeps, which this session may not call`
            );
            // The flag's probe, then each function it gates alone, to name the one the session may not call.
            expect(it.execute).toHaveBeenCalledTimes(3);
        });

        it("should be refused naming the text's float where that is the one of nulls_equal's flag the session may not call", async () => {
            // A store ensured before drivine-cypher-spec#624 has nulls_equal and not the text's float.
            const g = graph();
            const it = session('found', 'found', 'found', 'found', 904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(counted(g))
            ).rejects.toThrow(
                `calls ${g}_text_float, a function the Oracle graph '${g}' keeps, which this session may not call`
            );
        });

        it("should be refused where it calls the graph's temporal arithmetic and the session may not call it", async () => {
            const g = graph();
            const backend = new OracleBackend(new OracleGraph(g));
            const model = new ModelRegistry().fragment(Metered);
            const query = backend.renderQuery((q: any) => ({ orderBy: times(q.size, 2).asc() }), {
                kind: 'NODE_FRAGMENT',
                model
            });
            const it = session('found', 'found', 904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                    backend.loadAllFragments(model, query.where, { orderBy: query.orderBy }).spec(query.bindings)
                )
            ).rejects.toThrow(`calls ${g}_temporal_arith, a function the Oracle graph '${g}' keeps`);
            // The flag's probe, then each function it gates alone (the arithmetic, the key's text and the list's text),
            // to name the one the session may not call.
            expect(it.execute).toHaveBeenCalledTimes(4);
        });

        it("should be refused naming the key's text function where that is the one the session may not call", async () => {
            // A store made before the store layout drivine:23 has the functions of temporal arithmetic and of a list's
            // text, and not the key's text function (drivine-cypher-spec#966), which the same flag gates.
            const g = graph();
            const backend = new OracleBackend(new OracleGraph(g));
            const model = new ModelRegistry().fragment(Metered);
            const query = backend.renderQuery((q: any) => ({ orderBy: times(q.size, 2).asc() }), {
                kind: 'NODE_FRAGMENT',
                model
            });
            const it = session('found', 'found', 'found', 'found', 'found', 'found', 'found', 904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                    backend.loadAllFragments(model, query.where, { orderBy: query.orderBy }).spec(query.bindings)
                )
            ).rejects.toThrow(`calls ${g}_key_text, a function the Oracle graph '${g}' keeps`);
        });

        it("should be refused naming the list's text function where that is the one the session may not call", async () => {
            // A store an earlier version made has the function of temporal arithmetic and not the list's text function
            // (drivine-cypher-spec#346), which the same flag gates.
            const g = graph();
            const backend = new OracleBackend(new OracleGraph(g));
            const model = new ModelRegistry().fragment(Metered);
            const query = backend.renderQuery((q: any) => ({ orderBy: times(q.size, 2).asc() }), {
                kind: 'NODE_FRAGMENT',
                model
            });
            const it = session('found', 'found', 'found', 904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                    backend.loadAllFragments(model, query.where, { orderBy: query.orderBy }).spec(query.bindings)
                )
            ).rejects.toThrow(`calls ${g}_list_text, a function the Oracle graph '${g}' keeps`);
        });

        it.each([
            ["the list's text", 'found', 904],
            ['temporal arithmetic', 904, 'found']
        ] as const)(
            "should compile toString() of a property to write a list's text inline where the session may not call the store's function of %s, which the one flag gates",
            async (_, arithmetic, listText) => {
                const g = graph();
                const it = session('found', 'found', arithmetic, listText);
                await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                    cypher('MATCH (n:T) RETURN toString(n.l)')
                );
                const run = it.execute.mock.calls.map(([sql]) => sql as string);
                const statement = run[run.length - 1]!;
                expect(statement).not.toContain(`${g}_list_text(`);
                expect(statement).not.toContain(`${g}_temporal_arith(`);
            }
        );

        it("should be refused, naming each of the graph's era functions, where it calls them and the session may not", async () => {
            const g = graph();
            const it = session('found', 904);
            const spec = new QuerySpecification('SELECT 1 FROM dual').callsStoredFunctions({
                graph: g,
                nullsEqual: false,
                era: true,
                temporalArithmetic: false
            });
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(spec)
            ).rejects.toThrow(
                `calls ${g}_era, ${g}_era_date and ${g}_temporal_key, functions the Oracle graph '${g}' keeps, ` +
                    'which this session may not call'
            );
            expect(it.execute).toHaveBeenCalledTimes(1);
            expect(it.execute.mock.calls[0][0]).toContain(`${g}_era('0000-01-01')`);
        });

        it('should run one that calls the era functions where the session may call them', async () => {
            const g = graph();
            const it = session(904, 'found');
            const spec = new QuerySpecification('SELECT 1 FROM dual').callsStoredFunctions({
                graph: g,
                nullsEqual: false,
                era: true,
                temporalArithmetic: false
            });
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(spec);
            expect(it.execute.mock.calls.map(([sql]) => sql as string)).toEqual([
                expect.stringContaining(`${g}_era('0000-01-01')`),
                'SELECT 1 FROM dual'
            ]);
        });

        it('should ask nothing of one that calls none', async () => {
            const it = session(904);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', graph(), 'db|me').query(
                new QuerySpecification('SELECT 1 FROM dual')
            );
            expect(it.execute).toHaveBeenCalledTimes(1);
        });

        it("should be refused, naming them, where it calls the graph's functions of casing and the session may not", async () => {
            // The object manager renders a filter of the query DSL again with the casing written out where the session
            // may not call them (drivine-cypher-spec#919): a statement that still calls them is refused, not run.
            const g = graph();
            const backend = new OracleBackend(new OracleGraph(g));
            const target: TargetModel = { kind: 'NODE_FRAGMENT', model: new ModelRegistry().fragment(Metered) };
            const where = backend.renderWhere((q: any) => q.name.eqIgnoreCase('Ann'), target);
            expect(where.callsStoredCasing).toBe(true);
            const spec = backend.countFragments(target.model as any, where.where).spec(where.bindings);
            const it = session('found', 'found', 'found', 'found', 'found', 'found', 904);
            await expect(
                new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(spec)
            ).rejects.toThrow(`calls ${g}_lower, ${g}_lower_short, ${g}_upper and ${g}_upper_short, functions`);
            // Rendered with the casing written out, it calls none, and runs.
            const inline = backend.renderWhere((q: any) => q.name.eqIgnoreCase('Ann'), target, false);
            const ran = session('found', 'found', 'found', 'found', 'found', 'found', 904);
            await new OracleConnection(ran as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                backend.countFragments(target.model as any, inline.where).spec(inline.bindings)
            );
            expect(ran.execute).toHaveBeenCalledTimes(1);
        });
    });

    describe("the graph's functions of casing, which toLower() and toUpper() call (drivine-cypher-spec#919)", () => {
        // Grouped and ordered by toUpper(), written out, Oracle took the statement past its PGA to parse.
        const CASED = 'MATCH (p:Person) RETURN toUpper(p.name) AS k, toLower(p.name) AS l, count(*) AS c ORDER BY k';
        const casingProbe = (g: string): string => storeStatements('oracle', g).storedFunctions!.probes.casingStored;

        it('should ask of them alone, and call them where the session may', async () => {
            const g = graph();
            const it = session('found');
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                cypher(CASED)
            );
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            expect(run).toEqual([casingProbe(g), new SharedCypherCompiler('oracle', { name: g }).compile(CASED).sql]);
            for (const name of [`${g}_upper_short(`, `${g}_lower_short(`]) {
                expect(run[1]).toContain(name);
            }
        });

        it('should compile again with the casing written out where the session may not call them, as the module writes it', async () => {
            const g = graph();
            const it = session('found', 'found', 'found', 'found', 'found', 'found', 904);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                cypher(CASED)
            );
            const run = it.execute.mock.calls.map(([sql]) => sql as string);
            const written = new SharedCypherCompiler('oracle', { name: g, casingStored: false }).compile(CASED).sql;
            expect(run[0]).toEqual(casingProbe(g));
            expect(run[run.length - 1]).toEqual(written);
            expect(written).not.toContain(`${g}_lower`);
            expect(written).not.toContain(`${g}_upper`);
            expect(written).toContain('UPPER(');
        });

        it('should ask nothing of a statement that calls neither', async () => {
            const it = session('found', 'found', 'found', 'found', 'found', 'found', 904);
            await new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', graph(), 'db|me').query(
                cypher('MATCH (p:Person) RETURN p.name AS n')
            );
            expect(it.execute).toHaveBeenCalledTimes(1);
        });

        it('should run the form of its own statement that writes the lowering out where the session may not call them', async () => {
            const g = graph();
            const forms = (): QuerySpecification<unknown> =>
                new QuerySpecification('SELECT 1 AS "stored" FROM dual').writesCasingOutAs({
                    graph: g,
                    text: () => 'SELECT 2 AS "inline" FROM dual'
                });
            const callable = session('found');
            await new OracleConnection(callable as any, new OracleResultMapper(), 'oracle.1', g, 'db|me').query(
                forms()
            );
            expect(callable.execute.mock.calls.map(([sql]) => sql)).toEqual([
                casingProbe(g),
                'SELECT 1 AS "stored" FROM dual'
            ]);
            const other = graph();
            const lacking = session('found', 'found', 'found', 'found', 'found', 'found', 904);
            const connection = new OracleConnection(
                lacking as any,
                new OracleResultMapper(),
                'oracle.1',
                other,
                'db|me'
            );
            await connection.query(
                new QuerySpecification('SELECT 1 AS "stored" FROM dual').writesCasingOutAs({
                    graph: other,
                    text: () => 'SELECT 2 AS "inline" FROM dual'
                })
            );
            expect(lacking.execute.mock.calls.map(([sql]) => sql)).toEqual([
                casingProbe(other),
                'SELECT 2 AS "inline" FROM dual'
            ]);
            // Asked once, as each function is: the session's answer is remembered.
            expect(await connection.casingStored()).toBe(false);
            expect(lacking.execute).toHaveBeenCalledTimes(2);
        });
    });
});

@NodeFragment({ labels: ['Metered'] })
class Metered {
    @NodeId() id: string;
    meta?: Record<string, any>;
    size?: number;
    name?: string;
}
