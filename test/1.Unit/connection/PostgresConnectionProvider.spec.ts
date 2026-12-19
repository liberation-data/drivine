import { DatabaseType } from '@/connection/DatabaseType';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';
import {
    PostgresConnectionProvider,
    refusesOptions,
    sessionOptions
} from '@/connection/postgres/PostgresConnectionProvider';
import { DrivineLogger } from '@/logger';
import { EventEmitter } from 'events';
import * as StoreLayout from '@/backend/sql/StoreLayout';
import { STORE_LAYOUT_URL } from '@/connection/StoreLayout';
import { PostgresStoredFunctions } from '@/backend/postgres/PostgresStoredFunctions';
import { storeStatements } from '@/backend/StoreStatements';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';

/** A pooled client as node-postgres gives one: it says, as an 'error', that the server ended its session. */
const pooledClient = <T extends object>(client: T): T & EventEmitter => Object.assign(new EventEmitter(), client);

/**
 * The first connection makes the graph's tables, and runs the block again when a deadlock turned it away
 * (liberation-data/drivine#454). The block is one statement, so `pg` runs it in a transaction of its own each time: one
 * that failed leaves no transaction behind.
 */
describe('PostgresConnectionProvider', () => {
    /** A provider over a pool whose client fails the block with each of `codes` in turn, then makes it. */
    type Failing = { provider: PostgresConnectionProvider; blocks: () => number; release: jest.Mock };
    const providerFailing = (...codes: string[]): Failing => {
        let blocks = 0;
        const client = pooledClient({
            query: async (sql: string | { text: string }) => {
                const text = typeof sql === 'string' ? sql : sql.text;
                if (text.includes('pg_backend_pid')) {
                    return Promise.resolve({ rows: [{ sid: 's.1' }] });
                }
                // The look for the graph's table of nodes, before its layout is judged: none, so the graph is new.
                if (text.startsWith('SELECT count(*) AS "made"')) {
                    return Promise.resolve({ rows: [{ made: '0' }] });
                }
                // The probe of the graph's <graph>_list_text, once the block ran: no row, so it is left off.
                if (text.includes("current_setting('jit')")) {
                    return Promise.resolve({ rows: [], rowCount: 0 });
                }
                const code = codes[blocks++];
                return code
                    ? Promise.reject(Object.assign(new Error('deadlock detected'), { code }))
                    : Promise.resolve({ rows: [] });
            },
            release: jest.fn()
        });
        const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_first');
        Object.assign(provider, { pool: { connect: async () => Promise.resolve(client) } });
        return { provider, blocks: () => blocks, release: client.release };
    };

    it('should run the block again when a deadlock turned it away', async () => {
        const { provider, blocks }: Failing = providerFailing('40P01', '40P01');
        await expect(provider.connect()).resolves.toBeDefined();
        expect(blocks()).toEqual(3);
    });

    it('should run the block once when it failed for another reason, a lock not had in time too, hand the connection back, and run it again on the next', async () => {
        for (const code of ['55P03', '40001']) {
            const { provider, blocks, release }: Failing = providerFailing(code, code);
            await expect(provider.connect()).rejects.toMatchObject({ code });
            expect(blocks()).toEqual(1);
            expect(release).toHaveBeenCalledTimes(1);
            await expect(provider.connect()).rejects.toMatchObject({ code });
            expect(blocks()).toEqual(2);
            expect(release).toHaveBeenCalledTimes(2);
        }
    });

    /**
     * A block the store refuses for good, as a user who may not make tables (42501) or a database that may only be
     * read, a hot standby's (25006), is warned of once and not run again by the provider: the connection is handed out,
     * so plain SQL works (liberation-data/drivine4j#453, liberation-data/drivine-python#290).
     */
    it('should hand out each connection, warn once, and not run the block again, where the user or the database may not make the tables', async () => {
        for (const code of ['42501', '25006']) {
            const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            const { provider, blocks, release }: Failing = providerFailing(code, code);
            await expect(provider.connect()).resolves.toBeDefined();
            await expect(provider.connect()).resolves.toBeDefined();
            expect(blocks()).toEqual(1);
            expect(release).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        }
    });

    it("should have every session ask again whether the store keeps the graph's function of failure once the block made it, and not where it was refused", async () => {
        const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const ensured = jest.spyOn(PostgresStoredFunctions, 'ensured');
        await expect(providerFailing().provider.connect()).resolves.toBeDefined();
        expect(ensured.mock.calls).toEqual([['pg_first']]);
        ensured.mockClear();
        await expect(providerFailing('42501').provider.connect()).resolves.toBeDefined();
        expect(ensured).not.toHaveBeenCalled();
        ensured.mockRestore();
        warn.mockRestore();
    });

    /**
     * The store's probe of `<graph>_list_text`, the module's, is asked once for a pool, on its first connection after the
     * block: where it gives a row, `toString()` of a list calls the function; no row, or any error, leaves it off
     * (drivine-cypher-spec#566, liberation-data/drivine#953).
     */
    describe("the probe of the graph's function of a list's text", () => {
        type Probed = { provider: PostgresConnectionProvider; probes: () => number };
        /** A provider whose probe gives `answer`, and whose block fails with each of `codes` in turn, then makes it. */
        const providerProbing = (answer: 'row' | 'none' | 'error', ...codes: string[]): Probed => {
            let probes = 0;
            let blocks = 0;
            const client = pooledClient({
                query: async (sql: string | { text: string }) => {
                    const text = typeof sql === 'string' ? sql : sql.text;
                    if (text.includes('pg_backend_pid')) {
                        return Promise.resolve({ rows: [{ sid: 's.1' }] });
                    }
                    if (text.startsWith('SELECT count(*) AS "made"')) {
                        return Promise.resolve({ rows: [{ made: '0' }] });
                    }
                    if (text.includes("current_setting('jit')")) {
                        probes++;
                        if (answer === 'error') {
                            return Promise.reject(
                                Object.assign(new Error('function does not exist'), { code: '42883' })
                            );
                        }
                        return Promise.resolve(
                            answer === 'row' ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 }
                        );
                    }
                    const code = codes[blocks++];
                    return code
                        ? Promise.reject(Object.assign(new Error('lock not available'), { code }))
                        : Promise.resolve({ rows: [] });
                },
                release: jest.fn()
            });
            const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_list_text');
            Object.assign(provider, { pool: { connect: async () => Promise.resolve(client) } });
            return { provider, probes: () => probes };
        };
        const stored = (connection: unknown): boolean => (connection as { listTextStored: boolean }).listTextStored;

        it.each([
            ['gives a row', 'row', true],
            ['gives none', 'none', false],
            ['fails', 'error', false]
        ] as const)('where it %s, should set it so, asking once for the pool', async (_, answer, expected) => {
            const { provider, probes }: Probed = providerProbing(answer);
            const first = await provider.connect();
            const second = await provider.connect();
            expect([stored(first), stored(second)]).toEqual([expected, expected]);
            expect(probes()).toEqual(1);
            expect(stored(await provider.connectUnjudged())).toBe(false);
        });

        it('should ask once where the first connections come at once, and give each the answer', async () => {
            const { provider, probes }: Probed = providerProbing('row');
            const connections = await Promise.all([provider.connect(), provider.connect(), provider.connect()]);
            expect(connections.map(stored)).toEqual([true, true, true]);
            expect(probes()).toEqual(1);
        });

        it('should not ask before the block made the graph, and ask on the connection that next makes it', async () => {
            const { provider, probes }: Probed = providerProbing('row', '55P03');
            await expect(provider.connect()).rejects.toMatchObject({ code: '55P03' });
            expect(probes()).toEqual(0);
            expect(stored(await provider.connect())).toBe(true);
            expect(probes()).toEqual(1);
        });

        it('should ask where the store refused the block for good, and hand the connection out', async () => {
            const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            const { provider, probes }: Probed = providerProbing('error', '42501');
            expect(stored(await provider.connect())).toBe(false);
            expect(probes()).toEqual(1);
            warn.mockRestore();
        });

        it("should have the probe call the graph's function, and the compiler call it only where it is set", () => {
            const graph = 'pg_list_text';
            const probe = storeStatements('postgres', graph).storedFunctions?.probes?.listTextStored;
            expect(probe).toContain(`${graph}_list_text(`);
            const statement = 'MATCH (n) RETURN toString(n.l)';
            const on = new SharedCypherCompiler('postgres', { name: graph, listTextStored: true }).compile(statement);
            const off = new SharedCypherCompiler('postgres', { name: graph }).compile(statement);
            expect(on.sql).toContain(`${graph}_list_text(`);
            expect(off.sql).not.toContain(`${graph}_list_text(`);
        });
    });

    it('should check again on a new provider over the same store', async () => {
        const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const first = providerFailing('42501');
        await expect(first.provider.connect()).resolves.toBeDefined();
        const second = providerFailing('42501');
        await expect(second.provider.connect()).resolves.toBeDefined();
        expect(second.blocks()).toEqual(1);
        expect(warn).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });

    /**
     * A store an earlier version made, whose ensuring a user without DDL rights is refused (42501), is warned of with
     * what to do (drivine-cypher-spec#346); a graph not made at all is not called an earlier version.
     */
    it.each([
        ['made by an earlier version', '1', true],
        ['not made', '0', false]
    ])('should say what to do where the user may not ensure a graph %s', async (_, made, says) => {
        const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const judged = jest.spyOn(StoreLayout, 'judgeLayout').mockResolvedValue(undefined);
        try {
            const client = pooledClient({
                query: async (sql: string | { text: string }) => {
                    const text = typeof sql === 'string' ? sql : sql.text;
                    if (text.includes('pg_backend_pid')) {
                        return Promise.resolve({ rows: [{ sid: 's.1' }] });
                    }
                    if (text.startsWith('SELECT count(*) AS "made"')) {
                        return Promise.resolve({ rows: [{ made }] });
                    }
                    return Promise.reject(
                        Object.assign(new Error('permission denied for schema public'), { code: '42501' })
                    );
                },
                release: jest.fn()
            });
            const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_layout');
            Object.assign(provider, { pool: { connect: async () => Promise.resolve(client) } });
            await expect(provider.connect()).resolves.toBeDefined();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]![0]).includes(STORE_LAYOUT_URL)).toBe(says);
        } finally {
            judged.mockRestore();
            warn.mockRestore();
        }
    });

    /** A session whose id can't be read is handed back to the pool, closed, not kept from it (liberation-data/drivine#765). */
    it('should hand a connection back to the pool where its session id could not be read, judged or not', async () => {
        for (const connect of ['connect', 'connectUnjudged'] as const) {
            const failure = new Error('connection terminated');
            const client = pooledClient({
                query: async (sql: string | { text: string }) => {
                    const text = typeof sql === 'string' ? sql : sql.text;
                    if (text.includes('pg_backend_pid')) {
                        return Promise.reject(failure);
                    }
                    return Promise.resolve({
                        rows: text.startsWith('SELECT count(*) AS "made"') ? [{ made: '0' }] : []
                    });
                },
                release: jest.fn()
            });
            const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_session');
            Object.assign(provider, { pool: { connect: async () => Promise.resolve(client) } });
            // The pool's own release, which the provider's checkout wraps.
            const release = client.release;
            await expect(provider[connect]()).rejects.toBe(failure);
            expect(release).toHaveBeenCalledWith(failure);
        }
    });

    /**
     * The server may end a session in use, as on a restart, a failover or a session killed: node-postgres rejects the
     * statement running and says so as an 'error' too, which, unheard, would end the process. Heard while the session is
     * out of the pool, warned of, and the session closed for good when it is released.
     */
    describe('a session the server ends', () => {
        type Ending = { provider: PostgresConnectionProvider; client: EventEmitter & { release: jest.Mock } };
        const ending = (): Ending => {
            const client = pooledClient({
                query: async (sql: string | { text: string }) => {
                    const text = typeof sql === 'string' ? sql : sql.text;
                    if (text.includes('pg_backend_pid')) {
                        return Promise.resolve({ rows: [{ sid: 's.1' }] });
                    }
                    return Promise.resolve({
                        rows: text.startsWith('SELECT count(*) AS "made"') ? [{ made: '0' }] : []
                    });
                },
                release: jest.fn()
            });
            const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_ended');
            Object.assign(provider, { pool: { connect: async () => Promise.resolve(client) } });
            return { provider, client };
        };

        it('should hear it while the session is in use, judged or not, and close the session for good on release', async () => {
            for (const connect of ['connect', 'connectUnjudged'] as const) {
                const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
                const { provider, client }: Ending = ending();
                const release = client.release;
                const connection = await provider[connect]();
                const ended = new Error('Connection terminated unexpectedly');
                expect(() => client.emit('error', ended)).not.toThrow();
                expect(warn).toHaveBeenCalledWith(expect.stringContaining('Connection terminated unexpectedly'));
                await connection.release();
                expect(release).toHaveBeenCalledWith(ended);
                expect(client.listenerCount('error')).toEqual(0);
                warn.mockRestore();
            }
        });

        it('should give a session back to the pool as before where the server ended none', async () => {
            const { provider, client }: Ending = ending();
            const release = client.release;
            const connection = await provider.connect();
            await connection.release();
            expect(release).toHaveBeenCalledWith(undefined);
            expect(client.listenerCount('error')).toEqual(0);
        });

        it('should still close for good a session an index build ran on, where the server ended none', async () => {
            const { provider, client }: Ending = ending();
            const release = client.release;
            const connection = (await provider.connect()) as PostgresConnection;
            connection.buildingIndex();
            await connection.release();
            expect(release).toHaveBeenCalledWith(true);
            expect(client.listenerCount('error')).toEqual(0);
        });

        it("should hear an idle session's end, which the pool says of it", () => {
            const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            const provider = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_idle');
            // Both pools: the one with Drivine's startup options, and the one without them (#957).
            for (const pool of [(provider as any).pool, (provider as any).withoutOptions] as EventEmitter[]) {
                expect(() =>
                    pool.emit('error', new Error('terminating connection due to administrator command'))
                ).not.toThrow();
            }
            expect(warn).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('administrator command'));
            warn.mockRestore();
        });
    });
});

/**
 * Each connection of the pool opens with the module's session, JIT off (drivine-cypher-spec#697, #957), and then the
 * user's own startup options, so a setting the user passes wins.
 */
describe('sessionOptions', () => {
    it("should open with the module's session alone where the user passes no options", () => {
        expect(sessionOptions('drivine', undefined)).toEqual('-c jit_above_cost=-1');
        expect(sessionOptions('drivine', '  ')).toEqual('-c jit_above_cost=-1');
    });

    it("should put the user's own options after the module's, so the user's setting of a name wins", () => {
        expect(sessionOptions('drivine', '-c jit_above_cost=500 -c statement_timeout=0')).toEqual(
            '-c jit_above_cost=-1 -c jit_above_cost=500 -c statement_timeout=0'
        );
    });

    it("should be the module's Postgres session", () => {
        expect(storeStatements('postgres', 'drivine').session).toEqual({
            options: '-c jit_above_cost=-1',
            statements: ['SET jit_above_cost = -1']
        });
    });
});

/** The options the provider's pool opens each connection with, as `pg` reads them from the pool's config. */
describe("PostgresConnectionProvider's pool", () => {
    const poolOptions = (options?: string): string =>
        (
            (new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, { options }, 'pg_pool') as any).pool
                .options as {
                options: string;
            }
        ).options;

    const withPgOptions = (value: string | undefined, run: () => void): void => {
        const before = process.env.PGOPTIONS;
        if (value === undefined) {
            delete process.env.PGOPTIONS;
        } else {
            process.env.PGOPTIONS = value;
        }
        try {
            run();
        } finally {
            if (before === undefined) {
                delete process.env.PGOPTIONS;
            } else {
                process.env.PGOPTIONS = before;
            }
        }
    };

    it("should open with the module's session, then the user's own options", () => {
        withPgOptions(undefined, () => {
            expect(poolOptions()).toEqual('-c jit_above_cost=-1');
            expect(poolOptions('-c statement_timeout=5')).toEqual('-c jit_above_cost=-1 -c statement_timeout=5');
        });
    });

    /**
     * `pg` reads PGOPTIONS only where the config gives no options, so the module's would hide it: the provider takes it
     * as the user's own, as `pg` would, and a ConnectionProviderBuilder, which passes no options, keeps it.
     */
    it("should keep PGOPTIONS where the user passes no options, and the user's options over it", () => {
        withPgOptions('-c search_path=other', () => {
            expect(poolOptions()).toEqual('-c jit_above_cost=-1 -c search_path=other');
            expect(poolOptions('')).toEqual('-c jit_above_cost=-1 -c search_path=other');
            expect(poolOptions('-c statement_timeout=5')).toEqual('-c jit_above_cost=-1 -c statement_timeout=5');
        });
    });

    it("should refuse a graph name that can't name the graph's tables, before it builds a pool", () => {
        expect(() => new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'not a name')).toThrow(/graph/i);
    });
});

/**
 * Where the server, or PgBouncer before it, refuses Drivine's startup options (08P01, "unsupported startup parameter"),
 * the pool logs it once and opens each connection without them from then on, as drivine4j's PostgresStartupDataSource
 * does. Any other failure to connect is thrown, and the options are tried again.
 */
describe("PostgresConnectionProvider's startup options refused", () => {
    const refusal = (): Error =>
        Object.assign(new Error('unsupported startup parameter in options: jit_above_cost'), { code: '08P01' });

    type Refused = { provider: PostgresConnectionProvider; withOptions: jest.Mock; without: jest.Mock };

    /** A provider whose pool with Drivine's options fails as `failures` say, in turn, and whose plain pool connects. */
    const provider = (...failures: Array<Error | undefined>): Refused => {
        const it = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_refused');
        const withOptions = jest.fn(async () => {
            const failure = failures.shift();
            return failure ? Promise.reject(failure) : Promise.resolve(pooledClient({ release: jest.fn() }));
        });
        const without = jest.fn(async () => Promise.resolve(pooledClient({ release: jest.fn() })));
        Object.assign(it, { pool: { connect: withOptions }, withoutOptions: { connect: without } });
        return { provider: it, withOptions, without };
    };

    afterEach(() => jest.restoreAllMocks());

    it("should open each connection with Drivine's options where they are taken", async () => {
        const { provider: it, withOptions, without }: Refused = provider();
        await (it as any).checkout();
        await (it as any).checkout();
        expect([withOptions.mock.calls.length, without.mock.calls.length]).toEqual([2, 0]);
    });

    it('should open each connection without them once refused, and log the refusal once', async () => {
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const { provider: it, withOptions, without }: Refused = provider(refusal());
        await (it as any).checkout();
        await (it as any).checkout();
        await (it as any).checkout();
        expect([withOptions.mock.calls.length, without.mock.calls.length]).toEqual([1, 3]);
        const refusals = warned.mock.calls.filter(([message]) => String(message).includes('refuses startup options'));
        expect(refusals).toHaveLength(1);
        expect(String(refusals[0]![0])).toContain('ALTER ROLE <user> SET jit_above_cost = -1');
    });

    it('should throw another failure to connect, and open the next connection with the options again', async () => {
        const down = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
        const { provider: it, withOptions, without }: Refused = provider(down);
        await expect((it as any).checkout()).rejects.toBe(down);
        await (it as any).checkout();
        expect([withOptions.mock.calls.length, without.mock.calls.length]).toEqual([2, 0]);
    });

    it('should take only a protocol violation that names options for a refusal of them', () => {
        expect(refusesOptions(refusal())).toBe(true);
        expect(
            refusesOptions(Object.assign(new Error('unsupported startup parameter: options'), { code: '08P01' }))
        ).toBe(true);
        expect(refusesOptions(Object.assign(new Error('wrapped'), { cause: refusal() }))).toBe(true);
        expect(refusesOptions(Object.assign(new Error('invalid message length'), { code: '08P01' }))).toBe(false);
        expect(
            refusesOptions(Object.assign(new Error('unsupported startup parameter: options'), { code: '28P01' }))
        ).toBe(false);
        expect(refusesOptions(undefined)).toBe(false);
    });

    it('should end both pools', async () => {
        const it = new PostgresConnectionProvider('PG', DatabaseType.POSTGRES, {}, 'pg_refused') as any;
        await it.end();
        expect([it.pool.ended, it.withoutOptions.ended]).toEqual([true, true]);
    });

    it('should fall back once for several connections refused together, and lose none', async () => {
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const { provider: it, withOptions, without }: Refused = provider(refusal(), refusal(), refusal());
        const clients = await Promise.all([0, 1, 2].map(() => (it as any).checkout()));
        expect(clients.every((client) => client !== undefined)).toBe(true);
        expect([withOptions.mock.calls.length, without.mock.calls.length]).toEqual([3, 3]);
        expect(
            warned.mock.calls.filter(([message]) => String(message).includes('refuses startup options'))
        ).toHaveLength(1);
    });

    it("should throw a refusal of the user's own options, from the pool without Drivine's", async () => {
        jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        const { provider: it, without }: Refused = provider(refusal());
        without.mockImplementationOnce(async () => Promise.reject(refusal()));
        await expect((it as any).checkout()).rejects.toMatchObject({ code: '08P01' });
    });

    it("should open the plain pool with the user's own options alone", () => {
        const it = new PostgresConnectionProvider(
            'PG',
            DatabaseType.POSTGRES,
            { options: '-c statement_timeout=0' },
            'pg_refused'
        ) as any;
        expect([it.pool.options.options, it.withoutOptions.options.options]).toEqual([
            '-c jit_above_cost=-1 -c statement_timeout=0',
            '-c statement_timeout=0'
        ]);
    });
});
