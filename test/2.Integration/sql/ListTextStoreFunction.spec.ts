import {
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    DatabaseType,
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
 * toString() of a list of open kind calls the graph's function of a list's text, `<graph>_list_text`, on Postgres and
 * Oracle (drivine-cypher-spec#346). A store made by an earlier version has none until the graph is ensured by a user who
 * may make functions: a statement that calls it says what to do, and an ensure makes it.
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
            await expect(cypher(pm, 'MATCH (n:L) RETURN toString(n.l)')).rejects.toThrow(
                `The ${
                    store.type === DatabaseType.POSTGRES ? 'Postgres' : 'Oracle'
                } graph '${graph}' has no function ${graph}_list_text`
            );
            await expect(cypher(pm, 'MATCH (n:L) RETURN toString(n.l)')).rejects.toThrow(
                `needs ensuring by a user with DDL rights - see ${STORE_LAYOUT_URL}`
            );

            // Ensured again by a user who may make functions: on Postgres, as a store of the version before.
            if (store.type === DatabaseType.POSTGRES) {
                await sql(pm, `COMMENT ON TABLE ${graph}_node IS 'drivine:16'`);
            }
            const again = manager('again');
            expect(await cypher(again, 'MATCH (n:L) RETURN toString(n.l)')).toEqual(['[1, 2]']);
            expect(await cypher(pm, 'MATCH (n:L) RETURN toString(n.s)')).toEqual(['[a, b]']);
        });
    }
);
