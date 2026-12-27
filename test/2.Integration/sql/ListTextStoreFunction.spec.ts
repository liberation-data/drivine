import {
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    DatabaseType,
    PostgresConnectionProvider,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { STORE_LAYOUT_URL } from '@/connection/StoreLayout';
import { sqlStores } from '../support/SqlStores';

jest.setTimeout(300_000);

/** A non-transactional persistence manager of a pool of its own, named `name`, on the graph `graph`. */
function managerFor(store: 'POSTGRES' | 'ORACLE', name: string, graph: string): PersistenceManager {
    DatabaseRegistry.getInstance()
        .builder()
        .withProperties({ ...ConnectionPropertiesFromEnv(store), defaultGraphPath: graph })
        .register(name);
    return new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance()).get(
        name,
        'NON_TRANSACTIONAL'
    );
}

const cypher = async (pm: PersistenceManager, text: string): Promise<any[]> =>
    pm.query(new QuerySpecification({ text, language: 'CYPHER' }));

const sql = async (pm: PersistenceManager, text: string): Promise<void> => {
    await pm.execute(new QuerySpecification(text));
};

/**
 * toString() of a list of open kind calls the graph's function of a list's text, `<graph>_list_text`, on Oracle
 * (drivine-cypher-spec#346), and toFloat() of a text `<graph>_to_float` on Postgres (drivine-cypher-spec#633). A store
 * made by an earlier version has none until the graph is ensured by a user who may make functions: a statement that
 * calls it says what to do, and an ensure makes it. On Postgres, a list's text is written out where it is read, and
 * calls the store's function only where the pool's probe finds it there and JIT won't fire on it (drivine-cypher-spec#566,
 * liberation-data/drivine#953), and otherwise needs none.
 */
describe.each(sqlStores().filter((it) => it.type !== DatabaseType.SQLITE))(
    "The graph's list's text function on $name",
    (store) => {
        const graph = `ltf_${store.name.toLowerCase()}_${Date.now()}`;
        const managed: string[] = [];
        const manager = (suffix: string): PersistenceManager => {
            const name = `${graph}_${suffix}`;
            managed.push(name);
            return managerFor(store.name as 'POSTGRES' | 'ORACLE', name, graph);
        };

        afterAll(async () => {
            const pm = manager('drop');
            if (store.type === DatabaseType.POSTGRES) {
                await sql(pm, `DROP TABLE IF EXISTS ${graph}_edge, ${graph}_node, ${graph}_schema CASCADE`);
            } else {
                await sql(pm, `DROP PROPERTY GRAPH IF EXISTS ${graph}`);
                for (const table of ['edge', 'node', 'schema']) {
                    await sql(pm, `DROP TABLE IF EXISTS ${graph}_${table} PURGE`);
                }
            }
            const registry = DatabaseRegistry.getInstance();
            await Promise.all(registry.providers.filter((it) => managed.includes(it.name)).map(async (it) => it.end()));
        });

        it("writes a stored list's text as Neo4j does, says what to do where the store has no function, and is given one by an ensure", async () => {
            const pm = manager('made');
            await cypher(pm, "CREATE (:L {l: [1, 2], s: ['a', 'b']})");
            expect(await cypher(pm, 'MATCH (n:L) RETURN [toString(n.l), toString(n.s)]')).toEqual([
                ['[1, 2]', '[a, b]']
            ]);

            // As a store an earlier version made: no list's text function.
            await sql(
                pm,
                store.type === DatabaseType.POSTGRES
                    ? `DROP FUNCTION ${graph}_list_text(jsonb)`
                    : `DROP FUNCTION ${graph}_list_text`
            );
            if (store.type === DatabaseType.POSTGRES) {
                // A pool whose probe finds no function writes a list's text out where it is read, so the statement runs
                // without it. (The first pool's answer is the server's JIT's: see the test of a pool that calls it.)
                expect(await cypher(manager('none'), 'MATCH (n:L) RETURN toString(n.l)')).toEqual(['[1, 2]']);
            } else {
                // In drivine4j's and drivine-python's words.
                await expect(cypher(pm, 'MATCH (n:L) RETURN toString(n.l)')).rejects.toThrow(
                    `The graph '${graph}' needs ensuring by a user with DDL rights: its function ${graph}_list_text, which ` +
                        `toString() of a list calls, is missing (it came with the store layout drivine:17) - see ${STORE_LAYOUT_URL}`
                );
            }

            // Ensured again by a user who may make functions: on Postgres, as a store of the version before.
            if (store.type === DatabaseType.POSTGRES) {
                await sql(pm, `COMMENT ON TABLE ${graph}_node IS 'drivine:16'`);
            }
            const again = manager('again');
            expect(await cypher(again, 'MATCH (n:L) RETURN toString(n.l)')).toEqual(['[1, 2]']);
            expect(await cypher(pm, 'MATCH (n:L) RETURN toString(n.s)')).toEqual(['[a, b]']);
        });

        // A pool whose sessions JIT won't fire on finds the function by the store's probe, asked once for the pool, and has
        // toString() of a list call it (drivine-cypher-spec#566, #697): so a function dropped after is missed, and the
        // statement says what to do. Its text is the same as written out.
        (store.type === DatabaseType.POSTGRES ? it : it.skip)(
            "calls the store's function of a list's text where the pool's probe finds it and JIT won't fire on it",
            async () => {
                const called = `${graph}_jit`;
                const properties = ConnectionPropertiesFromEnv(store.name);
                const provider = new PostgresConnectionProvider(
                    `${graph}_jit_off`,
                    DatabaseType.POSTGRES,
                    {
                        host: properties.host,
                        port: properties.port,
                        user: properties.userName,
                        password: properties.password,
                        database: properties.databaseName,
                        options: '-c jit=off'
                    },
                    called
                );
                DatabaseRegistry.getInstance().register(provider);
                managed.push(provider.name);
                const pm = new PersistenceManagerFactory(
                    DatabaseRegistry.getInstance(),
                    TransactionContextHolder.getInstance()
                ).get(provider.name, 'NON_TRANSACTIONAL');
                try {
                    await cypher(pm, "CREATE (:L {l: [1, 2], s: ['a', 'b']})");
                    expect(await cypher(pm, 'MATCH (n:L) RETURN [toString(n.l), toString(n.s)]')).toEqual([
                        ['[1, 2]', '[a, b]']
                    ]);
                    await sql(pm, `DROP FUNCTION ${called}_list_text(jsonb)`);
                    await expect(cypher(pm, 'MATCH (n:L) RETURN toString(n.l)')).rejects.toThrow(
                        `The graph '${called}' needs ensuring by a user with DDL rights: its function ${called}_list_text`
                    );
                } finally {
                    await sql(pm, `DROP TABLE IF EXISTS ${called}_edge, ${called}_node, ${called}_schema CASCADE`);
                }
            }
        );

        // toFloat() of a text calls the graph's function of a text's float, `<graph>_to_float`, on Postgres
        // (drivine-cypher-spec#633). Oracle's, `<graph>_text_float`, goes with nulls_equal's flag: see OracleNullsEqual.spec.ts.
        (store.type === DatabaseType.POSTGRES ? it : it.skip)(
            "reads a stored text's float as Neo4j does, says what to do where the store has no function, and is given one by an ensure",
            async () => {
                const pm = manager('float');
                await cypher(pm, "CREATE (:F {s: '1_000'})");
                expect(await cypher(pm, 'MATCH (n:F) RETURN toFloat(n.s)')).toEqual([1000]);

                // As a store an earlier version made: no text's float function.
                await sql(pm, `DROP FUNCTION ${graph}_to_float(text)`);
                // In drivine4j's and drivine-python's words.
                await expect(cypher(pm, 'MATCH (n:F) RETURN toFloat(n.s)')).rejects.toThrow(
                    `The graph '${graph}' needs ensuring by a user with DDL rights: its function ${graph}_to_float, which ` +
                        `toFloat() of a text calls, is missing (it came with the store layout drivine:18) - see ${STORE_LAYOUT_URL}`
                );
                // toFloat() of a number names no function, so it runs on such a store.
                expect(await cypher(pm, 'RETURN toFloat(1)')).toEqual([1]);

                // Ensured again by a user who may make functions, as a store of the version before.
                await sql(pm, `COMMENT ON TABLE ${graph}_node IS 'drivine:17'`);
                expect(await cypher(manager('float_again'), 'MATCH (n:F) RETURN toFloat(n.s)')).toEqual([1000]);
            }
        );
    }
);
