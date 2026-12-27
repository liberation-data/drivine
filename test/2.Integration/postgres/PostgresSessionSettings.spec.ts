import {
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    DatabaseType,
    PostgresConnectionProvider,
    QuerySpecification
} from '@liberation-data/drivine';
import { closeGraphEngines } from '../support/GraphEngines';
import { sqlPersistenceManager, sqlStores } from '../support/SqlStores';

jest.setTimeout(60_000);

/** The graph the suite connects to: tables of its own. */
const GRAPH = 'cy_session';

/**
 * Each connection Drivine opens to Postgres runs with the module's session, JIT off, as the compiled SQL's planned cost
 * passes any threshold (drivine-cypher-spec#697, #957); a setting the user passes in their own startup options wins.
 * drivine4j's `PostgresJitThresholdTest`.
 */
describe.each(sqlStores().filter((it) => it.type === DatabaseType.POSTGRES))('The session on $name', (store) => {
    afterAll(async () => {
        await closeGraphEngines();
    });

    const jitAboveCost = async (provider: { connect: () => Promise<any> }): Promise<string> => {
        const connection = await provider.connect();
        try {
            const rows = await connection.query(new QuerySpecification('SHOW jit_above_cost'));
            return rows[0].jit_above_cost;
        } finally {
            await connection.release();
        }
    };

    it('should turn JIT off on each pooled connection', async () => {
        await sqlPersistenceManager(store, GRAPH).query(new QuerySpecification('SELECT 1 AS one'));
        const provider = DatabaseRegistry.getInstance().connectionProvider(`${store.name}_${GRAPH}`)!;
        expect(await jitAboveCost(provider)).toEqual('-1');
        // A second connection, taken while the first is out, opens with it too.
        const held = await provider.connect();
        try {
            expect(await jitAboveCost(provider)).toEqual('-1');
        } finally {
            await held.release();
        }
    });

    it("should keep the user's own setting", async () => {
        const env = ConnectionPropertiesFromEnv(store.name);
        const provider = new PostgresConnectionProvider(
            'cy_session_own',
            DatabaseType.POSTGRES,
            {
                host: env.host,
                user: env.userName,
                password: env.password,
                database: env.databaseName,
                port: env.port,
                options: '-c jit_above_cost=500'
            },
            GRAPH
        );
        try {
            expect(await jitAboveCost(provider)).toEqual('500');
        } finally {
            await provider.end();
        }
    });
});
