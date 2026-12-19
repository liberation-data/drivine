import { judgeLayout, runOn } from '@/backend/sql/StoreLayout';
import { DatabaseType } from '@/connection/DatabaseType';
import { DrivineLogger } from '@/logger';
import { Pool, PoolClient, PoolConfig } from 'pg';
import { Connection } from '@/connection/Connection';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';
import { ConnectionProvider } from '@/connection/ConnectionProvider';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { PostgresGraph } from '@/backend/postgres/PostgresGraph';
import { DEFAULT_GRAPH } from '@/backend/sql/SqlGraph';
import { FirstConnection } from '@/connection/FirstConnection';
import { ddlDeadlocked, whenNotContended } from '@/manager/Contention';
import { QuerySpecification } from '@/query/QuerySpecification';
import { INSPECT, maskedProperties, printable } from '@/connection/Masking';
import { PostgresStoredFunctions } from '@/backend/postgres/PostgresStoredFunctions';
import { ensuringRefused } from '@/connection/StoreLayout';
import { PostgresSession, storeStatements } from '@/backend/StoreStatements';

/** Connections to Postgres, from a pool of its own, through `pg`. */
export class PostgresConnectionProvider implements ConnectionProvider {
    /** The pool's settings, a copy whose password is printed masked (#730). */
    readonly connectionProperties: PoolConfig;

    /** The pool whose connections open with Drivine's startup options, before the user's own: see {@link connected}. */
    private readonly pool: Pool;
    /** The pool whose connections open with the user's own startup options alone, where Drivine's were refused. */
    private readonly withoutOptions: Pool;
    /** Set by the first refusal of Drivine's startup options: each connection after is taken from {@link withoutOptions}. */
    private optionsRefused = false;
    private readonly logger = new DrivineLogger(PostgresConnectionProvider.name);
    private readonly firstConnection = new FirstConnection(
        () => `graph '${this.graphName}' on ${this.type} database '${this.name}'`
    );
    /** The pool's answer to the store's probe of `<graph>_list_text`, asked once: see {@link listTextStored}. */
    private listText?: Promise<boolean>;

    /**
     * @param graph the graph this store works on: `drivine` unless named. Its tables are made on first connection, when
     * absent, whether a persistence manager or an object manager asks for it.
     */
    constructor(
        readonly name: string,
        readonly type: DatabaseType,
        connectionProperties: PoolConfig,
        private readonly graph?: string
    ) {
        this.connectionProperties = maskedProperties({ ...connectionProperties });
        // Refuses a name that can't name the graph's tables now, rather than at the first statement.
        new PostgresGraph(this.graphName);
        // `pg` reads PGOPTIONS only where the config gives no options, so it is the user's own where they pass none.
        const own = connectionProperties.options || process.env.PGOPTIONS;
        this.pool = new Pool({ ...connectionProperties, options: sessionOptions(this.graphName, own) });
        this.withoutOptions = new Pool({ ...connectionProperties, options: own });
        // An idle session the server ends (a restart, a failover, a session killed, an idle timeout) is dropped by the
        // pool, which says so as an 'error': unheard, Node would end the process for it.
        for (const pool of [this.pool, this.withoutOptions]) {
            pool.on('error', (e) =>
                this.logger.warn(`A pooled session to ${this.name} was ended by the server: ${e.message}`)
            );
        }
    }

    /** The graph this store works on, whose tables are made on first connection. */
    get graphName(): string {
        return this.graph ?? DEFAULT_GRAPH;
    }

    /**
     * A connection, the graph's tables made first if this is the provider's first: see {@link FirstConnection}. The
     * block runs on the connection outside a transaction, so it is applied whole or not at all, and is the same one
     * the object manager runs (`PostgresGraph.ensuring`). One turned away by a deadlock with other sessions' writes
     * (40P01), as a session that waited for another's making may be when it then runs the block's statements over
     * tables in use, is run again after a pause, and finds the store made (see {@link ddlDeadlocked}).
     */
    async connect(): Promise<Connection> {
        const client = await this.firstConnection.ensured(
            await this.checkout(),
            async (it) => {
                const graph = new PostgresGraph(this.graphName);
                await judgeLayout(
                    'postgres',
                    graph.name,
                    graph.tablesMade,
                    runOn(new PostgresConnection(it, new PostgresResultMapper(), graph.name))
                );
                try {
                    const made = await whenNotContended(async () => it.query(graph.ensuring), ddlDeadlocked);
                    // Ensured, the store has <graph>_fail where the user may make it: asked again.
                    PostgresStoredFunctions.ensured(graph.name);
                    return made;
                } catch (e) {
                    // A store of an earlier version, and a user who may not bring it up to date, says what to do. A
                    // graph not made at all is of no earlier version: its user may simply not make tables.
                    const refused = ensuringRefused(e, 'Postgres', graph.name);
                    if (refused && Number((await it.query(graph.tablesMade)).rows[0]?.made) > 0) {
                        throw refused;
                    }
                    throw e;
                }
            },
            (it, failure) => it.release(failure)
        );
        return this.connection(client, await this.listTextStored(client));
    }

    /**
     * A connection that neither makes the graph's tables nor judges its store layout, as {@link connect} does first: what a
     * store layout migration runs on, as the graph it migrates is one {@link connect} refuses (see StoreLayoutMigration).
     */
    async connectUnjudged(): Promise<Connection> {
        return this.connection(await this.checkout());
    }

    /** Makes the graph's tables on `connection` as a first connection makes them, without the layout's verdict. */
    async prepareUnjudged(connection: Connection): Promise<void> {
        const graph = new PostgresGraph(this.graphName);
        await whenNotContended(async () => connection.query(new QuerySpecification(graph.ensuring)), ddlDeadlocked);
        PostgresStoredFunctions.ensured(graph.name);
    }

    async end(): Promise<void> {
        await Promise.all([this.pool.end(), this.withoutOptions.end()]);
    }

    /** The provider as it is printed: its settings, the password masked and its client left out (#730). */
    toJSON(): Record<string, unknown> {
        return {
            name: this.name,
            type: this.type,
            graphName: this.graphName,
            ...printable({ ...this.connectionProperties })
        };
    }

    [INSPECT](): Record<string, unknown> {
        return this.toJSON();
    }

    /**
     * A session opened with Drivine's startup options, or, once they have been refused, without them. PgBouncer refuses a
     * connection whose startup carries `options` unless its `ignore_startup_parameters` names it ("unsupported startup
     * parameter", SQLSTATE 08P01): the first refusal is logged, once, and from then on each connection is opened with the
     * user's own options alone, and no `SET` in place of Drivine's, as behind a pooler in transaction mode a session's
     * `SET` would reach another client's statements. There the threshold is the database's to hold, `ALTER ROLE <user> SET
     * jit_above_cost = -1`. drivine4j's `PostgresStartupDataSource`.
     */
    private async connected(): Promise<PoolClient> {
        if (this.optionsRefused) {
            return this.withoutOptions.connect();
        }
        try {
            return await this.pool.connect();
        } catch (e) {
            if (!refusesOptions(e)) {
                throw e;
            }
            if (!this.optionsRefused) {
                this.optionsRefused = true;
                this.logger.warn(
                    `Postgres pool '${this.name}': the server, or a pooler before it, refuses startup options ` +
                        `(${(e as Error).message}). Connecting without Drivine's, '${sessionOptions(
                            this.graphName,
                            undefined
                        )}'. ` +
                        `Behind PgBouncer, add \`options\` to its ignore_startup_parameters, or set the threshold on the ` +
                        `database: ALTER ROLE <user> SET jit_above_cost = -1.`
                );
            }
            return this.withoutOptions.connect();
        }
    }

    /**
     * A session from the pool, heard while it is out of it. The server may end a session in use as it may an idle one,
     * and node-postgres then rejects the statement running, if any, and says so as an 'error' too, which the pool hears
     * only while the session is idle: unheard, Node would end the process for it. A session so ended is closed for good
     * when it is released, never pooled again, and the listener goes with the release.
     */
    private async checkout(): Promise<PoolClient> {
        const client = await this.connected();
        let ended: Error | undefined;
        const heard = (e: Error): void => {
            ended = e;
            this.logger.warn(`A session to ${this.name} was ended by the server while in use: ${e.message}`);
        };
        client.on('error', heard);
        // The pool gives each checkout a release of its own.
        const release = client.release;
        client.release = (err?: Error | boolean) => {
            client.removeListener('error', heard);
            return release(err || ended);
        };
        return client;
    }

    /**
     * Whether `toString()` of a list of open kind calls the graph's `<graph>_list_text` on this pool's connections
     * (drivine-cypher-spec#566): where the store's probe, the module's, gives a row. It gives one where the function is
     * there and the session may call it, and Postgres's JIT won't fire on it (`jit` off, no JIT in the server, or
     * `jit_above_cost` negative or at least 10,000,000): Postgres plans that `LANGUAGE sql` function on every call, and
     * where JIT fires compiles it on every call too, some 17 ms a row (drivine-cypher-spec#697). Elsewhere a statement
     * writes the list's text out where it is read, which gives the same text. Asked once for the pool, on its first
     * connection after the graph is ensured, as the module's README says; no row, or any error, leaves it off.
     */
    private async listTextStored(client: PoolClient): Promise<boolean> {
        this.listText ??= (async () => {
            const probe = storeStatements('postgres', this.graphName).storedFunctions?.probes?.listTextStored;
            if (!probe) {
                return false;
            }
            try {
                return ((await client.query(probe)).rowCount ?? 0) > 0;
            } catch {
                return false;
            }
        })();
        return this.listText;
    }

    /** `client` as a connection, its session's id read first where it has none; handed back to the pool where that fails. */
    private async connection(client: PoolClient, listTextStored: boolean = false): Promise<Connection> {
        if (!Object.prototype.hasOwnProperty.call(client, 'sessionId')) {
            try {
                await this.setSessionId(client);
            } catch (e) {
                client.release(e as Error);
                throw e;
            }
        }
        return new PostgresConnection(client, new PostgresResultMapper(), this.graphName, listTextStored);
    }

    private async setSessionId(client: PoolClient): Promise<void> {
        const statement = `
            select format('%s.%s', to_hex(extract(epoch from backend_start)::int), to_hex(pid)) as sid
            from pg_stat_activity
            where pid = pg_backend_pid()`;
        const result = await client.query(statement);
        Object.assign(client, { sessionId: result.rows[0].sid });
    }
}

/**
 * The startup options each connection of the pool opens with: the module's session (see {@link PostgresSession}), JIT
 * off, then the user's own, so a setting the user passes wins, as Postgres takes the last `-c` of a name.
 */
export function sessionOptions(graph: string, own: string | undefined): string {
    const session = storeStatements('postgres', graph).session as PostgresSession | undefined;
    return [session?.options, own].filter((it) => it && it.trim() !== '').join(' ');
}

/**
 * Whether `e` is a refusal of a connection's startup options: a protocol violation (SQLSTATE 08P01) that names
 * `options`, as PgBouncer's "unsupported startup parameter: options" and "unsupported startup parameter in options: …"
 * do. Any other failure to connect is the connection's own.
 */
export function refusesOptions(e: unknown): boolean {
    let cause: unknown = e;
    for (let depth = 0; depth < 5 && cause; depth++) {
        const it = cause as { code?: unknown; message?: unknown; cause?: unknown };
        if (it.code === '08P01' && typeof it.message === 'string' && it.message.includes('options')) {
            return true;
        }
        cause = it.cause;
    }
    return false;
}
