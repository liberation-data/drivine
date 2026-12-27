import * as oracledb from 'oracledb';
import {
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { OracleBackend, OracleGraph } from '@/backend/oracle';
import { OracleSchemaGrammar } from '@/backend/oracle/OracleSchemaGrammar';
import {
    CaseInsensitive,
    ModelRegistry,
    NodeFragment,
    NodeId,
    StatelessGraphObjectManager
} from '@liberation-data/drivine';
import { OracleStoredFunctions } from '@/backend/oracle/OracleStoredFunctions';
import { describeOnOracle } from '../support/Oracle';

jest.setTimeout(300_000);

/** Where the ORACLE connection points, as node-oracledb takes it. */
function connectString(): string {
    const it = ConnectionPropertiesFromEnv('ORACLE');
    return `${it.host}:${it.port ?? 1521}/${it.databaseName}`;
}

/** A session of its own of the test user, as a statement's is, outside any pool. */
async function session(user?: string, password?: string): Promise<oracledb.Connection> {
    const it = ConnectionPropertiesFromEnv('ORACLE');
    return oracledb.getConnection({
        user: user ?? it.userName,
        password: password ?? it.password,
        connectString: connectString()
    });
}

/** Runs `statements` in a session of its own as `user`, the test user unless named. */
async function run(statements: string[], user?: string): Promise<void> {
    const connection = await session(user);
    try {
        for (const statement of statements) {
            await connection.execute(statement);
        }
    } finally {
        await connection.close();
    }
}

/** The statement that makes the graph `graph`'s function `name` (see `OracleGraph.functions`). */
function making(graph: string, name: string): string {
    return new OracleGraph(graph).functions.find((it) => it.startsWith(`CREATE OR REPLACE FUNCTION ${name}(`))!;
}

/** What drops the graph `graph`'s store, all its functions among it. */
function dropping(graph: string): string[] {
    const functions = new OracleGraph(graph).functions.map((it) => /^CREATE OR REPLACE FUNCTION (\w+)\(/.exec(it)![1]);
    return [
        `DROP PROPERTY GRAPH IF EXISTS ${graph}`,
        `DROP TABLE IF EXISTS ${graph}_edge PURGE`,
        `DROP TABLE IF EXISTS ${graph}_node PURGE`,
        `DROP TABLE IF EXISTS ${graph}_schema PURGE`,
        ...functions.map((name) => `DROP FUNCTION IF EXISTS ${name}`)
    ];
}

/** A persistence manager of its own pool for the graph `graph`, as `user` where named. */
function managerFor(name: string, graph: string, user?: { name: string; password: string }): PersistenceManager {
    const registry = DatabaseRegistry.getInstance();
    registry
        .builder()
        .withProperties({
            ...ConnectionPropertiesFromEnv('ORACLE'),
            ...(user ? { userName: user.name, password: user.password } : {}),
            defaultGraphPath: graph
        })
        .register(name);
    return new PersistenceManagerFactory(registry, TransactionContextHolder.getInstance()).get(
        name,
        'NON_TRANSACTIONAL'
    );
}

const cypher = async (pm: PersistenceManager, text: string): Promise<any[]> =>
    pm.query(new QuerySpecification({ text, language: 'CYPHER' }));

/** An account looked up by email whatever its case, on a store whose user may not make a function (drivine-cypher-spec#919). */
@NodeFragment({ labels: ['CasedAccount'] })
class CasedAccount {
    @NodeId() id: string;
    @CaseInsensitive() email?: string;
}

/** A statement that writes, comparing a pair that differs as JSON and a pair that is the same, both holding a null. */
const WRITE =
    "CREATE (n:CyWrite) WITH n, [null] AS a, [1] AS b, [null] AS c RETURN [coalesce(a = b, 'null'), coalesce(a = c, 'null')]";

/** The same comparisons in a read. */
const READ = "WITH [null] AS a, [1] AS b, [null] AS c RETURN [coalesce(a = b, 'null'), coalesce(a = c, 'null')]";

/**
 * The function an Oracle graph is made with, `<graph>_nulls_equal`, which a compiled statement compares two lists or
 * maps that may hold a null by, and what happens where a store has none (#367): drivine4j's OracleFreshGraphTest and
 * CypherWriteOracleTest of liberation-data/drivine4j#323.
 */
describeOnOracle('The function an Oracle graph compares values that may hold a null by', () => {
    const graph = 'drivine_nulls_fn';
    const f = new OracleGraph(graph).nullsEqual;

    beforeEach(async () => {
        await run(dropping(graph));
    });

    afterAll(async () => {
        await run(dropping(graph));
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
    });

    const answer = async (sql: string): Promise<string> => {
        const connection = await session();
        try {
            return ((await connection.execute<any[]>(sql)).rows as any[][])[0][0];
        } finally {
            await connection.close();
        }
    };

    it('is made with the graph, and answers as Cypher would', async () => {
        await run([new OracleGraph(graph).ensuring]);
        const compared =
            `NVL(TO_CHAR(${f}(JSON('[null]'), JSON('[1]'))), 'null') || ',' || ` +
            `TO_CHAR(${f}(JSON('[1, null]'), JSON('[2, null]'))) || ',' || ` +
            `TO_CHAR(${f}(JSON('{"x": [1]}'), JSON('{"x": [1]}')))`;
        expect(await answer(`SELECT ${compared} FROM DUAL`)).toEqual('null,0,1');
    });

    it('is made again where one of its name is not valid', async () => {
        await run([
            `BEGIN EXECUTE IMMEDIATE 'CREATE OR REPLACE FUNCTION ${f} RETURN NUMBER IS BEGIN RETURN nope; END;'; EXCEPTION WHEN OTHERS THEN NULL; END;`
        ]);
        await run([new OracleGraph(graph).ensuring]);
        expect(await answer(`SELECT TO_CHAR(${f}(JSON('[1, null]'), JSON('[2, null]'))) FROM DUAL`)).toEqual('0');
    });

    it('is left out by a user who may not make a function, who still has the graph, and a statement compiled to call none', async () => {
        // Making a function takes CREATE PROCEDURE, which this user lacks (ORA-01031).
        const user = 'drivine_no_procedure';
        const password = ConnectionPropertiesFromEnv('ORACLE').password!;
        const asSystem = async (statements: string[]): Promise<void> => {
            const connection = await session('system', password);
            try {
                for (const statement of statements) {
                    await connection.execute(statement);
                }
            } finally {
                await connection.close();
            }
        };
        await asSystem([
            `DROP USER IF EXISTS ${user} CASCADE`,
            `CREATE USER ${user} IDENTIFIED BY "${password}" DEFAULT TABLESPACE users QUOTA UNLIMITED ON users`,
            `GRANT CREATE SESSION, CREATE TABLE, CREATE SEQUENCE, CREATE PROPERTY GRAPH TO ${user}`
        ]);
        try {
            const restricted = managerFor('ORACLE_NO_PROCEDURE', graph, { name: user, password });
            expect(await cypher(restricted, WRITE)).toEqual([[false, 'null']]);
            expect(await cypher(restricted, READ)).toEqual([['null', 'null']]);
            // A year BC is renumbered inline, as before the store kept its era functions (#609).
            expect(
                await cypher(
                    restricted,
                    "RETURN [toString(date('0001-01-01') - duration('P1D')), toString(date('-0044-03-15') + duration('P1D')), date('-0044-03-15').year]"
                )
            ).toEqual([['0000-12-31', '-0044-03-16', -44]]);
            expect(
                await cypher(
                    restricted,
                    "CREATE (n:CyTemporal {day: date('-0044-03-15') + duration('P1D')}) RETURN toString(n.day)"
                )
            ).toEqual(['-0044-03-16']);
            const made = await restricted.query<number>(
                new QuerySpecification(
                    `SELECT COUNT(*) AS "n" FROM user_objects WHERE object_name IN ('${graph.toUpperCase()}_NODE', '${f.toUpperCase()}', '${graph.toUpperCase()}_ERA', '${graph.toUpperCase()}_ERA_DATE', '${graph.toUpperCase()}_LOWER', '${graph.toUpperCase()}_LOWER_SHORT')`
                )
            );
            expect(made).toEqual([1]);

            // toLower() and toUpper() write the casing out where the session may not call the graph's functions of
            // casing, and the fill of the lowercased copies lowers by that SQL written out, where it would fail on
            // <graph>_lower (drivine-cypher-spec#919).
            expect(await cypher(restricted, "RETURN [toUpper('\u00df'), toLower('\u0391\u03a3')]")).toEqual([
                ['SS', '\u03b1\u03c2']
            ]);
            await cypher(restricted, "CREATE (n:CyCased {name: '\u039f\u0394\u039f\u03a3'})");
            // The fill is written twice, and the session runs the form that writes the lowering out.
            const copies = new OracleSchemaGrammar(new OracleGraph(graph)).lowerCopies;
            const fill = new QuerySpecification<any>(copies.fill('CyCased', 'name', 100)).writesCasingOutAs(
                copies.fillCasingInline!('CyCased', 'name', 100)
            );
            const written = (await restricted.query<any>(fill))[0];
            expect(Number(written?.written ?? written)).toEqual(1);
            expect(await cypher(restricted, 'MATCH (n:CyCased) RETURN n.`__drivine.lower.name`')).toEqual([
                '\u03bf\u03b4\u03bf\u03c2'
            ]);
            // The query DSL's lookups that ignore case aren't refused where the session may not call the graph's
            // functions of casing: rendered to write the casing out, as a Cypher statement is compiled again, they find the
            // node, by its copy and by its property lowered alike; and a save writes the copy by the block that writes the
            // lowering out.
            const objects = new StatelessGraphObjectManager(
                restricted,
                new OracleBackend(new OracleGraph(graph)),
                new ModelRegistry()
            );
            await objects.save(Object.assign(new CasedAccount(), { id: 'a1', email: '\u00c9mile@X.COM' }));
            await objects.save(Object.assign(new CasedAccount(), { id: 'a2', email: 'ann@y.com' }));
            expect(
                await cypher(restricted, "MATCH (n:CasedAccount {id: 'a1'}) RETURN n.`__drivine.lower.email`")
            ).toEqual(['\u00e9mile@x.com']);
            const accounts = async (where: (q: any) => any): Promise<string[]> =>
                (await objects.loadAll(CasedAccount, (q: any) => ({ where: where(q), orderBy: q.id.asc() }))).map(
                    (it) => it.id
                );
            expect(await accounts((q) => q.email.eqIgnoreCase('\u00c9MILE@x.com'))).toEqual(['a1']);
            expect(await accounts((q) => q.email.containsIgnoreCase('\u00c9mile@x'))).toEqual(['a1']);
            expect(await accounts((q) => q.email.containsIgnoreCase('ANN@'))).toEqual(['a2']);
            expect(
                await objects.count(CasedAccount, (q: any) => ({ where: q.email.eqIgnoreCase('ANN@Y.COM') }))
            ).toEqual(1);
            // Saved again, the copy is written anew, and toUpper() and toLower() of a stored value answer.
            await objects.save(Object.assign(new CasedAccount(), { id: 'a1', email: '\u00d6ZIL@X.COM' }));
            expect(
                await cypher(restricted, "MATCH (n:CasedAccount {id: 'a1'}) RETURN n.`__drivine.lower.email`")
            ).toEqual(['\u00f6zil@x.com']);
            expect(await accounts((q) => q.email.eqIgnoreCase('\u00f6zil@x.com'))).toEqual(['a1']);
            expect(
                await cypher(
                    restricted,
                    "MATCH (n:CasedAccount {id: 'a1'}) RETURN [toUpper(n.email), toLower(n.email)]"
                )
            ).toEqual([['\u00d6ZIL@X.COM', '\u00f6zil@x.com']]);
        } finally {
            await DatabaseRegistry.getInstance().connectionProvider('ORACLE_NO_PROCEDURE')?.end();
            await asSystem([`DROP USER IF EXISTS ${user} CASCADE`]);
        }
    });

    it('is missing from a store an earlier version made, which compares as before, until the graph is ensured again', async () => {
        const pm = managerFor('ORACLE_NO_FUNCTION', graph);
        // The first statement's connection makes the graph, the function with it; then it is taken away.
        await pm.query(new QuerySpecification('SELECT 1 FROM DUAL'));
        await run([`DROP FUNCTION ${f}`]);
        expect(await cypher(pm, WRITE)).toEqual([[false, 'null']]);
        // The store keeps its era functions (#609): a statement that calls them too is compiled again to call them and
        // not nulls_equal.
        expect(
            await cypher(
                pm,
                "CREATE (n:CyWrite {day: date('-0044-03-15') + duration('P1D')}) WITH n, [null] AS a, [1] AS b RETURN [coalesce(a = b, 'null'), toString(n.day)]"
            )
        ).toEqual([[false, '-0044-03-16']]);
        // A read declares the function itself.
        expect(await cypher(pm, READ)).toEqual([['null', 'null']]);
        // An iterator in a parameter is bound as its items by the compile again, not as the list the first left (#662).
        function* ids(): Generator<string> {
            yield 'a';
            yield 'b';
        }
        expect(
            await pm.query(
                new QuerySpecification({
                    text: 'CREATE (n:CyWrite) WITH n, [null] AS a, $p.ids AS b RETURN [a = b, b]',
                    language: 'CYPHER'
                }).bind({ p: { ids: ids() } })
            )
        ).toEqual([[false, ['a', 'b']]]);
        const connection = await session();
        try {
            await new OracleGraph(graph).ensure(connection);
        } finally {
            await connection.close();
        }
        expect(await cypher(pm, WRITE)).toEqual([['null', 'null']]);
    });

    it("is taken as missing with the text's float, which a store made before that lacks, until the graph is ensured again", async () => {
        // A store ensured before drivine-cypher-spec#624 has nulls_equal and not <graph>_text_float, which the same flag
        // gates: a statement that writes calls neither, and a read declares both. A graph of its own, as what a session
        // found is remembered for the process.
        const g = `${graph}_tf`;
        await run(dropping(g));
        try {
            const pm = managerFor('ORACLE_NO_TEXT_FLOAT', g);
            await pm.query(new QuerySpecification('SELECT 1 FROM DUAL'));
            await run([`DROP FUNCTION ${g}_text_float`]);
            const written =
                "CREATE (n:CyWrite {s: '1_000'}) WITH n, [null] AS a, [1] AS b RETURN [coalesce(a = b, 'null'), toFloat(n.s)]";
            // The narrow read of a statement that writes: a text that isn't a plain decimal is null.
            expect(await cypher(pm, written)).toEqual([[false, null]]);
            expect(await cypher(pm, "MATCH (n:CyWrite {s: '1_000'}) RETURN toFloat(n.s) LIMIT 1")).toEqual([1000]);
            const connection = await session();
            try {
                await new OracleGraph(g).ensure(connection);
            } finally {
                await connection.close();
            }
            expect(await cypher(pm, written)).toEqual([['null', 1000]]);
        } finally {
            await DatabaseRegistry.getInstance().connectionProvider('ORACLE_NO_TEXT_FLOAT')?.end();
            await run(dropping(g));
        }
    });

    it('is made by sessions at once, while others call it, and all succeed', async () => {
        // Two pools first ensuring a graph whose function is missing both run CREATE OR REPLACE FUNCTION.
        await run([new OracleGraph(graph).ensuring]);
        const ensuring = new OracleGraph(graph).ensuring;
        const sessions = await Promise.all(Array.from({ length: 6 }, async () => session()));
        try {
            for (let round = 0; round < 15; round++) {
                await run([`DROP FUNCTION ${f}`]);
                const failures: unknown[] = [];
                await Promise.all(
                    sessions.map(async (connection, i) => {
                        try {
                            if (i % 2 === 0) {
                                await connection.execute(ensuring);
                                return;
                            }
                            for (let call = 0; call < 20; call++) {
                                try {
                                    await connection.execute(
                                        `SELECT ${f}(JSON('[1, null]'), JSON('[2, null]')) FROM DUAL`
                                    );
                                } catch (e) {
                                    if (![904, 6575].includes((e as { errorNum?: number }).errorNum ?? -1)) {
                                        throw e;
                                    }
                                }
                            }
                        } catch (e) {
                            failures.push(e);
                        }
                    })
                );
                expect(failures).toEqual([]);
                expect(await answer(`SELECT TO_CHAR(${f}(JSON('[1, null]'), JSON('[2, null]'))) FROM DUAL`)).toEqual(
                    '0'
                );
            }
        } finally {
            await Promise.all(sessions.map(async (it) => it.close()));
        }
    });
});

/**
 * Whether a session may call the function, asked of a store whose function each test makes or takes away: a graph of
 * its own for each test, as what a session found is remembered for the process.
 */
describeOnOracle(
    'Whether an Oracle session may call the function a graph compares values that may hold a null by',
    () => {
        const clock = OracleStoredFunctions.clock;
        // Read in beforeAll, not here: a skipped describe still runs its body, where no ORACLE connection is set.
        let database: string;
        let connection: oracledb.Connection;

        beforeAll(async () => {
            database = `${connectString()}|${ConnectionPropertiesFromEnv('ORACLE').userName}`;
            connection = await session();
        });

        afterAll(async () => {
            await connection.close();
        });

        /** Runs `test` over the graph `graph`, whose function nothing has made, and drops what it made after. */
        const withGraph = async (graph: string, test: (f: string) => Promise<void>): Promise<void> => {
            const f = new OracleGraph(graph).nullsEqual;
            await run(dropping(graph));
            try {
                await test(f);
            } finally {
                OracleStoredFunctions.clock = clock;
                await run(dropping(graph));
            }
        };

        it('is not asked again of a session found to call none until a minute passes', async () =>
            withGraph('fresh_absent', async (f) => {
                // A store without the function would otherwise pay a query and a second compile on every statement.
                const g = 'fresh_absent';
                expect(await OracleStoredFunctions.nullsEqual(connection, database, g)).toBe(false);
                // The flag gates the text's float too (drivine-cypher-spec#624): both are made.
                await connection.execute(making(g, f));
                await connection.execute(making(g, `${g}_text_float`));
                expect(await OracleStoredFunctions.nullsEqual(connection, database, g)).toBe(false);
                const now = performance.now();
                OracleStoredFunctions.clock = () => now + OracleStoredFunctions.ABSENT_FOR_MS + 1;
                expect(await OracleStoredFunctions.nullsEqual(connection, database, g)).toBe(true);
            }));

        it('is asked again of a session found to call none once the graph is ensured', async () =>
            withGraph('fresh_ensured', async () => {
                const g = 'fresh_ensured';
                expect(await OracleStoredFunctions.nullsEqual(connection, database, g)).toBe(false);
                await new OracleGraph(g).ensure(connection);
                expect(await OracleStoredFunctions.nullsEqual(connection, database, g)).toBe(true);
            }));

        it('takes a function that is not valid as missing', async () =>
            withGraph('fresh_invalid', async (f) => {
                // Calling it gives ORA-06575. The text's float, which the probe calls too, is made and valid.
                await connection.execute(making('fresh_invalid', 'fresh_invalid_text_float'));
                await connection.execute(
                    `CREATE OR REPLACE FUNCTION ${f}(a JSON, b JSON) RETURN NUMBER IS BEGIN RETURN nope; END;`
                );
                expect(await OracleStoredFunctions.nullsEqual(connection, database, 'fresh_invalid')).toBe(false);
            }));

        it('takes only the errors of a function there is none of as missing, and reports any other', async () =>
            withGraph('fresh_failing', async (f) => {
                // Only the errors of a function there is none of (ORA-00904, ORA-06575…) mean none: this one, like a
                // connection lost, is reported. The text's float, which the probe calls too, is made, as otherwise the
                // probe fails as ORA-00904 before either is run.
                await connection.execute(making('fresh_failing', 'fresh_failing_text_float'));
                await connection.execute(
                    `CREATE OR REPLACE FUNCTION ${f}(a JSON, b JSON) RETURN NUMBER IS BEGIN RAISE_APPLICATION_ERROR(-20001, 'failed'); END;`
                );
                await expect(
                    OracleStoredFunctions.nullsEqual(connection, database, 'fresh_failing')
                ).rejects.toMatchObject({ errorNum: 20001 });
            }));
    }
);
