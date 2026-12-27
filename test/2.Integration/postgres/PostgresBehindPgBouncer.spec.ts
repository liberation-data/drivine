import { DatabaseType, DrivineLogger, PostgresConnectionProvider, QuerySpecification } from '@liberation-data/drivine';
import { Client } from 'pg';
import { GenericContainer, Network, StartedNetwork, StartedTestContainer, Wait } from 'testcontainers';
import { sqlStores } from '../support/SqlStores';

jest.setTimeout(240_000);

const USER = 'drivine';
const PASSWORD = 'drivine';
const DATABASE = 'drivine';

/**
 * Behind PgBouncer, which by default refuses a connection whose startup carries `options` (08P01, "unsupported startup
 * parameter"), Drivine connects without its own startup options, says so once, and works: before the fallback, every
 * connection was refused (#957). drivine4j's `PostgresStartupDataSourceTest` tests the fallback alone; this runs it
 * against a real PgBouncer, in transaction mode, before Postgres 16.
 */
describe.each(sqlStores().filter((it) => it.type === DatabaseType.POSTGRES))(
    'Postgres behind PgBouncer ($name)',
    () => {
        let network: StartedNetwork;
        let postgres: StartedTestContainer;
        let pgbouncer: StartedTestContainer;

        beforeAll(async () => {
            network = await new Network().start();
            postgres = await new GenericContainer('postgres:16')
                .withNetwork(network)
                .withNetworkAliases('pg')
                .withEnvironment({ POSTGRES_USER: USER, POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: DATABASE })
                .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
                .start();
            pgbouncer = await new GenericContainer('edoburu/pgbouncer:latest')
                .withNetwork(network)
                .withEnvironment({
                    DATABASE_URL: `postgres://${USER}:${PASSWORD}@pg:5432/${DATABASE}`,
                    POOL_MODE: 'transaction',
                    AUTH_TYPE: 'scram-sha-256'
                })
                .withExposedPorts(5432)
                .withWaitStrategy(Wait.forListeningPorts())
                .start();
        });

        afterAll(async () => {
            await pgbouncer?.stop();
            await postgres?.stop();
            await network?.stop();
        });

        const settings = (options?: string): Record<string, any> => ({
            host: pgbouncer.getHost(),
            port: pgbouncer.getMappedPort(5432),
            user: USER,
            password: PASSWORD,
            database: DATABASE,
            ...(options ? { options } : {})
        });

        it("should refuse a connection whose startup carries options, as Drivine's did before the fallback", async () => {
            const plain = new Client(settings());
            await plain.connect();
            await plain.end();
            const withOptions = new Client(settings('-c jit_above_cost=-1'));
            await expect(withOptions.connect()).rejects.toMatchObject({ code: '08P01' });
        });

        it("should connect without Drivine's startup options, and say so once", async () => {
            const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            const provider = new PostgresConnectionProvider(
                'PGBOUNCER',
                DatabaseType.POSTGRES,
                settings(),
                'cy_bouncer'
            );
            try {
                for (let i = 0; i < 3; i++) {
                    const connection = await provider.connect();
                    try {
                        // The database's own threshold, Drivine's options not sent.
                        expect(await connection.query(new QuerySpecification('SHOW jit_above_cost'))).toEqual([
                            { jit_above_cost: '100000' }
                        ]);
                    } finally {
                        await connection.release();
                    }
                }
                const refusals = warned.mock.calls.filter(([message]) =>
                    String(message).includes('refuses startup options')
                );
                expect(refusals).toHaveLength(1);
            } finally {
                warned.mockRestore();
                await provider.end();
            }
        });
    }
);
