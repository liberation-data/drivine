import { timerStart } from '@/utils/Timing';
import { Connection } from '@/connection/Connection';
import { CustomTypesConfig, PoolClient } from 'pg';
import { QuerySpecification } from '@/query/QuerySpecification';
import { ResultMapper } from '@/mapper/ResultMapper';
import { CursorSpecification } from '@/cursor/CursorSpecification';
import { PostgresCursor } from '@/connection/postgres/PostgresCursor';
import { StatementLogger } from '@/logger/StatementLogger';
import { DrivineLogger } from '@/logger';
import { PostgresSpecCompiler } from '@/connection/postgres/PostgresSpecCompiler';
import { CompiledSpecification, compiledSpecification, cypherParameters } from '@/cypher/CompiledSpecification';
import { nonFiniteTypes, exactIntegerTypes, TypeParsers } from '@/connection/postgres/PostgresNonFinite';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { DEFAULT_GRAPH } from '@/backend/sql/SqlGraph';
import { missingStoreFunction } from '@/connection/StoreLayout';
import { failed } from '@/connection/FailChannel';
import { PostgresStoredFunctions } from '@/backend/postgres/PostgresStoredFunctions';
import { PostgresGraph } from '@/backend/postgres/PostgresGraph';
import { readPostgresVectorIndexes, searchesVectors, VectorIndexes } from '@/backend/sql/VectorIndexes';

const PgCursor = require('pg-cursor');

export class PostgresConnection implements Connection {
    private logger = new DrivineLogger(PostgresConnection.name);

    /** Whether {@link release} closes the session for good rather than giving it back to the pool: see {@link buildingIndex}. */
    private evicting = false;

    /** Whether a transaction {@link startTransaction} began is open: a read of the catalog then runs in a savepoint. */
    private inTransaction = false;

    /**
     * @param graph the graph a Cypher statement is compiled against: its tables are `<graph>_node` and `<graph>_edge`
     */
    constructor(
        readonly client: PoolClient,
        readonly resultMapper: ResultMapper,
        private readonly graph: string = DEFAULT_GRAPH,
        /** Whether `toString()` of a list calls the graph's `<graph>_list_text`: the pool's probe's (see the provider). */
        private readonly listTextStored: boolean = false
    ) {}

    sessionId(): string {
        return (this.client as PoolClient & { sessionId: string }).sessionId;
    }

    /**
     * Runs the statement. A Cypher statement is compiled to SQL over the graph's tables, so a statement written for a
     * graph engine runs here and gives the same rows: one value a row, from the compiled statement's one column.
     */
    async query<T>(spec: QuerySpecification<T>): Promise<any[]> {
        const given = spec.finalizedCopy('SQL');
        const cypher = given.statement.language === 'CYPHER' ? await this.compiled(given) : undefined;
        return this.run(spec, cypher?.spec ?? given, cypher);
    }

    async openCursor<T>(spec: CursorSpecification<T>): Promise<PostgresCursor<T>> {
        const finalizedSpec = spec.finalizedCopy('SQL');
        const compiledSpec = new PostgresSpecCompiler(finalizedSpec).compile();
        const pgCursorSpec = new PgCursor(compiledSpec.statement, compiledSpec.parameters);
        const pgCursor = await this.client.query(pgCursorSpec);
        return new PostgresCursor<T>(this.sessionId(), finalizedSpec, pgCursor, this.resultMapper);
    }

    async startTransaction(): Promise<void> {
        await this.client.query(`BEGIN`);
        this.inTransaction = true;
    }

    async commitTransaction(): Promise<void> {
        this.inTransaction = false;
        await this.client.query(`COMMIT`);
    }

    async rollbackTransaction(): Promise<void> {
        this.inTransaction = false;
        await this.client.query(`ROLLBACK`);
    }

    /**
     * Marks the session as one an index build runs on, so {@link release} closes it for good rather than giving it back
     * to the pool, whether the build passed or failed (liberation-data/drivine#641). A backend that has run anything in
     * parallel, as a `CREATE INDEX` over a table past `min_parallel_table_scan_size` is, keeps a dynamic shared memory
     * segment for as long as it lives, and the pool keeps it alive: enough of them left too little of a 64 MB `/dev/shm`
     * for an HNSW build, which asks for nearly all of `maintenance_work_mem` as one segment. Closed, the session's segment
     * goes with it, and the build keeps its parallel workers. The pool is always Drivine's own, and a schema statement's
     * session is always its own, never a transaction's, so it can always be closed.
     */
    buildingIndex(): void {
        this.evicting = true;
    }

    async release(err?: Error): Promise<void> {
        if (err) {
            this.logger.warn(`Closing session with error: ${err}`);
        }
        // node-postgres closes a client released with an error, or with true, rather than pooling it.
        this.client.release(err ?? (this.evicting || undefined));
        return Promise.resolve();
    }

    /**
     * The Cypher statement `given` compiled for Postgres. A refusal as a row reaches it calls the graph's `<graph>_fail`,
     * which fails with the compiler's message alone (drivine-cypher-spec#400), where the statement has one and the store
     * keeps the function: asked only of such a statement, which is compiled again to cast the message to a number, as
     * before, where it doesn't. See {@link PostgresStoredFunctions}.
     *
     * A statement that may search a vector index by name, `db.index.vector.queryNodes`, is compiled knowing the graph's
     * vector indexes, read from its catalog on this connection as they are now (see {@link vectorIndexes}); any other
     * reads nothing.
     */
    private async compiled<T>(given: QuerySpecification<T>): Promise<CompiledSpecification<T>> {
        // Read once, for both compiles: an iterator in them gives its items only once (#662).
        const parameters = cypherParameters(given);
        const listTextStored = this.listTextStored;
        const vectorIndexes = searchesVectors(given.statement.text) ? (await this.vectorIndexes()).indexes : undefined;
        const compiler = new SharedCypherCompiler('postgres', {
            name: this.graph,
            failStored: true,
            listTextStored,
            vectorIndexes
        });
        const compiled = compiledSpecification(given, compiler, parameters);
        if (!compiler.callsStoredFail || (await PostgresStoredFunctions.fail(this.client, this.graph))) {
            return compiled;
        }
        const again = new SharedCypherCompiler('postgres', { name: this.graph, listTextStored, vectorIndexes });
        return compiledSpecification(given, again, parameters);
    }

    /**
     * The graph's vector indexes as its catalog records them now, read on this connection, so inside a transaction the
     * read sees what it wrote; in a savepoint there, so a read that fails fails the statement alone and the transaction
     * goes on (see readPostgresVectorIndexes).
     */
    private async vectorIndexes(): Promise<VectorIndexes> {
        return readPostgresVectorIndexes(
            async (sql, parameters) => (await this.client.query(sql, parameters)).rows,
            this.graph,
            new PostgresGraph(this.graph).catalog,
            this.inTransaction
        );
    }

    private async run<T>(
        spec: QuerySpecification<T>,
        finalizedSpec: QuerySpecification<T>,
        cypher?: CompiledSpecification<T>
    ): Promise<any[]> {
        const compiledSpec = new PostgresSpecCompiler(finalizedSpec).compile();
        const hrStart = timerStart();
        const logger = new StatementLogger(this.sessionId());
        // Before anything runs: where the stand-ins can't be read, nothing is. A compiled statement's JSON is read with
        // its whole numbers past 2^53 kept, NaN and the infinities too where it is given them.
        const parsers = this.client as unknown as TypeParsers;
        // So is the object manager's own statements' (#741); a user's own SQL is read as the client reads it.
        const types = cypher
            ? cypher.nonFinite
                ? nonFiniteTypes(parsers)
                : exactIntegerTypes(parsers)
            : finalizedSpec._exactIntegers
            ? exactIntegerTypes(parsers)
            : undefined;
        for (const statement of cypher?.setup ?? []) {
            await this.client.query(statement);
        }
        let result;
        try {
            result = types
                ? await this.client.query({
                      text: compiledSpec.statement,
                      values: compiledSpec.parameters,
                      types: types as unknown as CustomTypesConfig
                  })
                : await this.client.query(compiledSpec.statement, compiledSpec.parameters);
        } catch (e) {
            throw this.failure(e, spec, finalizedSpec, cypher !== undefined);
        }
        logger.log(spec, hrStart);
        const rows = cypher ? result.rows.map((it) => it.result) : result.rows;
        return this.resultMapper.mapQueryResults<T>(rows, finalizedSpec);
    }

    /**
     * What a statement that failed with `e` throws. A store made before the text's float function, toFloat()'s, says
     * what to do about it: of a Cypher statement, or of the object manager's own, whose fragment of a query DSL order by
     * div() calls the text's float. The graph's `<graph>_fail`, found before and dropped or revoked since, is asked of
     * again by the next statement (see {@link PostgresStoredFunctions}). A compiled statement's failure that carries the
     * fail channel's code, or is the store's own that Neo4j raises too, throws Neo4j's failure (see {@link failed}).
     */
    private failure<T>(
        e: unknown,
        spec: QuerySpecification<T>,
        finalizedSpec: QuerySpecification<T>,
        compiled: boolean
    ): unknown {
        if (compiled && PostgresStoredFunctions.gone(e, this.graph)) {
            PostgresStoredFunctions.dropped(this.graph);
        }
        return (
            ((compiled || finalizedSpec._exactIntegers) && missingStoreFunction(e, this.graph, spec)) ||
            (compiled && failed(e, 'postgres', spec)) ||
            e
        );
    }
}
