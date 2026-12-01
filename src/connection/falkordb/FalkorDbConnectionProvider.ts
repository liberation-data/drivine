import { ConstraintType, EntityType, FalkorDB } from 'falkordb';
import { ConnectionProvider } from '@/connection/ConnectionProvider';
import { Connection } from '@/connection/Connection';
import { DatabaseType } from '@/connection/DatabaseType';
import { TransactionMode } from '@/connection/TransactionMode';
import { AutoCommitTransactions } from '@/connection/AutoCommitTransactions';
import { FalkorDbConnection } from '@/connection/falkordb/FalkorDbConnection';
import { FalkorDbResultMapper } from '@/connection/falkordb/FalkorDbResultMapper';
import ShortUniqueId from 'short-unique-id';
import { DrivineLogger } from '@/logger';
import { INSPECT, maskedProperties, printable } from '@/connection/Masking';

const shortId = new ShortUniqueId({ length: 7 });

export interface FalkorDbConnectionOptions {
    host: string;
    port: number;
    userName?: string;
    password?: string;
    connectionTimeout?: number;
}

export class FalkorDbConnectionProvider implements ConnectionProvider {
    /** The options, a copy whose password is printed masked (#730). */
    readonly options: FalkorDbConnectionOptions;
    private client?: Promise<FalkorDB>;
    private readonly logger = new DrivineLogger(FalkorDbConnectionProvider.name);
    private readonly transactions: AutoCommitTransactions;

    constructor(
        readonly name: string,
        readonly type: DatabaseType,
        readonly graphName: string,
        options: FalkorDbConnectionOptions,
        readonly transactionMode: TransactionMode = TransactionMode.WARN
    ) {
        this.options = maskedProperties({ ...options });
        this.transactions = new AutoCommitTransactions('FalkorDB', transactionMode);
    }

    async connect(): Promise<Connection> {
        const graph = (await this.connectedClient()).selectGraph(this.graphName);
        return new FalkorDbConnection(graph, new FalkorDbResultMapper(), this.transactions, shortId.rnd());
    }

    /** Creates or drops a uniqueness constraint, a Redis command FalkorDB takes in place of DDL. */
    async constraint(operation: 'CREATE' | 'DROP', label: string, properties: string[]): Promise<void> {
        const graph = (await this.connectedClient()).selectGraph(this.graphName);
        if (operation === 'CREATE') {
            await graph.constraintCreate(ConstraintType.UNIQUE, EntityType.NODE, label, ...properties);
        } else {
            await graph.constraintDrop(ConstraintType.UNIQUE, EntityType.NODE, label, ...properties);
        }
    }

    async end(): Promise<void> {
        // Cleared before waiting, so a second call made meanwhile doesn't close the client again (which throws).
        const client = this.client;
        this.client = undefined;
        if (client) {
            await (await client).close();
        }
    }

    /** The provider as it is printed: its settings, the password masked and its client left out (#730). */
    toJSON(): Record<string, unknown> {
        return {
            name: this.name,
            type: this.type,
            graphName: this.graphName,
            ...printable({ ...this.options }),
            transactionMode: this.transactionMode
        };
    }

    [INSPECT](): Record<string, unknown> {
        return this.toJSON();
    }

    /**
     * The client, heard (#888). It says a connection lost, and each try to connect again that fails, as an 'error':
     * unheard, Node would end the process for it, and the statements waiting for an answer would never be rejected.
     */
    private heard(client: FalkorDB): FalkorDB {
        client.on('error', (e: NodeJS.ErrnoException) =>
            // Node's error for a host with several addresses, as localhost often has, has no message, only a code.
            this.logger.warn(`The connection to ${this.name} was lost: ${e.message || e.code}`)
        );
        return client;
    }

    private async connectedClient(): Promise<FalkorDB> {
        if (!this.client) {
            // Of its own, as the client's types leave commandOptions out: it is handed to the Redis client as it is.
            const options = {
                username: this.options.userName,
                password: this.options.password,
                socket: {
                    host: this.options.host,
                    port: this.options.port,
                    connectTimeout: this.options.connectionTimeout
                },
                // A statement waits for a lost connection to return for as long as that takes: of itself, the client
                // gives up after 5 seconds since @redis/client 6.0.
                commandOptions: { timeout: undefined }
            };
            this.client = FalkorDB.connect(options).then(
                (client) => this.heard(client),
                (e) => {
                    this.client = undefined;
                    throw e;
                }
            );
        }
        return this.client;
    }
}
