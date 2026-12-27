import { columnValue } from '@/backend/postgres/PostgresStatement';
import { ConnectionProvider } from '@/connection/ConnectionProvider';
import { DatabaseType } from '@/connection/DatabaseType';
import { FalkorDbConnectionProvider } from '@/connection/falkordb/FalkorDbConnectionProvider';
import { DrivineError } from '@/DrivineError';
import { QuerySpecification } from '@/query/QuerySpecification';
import { NativeOperation } from '@/schema/SchemaGrammar';
import type { CasingInline } from '@/backend/GraphStatement';
import { ddlContended, ddlDeadlocked, whenNotContended } from '@/manager/Contention';
import { waitsOutBusyLock } from '@/backend/oracle/OracleSchemaGrammar';
import { transientOverBolt } from '@/backend/CypherGrammar';
import { ReusedIdsError } from '@/connection/sqlite/ReusedIdsError';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';

/**
 * A transient error over Bolt, FalkorDB turning a write away while another is in progress, or a SQL store turning DDL
 * away because of another session's (see {@link ddlContended}), as a graph's first-use block may be when managers that
 * start together each make the store. A statement the schema planner reads the failure of is not run again for it
 * (#830). A statement that `waitedOutBusy`, as an Oracle index's block does (see {@link waitsOutBusyLock}), is taken as
 * turned away only for a deadlock (see {@link ddlDeadlocked}).
 */
function contended(failure: unknown, waitedOutBusy: boolean): boolean {
    if (waitedOutBusy ? ddlDeadlocked(failure) : ddlContended(failure)) {
        return true;
    }
    for (let cause: any = failure, depth = 0; cause && depth < 10; cause = cause.rootCause ?? cause.cause, depth++) {
        if (transientOverBolt(cause) || /another write is in progress/i.test(cause.message ?? '')) {
            return true;
        }
    }
    return false;
}

/** A Postgres statement that builds an index, as PostgresSchemaGrammar writes one: a uniqueness constraint's too. */
const INDEX_BUILD = /^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i;

/**
 * Runs schema statements on a connection of their own, in auto-commit: schema DDL can't run inside a data transaction.
 */
export class SchemaExecutor {
    /**
     * @param prepare what is done once before a statement runs, as an object manager makes its store first: a
     * listing reads the catalog the store keeps.
     */
    constructor(
        private readonly provider: ConnectionProvider,
        private readonly prepare?: () => Promise<void>
    ) {}

    /**
     * Runs a statement, again after a pause when the engine turned it away because another write was in progress. With
     * `once`, a statement the schema planner reads the failure of itself (its `ONCE`), it runs once on every store and
     * its failure is thrown with its cause, as drivine4j runs it: the library runs a failed action again only as the
     * planner's `retry` says (drivine-cypher-spec's README). So a Postgres deadlock of an online build reaches the planner,
     * which waits until no build is under way on the node table and ensures again (drivine-cypher-spec#382), where running
     * the build again at once would pass over the index it left invalid (#830). Given `casingInline`, on Oracle, the
     * statement as written for a session that may not call the graph's functions of casing, the connection runs the form
     * its session may (see CasingInline): the fill of the lowercased copies.
     */
    async run(
        statement: string | NativeOperation,
        bindings: Record<string, any> = {},
        once: boolean = false,
        casingInline?: CasingInline
    ): Promise<any[]> {
        await this.prepare?.();
        if (once) {
            return this.runOnce(statement, bindings, casingInline);
        }
        const waitedOutBusy = typeof statement === 'string' && waitsOutBusyLock(statement);
        return whenNotContended(
            async () => this.runOnce(statement, bindings, casingInline),
            (failure) => contended(failure, waitedOutBusy)
        );
    }

    /**
     * Whether a session may call the Oracle graph `graph`'s functions of casing (OracleStoredFunctions' `casing`), asked
     * on a connection of its own, as a statement asks of its own: a filter of the query DSL that calls them is rendered
     * again to write the casing out where it may not, and the schema plan's sample of a refill's keys lowers them by
     * `<graph>_lower_short` where it may, and writes the lowering out where it may not (drivine-cypher-spec#919). True on a
     * connection of no Oracle store. drivine4j's `SchemaExecutor.casingStored`.
     */
    async casingStored(graph: string): Promise<boolean> {
        if (this.provider.type !== DatabaseType.ORACLE) {
            return true;
        }
        await this.prepare?.();
        const connection = await this.provider.connect();
        try {
            // An Oracle connection asks (OracleConnection's casingStored); read by its shape, so this imports no driver.
            const asking = connection as unknown as { casingStored?: (graph: string) => Promise<boolean> };
            const callable = asking.casingStored ? await asking.casingStored(graph) : true;
            await connection.release();
            return callable;
        } catch (e) {
            await connection.release(e as Error);
            throw e;
        }
    }

    private async runOnce(
        statement: string | NativeOperation,
        bindings: Record<string, any>,
        casingInline?: CasingInline
    ): Promise<any[]> {
        if (typeof statement !== 'string') {
            return this.native(statement);
        }
        const connection = await this.provider.connect();
        if (connection instanceof PostgresConnection && INDEX_BUILD.test(statement)) {
            connection.buildingIndex();
        }
        try {
            const spec = new QuerySpecification(statement).bind(bindings);
            const rows = await connection.query(casingInline ? spec.writesCasingOutAs(casingInline) : spec);
            await connection.release();
            return this.provider.type === DatabaseType.POSTGRES || this.provider.type === DatabaseType.SQLITE
                ? rows.map(columnValue)
                : rows;
        } catch (e) {
            await connection.release(e as Error);
            // A SQLite graph whose ids could be reused is refused as itself, as on a provider's first connection.
            throw e instanceof ReusedIdsError ? e : DrivineError.withRootCause(e as Error);
        }
    }

    private async native(operation: NativeOperation): Promise<any[]> {
        if (!(this.provider instanceof FalkorDbConnectionProvider)) {
            throw new DrivineError(`${operation.native} is a FalkorDB command.`);
        }
        await this.provider.constraint(
            operation.native === 'CONSTRAINT_CREATE' ? 'CREATE' : 'DROP',
            operation.label,
            operation.properties
        );
        return [];
    }
}
