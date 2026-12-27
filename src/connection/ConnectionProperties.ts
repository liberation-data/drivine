import { DatabaseType } from '@/connection/DatabaseType';
import * as assert from 'assert';
import { TransactionMode } from '@/connection/TransactionMode';
import { maskedProperties } from '@/connection/Masking';

export interface ConnectionProperties {
    databaseType: DatabaseType;
    /** The server's host. A SQLite store, a file, has none. */
    host: string;
    port?: number;
    userName?: string;
    password?: string;
    idleTimeout?: number;
    connectionTimeout?: number;
    poolMax?: number;
    /** The database: on Oracle the service, on Postgres the database, and on SQLite the path of the file. */
    databaseName?: string;
    protocol?: string;
    /**
     * For engines without multi-statement transactions. Defaults to WARN. See {@link TransactionMode}.
     */
    transactionMode?: TransactionMode;
    /**
     * On Oracle, Postgres and SQLite, the graph to work on: it names its tables (`<name>_node`, `<name>_edge`, `<name>_schema`),
     * and on Oracle the property graph. Letters, digits and underscores, beginning with a letter, at most 112 on Oracle
     * and 47 on Postgres and SQLite. Defaults to `drivine`. drivine4j's `default-graph-path`.
     */
    defaultGraphPath?: string;
}

/**
 * Returns connection properties for named (or default) connection in environment or throws.
 * @param connectionName
 * @constructor
 * @throws DatabaseError if required properties do not exist.
 */
export function ConnectionPropertiesFromEnv(connectionName?: string): ConnectionProperties {
    const prefix = connectionName ? `${connectionName}_` : '';

    const stringFromEnv = (envVar: string): string | undefined => process.env[`${prefix}${envVar}`];
    const numberFromEnv = (envVar: string): number | undefined => {
        const setting = process.env[`${prefix}${envVar}`] as string | undefined;
        if (setting === undefined) {
            return undefined;
        }

        const number = Number(setting);
        assert(!isNaN(number), `${envVar} could not be parsed to number`);

        return number;
    };

    const databaseType = <DatabaseType>stringFromEnv('DATABASE_TYPE');
    const host = stringFromEnv('DATABASE_HOST');
    // Optionals
    const port = numberFromEnv('DATABASE_PORT');
    const userName = stringFromEnv('DATABASE_USER');
    const password = stringFromEnv('DATABASE_PASSWORD');
    const idleTimeout = numberFromEnv('DATABASE_IDLE_TIMEOUT');
    const connectionTimeout = numberFromEnv('DATABASE_CONNECTION_TIMEOUT');
    const databaseName = stringFromEnv('DATABASE_NAME');
    const protocol = stringFromEnv('DATABASE_PROTOCOL');
    const poolMax = numberFromEnv('DATABASE_POOL_MAX');
    const transactionMode = <TransactionMode | undefined>stringFromEnv('DATABASE_TRANSACTION_MODE');
    const defaultGraphPath = stringFromEnv('DATABASE_DEFAULT_GRAPH_PATH');

    assert(databaseType, `${prefix}DATABASE_TYPE for named connection is required.`);
    // A SQLite store is a file, named by DATABASE_NAME: it has no host.
    if (databaseType !== DatabaseType.SQLITE) {
        assert(host, `${prefix}DATABASE_HOST for named connection is required.`);
    }
    assert(
        transactionMode === undefined || Object.values(TransactionMode).includes(transactionMode),
        `${prefix}DATABASE_TRANSACTION_MODE must be one of: ${Object.values(TransactionMode).join(', ')}.`
    );

    if (
        databaseType === DatabaseType.POSTGRES ||
        databaseType === DatabaseType.ORACLE ||
        databaseType === DatabaseType.SQLITE
    ) {
        assert(databaseName, `${prefix}DATABASE_NAME for named connection is required.`);
    }

    // Printed with the password masked (#730); read, spread and passed on as they are.
    return maskedProperties(<ConnectionProperties>{
        databaseType,
        host,
        port,
        userName,
        password,
        idleTimeout,
        connectionTimeout,
        databaseName,
        protocol,
        poolMax,
        transactionMode,
        defaultGraphPath
    });
}
