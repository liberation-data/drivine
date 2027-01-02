import { timerStart } from '@/utils/Timing';
import * as oracledb from 'oracledb';
import { Connection } from '@/connection/Connection';
import { QuerySpecification } from '@/query/QuerySpecification';
import { ResultMapper } from '@/mapper/ResultMapper';
import { CursorSpecification } from '@/cursor/CursorSpecification';
import { StatementLogger } from '@/logger/StatementLogger';
import { DrivineLogger } from '@/logger';
import { OracleSpecCompiler } from '@/connection/oracle/OracleSpecCompiler';
import { OracleCursor } from '@/connection/oracle/OracleCursor';
import { CompiledSpecification, compiledSpecification, cypherParameters } from '@/cypher/CompiledSpecification';
import { CompiledRows } from '@/cypher/CompiledCypher';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { DEFAULT_GRAPH } from '@/backend/sql/SqlGraph';
import { missingStoreFunction } from '@/connection/StoreLayout';
import { failed } from '@/connection/FailChannel';
import { casingFunctions, listed, OracleStoredFunctions } from '@/backend/oracle/OracleStoredFunctions';
import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { DrivineError } from '@/DrivineError';
import { StoredFunctionCalls } from '@/backend/GraphStatement';
import { readLayoutAfter, readLayoutOf } from '@/cypher/ValueLayout';
import { OracleGraph } from '@/backend/oracle/OracleGraph';
import { readOracleVectorIndexes, searchesVectors } from '@/backend/sql/VectorIndexes';

/** Of each flag of the graph's stored functions but failure's, whether a statement may be compiled with it. */
interface StoredCallable {
    nullsEqual: boolean;
    era: boolean;
    temporalArithmetic: boolean;
    casing: boolean;
}

/** What every statement is run with: rows as objects, CLOBs read as text. */
const EXECUTE_OPTIONS: oracledb.ExecuteOptions = {
    outFormat: oracledb.OUT_FORMAT_OBJECT,
    fetchTypeHandler: (meta: oracledb.Metadata<any>) =>
        meta.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined
};

/**
 * A connection to Oracle. Outside a transaction each statement commits itself, as a statement does on the graph
 * engines. A PL/SQL block hands its rows back with `DBMS_SQL.RETURN_RESULT`; the first such set is its result.
 */
export class OracleConnection implements Connection {
    private readonly logger = new DrivineLogger(OracleConnection.name);
    private inTransaction = false;

    /**
     * @param graph the graph a Cypher statement is compiled against: its tables are `<graph>_node` and `<graph>_edge`
     * @param database the database and the user the session is of: whether it may call the graph's functions is
     * remembered for them (see {@link OracleStoredFunctions})
     * @param cypherRefusal why the store runs no Cypher, an Oracle older than 23.9, as its provider found it (see
     * `oracleRefusal`); undefined where it runs Cypher
     */
    constructor(
        readonly connection: oracledb.Connection,
        readonly resultMapper: ResultMapper,
        private readonly id: string,
        private readonly graph: string = DEFAULT_GRAPH,
        private readonly database: string = '',
        private readonly cypherRefusal?: string
    ) {}

    sessionId(): string {
        return this.id;
    }

    /**
     * Whether this session may call the graph `graph`'s functions of casing (see OracleStoredFunctions' `casing`), the
     * connection's own graph unless named: asked before a filter of the query DSL is rendered again with the casing
     * written out, and by the schema plan, whose sample of a refill's keys lowers them by `<graph>_lower_short` where it
     * may (drivine-cypher-spec#919).
     */
    async casingStored(graph: string = this.graph): Promise<boolean> {
        return OracleStoredFunctions.casing(this.connection, this.database, graph);
    }

    /**
     * Runs the statement. A Cypher statement is compiled to SQL over the graph's tables, so a statement written for a
     * graph engine runs here and gives the same rows; one that writes is a PL/SQL block.
     */
    async query<T>(spec: QuerySpecification<T>): Promise<any[]> {
        const given = spec.finalizedCopy('SQL');
        const cypher = given.statement.language === 'CYPHER';
        // An Oracle older than 23.9 has no UUID() for randomUUID(): plain SQL runs, and Cypher is refused with why.
        if (cypher && this.cypherRefusal) {
            throw new DrivineError(this.cypherRefusal, undefined, spec);
        }
        const compiled = cypher ? await this.compiled(given) : undefined;
        if (!cypher && given._storedFunctions) {
            await this.callable(given._storedFunctions, spec);
        }
        // The fill of the lowercased copies and a block that writes them lower each copy by the graph's <graph>_lower, and
        // are written a second time with the lowering written out: run so where the session may not call it
        // (drivine-cypher-spec#919).
        const written =
            !cypher &&
            given._casingInline &&
            !(await OracleStoredFunctions.casing(this.connection, this.database, given._casingInline.graph))
                ? given.casingWrittenOut()
                : given;
        return this.run(spec, compiled?.spec ?? written, compiled);
    }

    async openCursor<T>(spec: CursorSpecification<T>): Promise<OracleCursor<T>> {
        const finalized = spec.finalizedCopy('SQL');
        const compiled = new OracleSpecCompiler(finalized).compile();
        const result = await this.connection.execute<any>(compiled.statement, compiled.parameters, {
            ...EXECUTE_OPTIONS,
            resultSet: true
        });
        return new OracleCursor<T>(this.sessionId(), finalized, result.resultSet!, this.resultMapper);
    }

    async startTransaction(): Promise<void> {
        // Oracle begins a transaction with the first statement that writes; until commit, none commits itself.
        this.inTransaction = true;
        return Promise.resolve();
    }

    async commitTransaction(): Promise<void> {
        this.inTransaction = false;
        await this.connection.commit();
    }

    async rollbackTransaction(): Promise<void> {
        this.inTransaction = false;
        await this.connection.rollback();
    }

    async release(err?: Error): Promise<void> {
        if (err) {
            this.logger.warn(`Closing session with error: ${err}`);
        }
        if (this.inTransaction) {
            this.inTransaction = false;
            await this.connection.rollback();
        }
        await this.connection.close();
    }

    /**
     * The Cypher statement `given` compiled for Oracle, with the graph's labelled indexes, so a key equality is read
     * through its index (see {@link OracleIndexedProperties}), calling the functions the graph's store keeps where the
     * statement needs one and the session may call it, and compiled again to call none of those it may not: see
     * {@link OracleStoredFunctions}. A refusal as a row reaches it calls the graph's `<graph>_fail`, so Oracle fails with
     * `ORA-20419` and the compiler's message rather than `ORA-01722` (drivine-cypher-spec#400), where the session may
     * call it.
     *
     * A statement that may search a vector index by name, `db.index.vector.queryNodes`, is compiled knowing the graph's
     * vector indexes, read from its catalog on this connection as they are now, uncached; a query that fails on Oracle
     * rolls back only itself, so a transaction open here goes on after the read (see readOracleVectorIndexes). Any other
     * statement reads nothing.
     */
    private async compiled<T>(given: QuerySpecification<T>): Promise<CompiledSpecification<T>> {
        // Read once, for both compiles: an iterator in them gives its items only once (#662).
        const parameters = cypherParameters(given);
        const indexedProperties = await OracleIndexedProperties.of(this.connection, this.database, this.graph);
        const vectorIndexes = searchesVectors(given.statement.text)
            ? (
                  await readOracleVectorIndexes(
                      async (sql, binds) =>
                          (await this.connection.execute<Record<string, any>>(sql, binds, EXECUTE_OPTIONS)).rows ?? [],
                      this.graph,
                      new OracleGraph(this.graph).catalog
                  )
              ).indexes
            : undefined;
        const compiler = new SharedCypherCompiler('oracle', {
            name: this.graph,
            indexedProperties,
            failStored: true,
            vectorIndexes
        });
        const compiled = compiledSpecification(given, compiler, parameters);
        const { nullsEqual, era, temporalArithmetic, casing }: StoredCallable = await this.storedCallable(compiler);
        // Asked once at most, and only of a statement that calls it.
        let failCallable: boolean | undefined;
        const mayFail = async (): Promise<boolean> =>
            (failCallable ??= await OracleStoredFunctions.fail(this.connection, this.database, this.graph));
        const fail = !compiler.callsStoredFail || (await mayFail());
        if (nullsEqual && era && temporalArithmetic && fail && casing) {
            return compiled;
        }
        const again = (failStored: boolean): [SharedCypherCompiler, CompiledSpecification<T>] => {
            const recompiler = new SharedCypherCompiler('oracle', {
                name: this.graph,
                indexedProperties,
                nullsEqualStored: nullsEqual,
                eraStored: era,
                temporalArithmeticStored: temporalArithmetic,
                casingStored: casing,
                failStored,
                vectorIndexes
            });
            return [recompiler, compiledSpecification(given, recompiler, parameters)];
        };
        const [recompiler, recompiled] = again(fail);
        // Compiled without a function it calls, a statement may refuse a row where it didn't, as a year read inline that
        // the store can't hold: it calls the function of failure only where the session may call it.
        if (!fail || !recompiler.callsStoredFail || (await mayFail())) {
            return recompiled;
        }
        return again(false)[1];
    }

    /**
     * Of each flag of the graph's stored functions but failure's, whether the statement `compiler` compiled last may be
     * compiled with it: true where it calls none of the flag's functions, or the session may call them. Each is asked of
     * apart, and only of a statement that calls one: a store an earlier version made may have the one and not the others.
     */
    private async storedCallable(compiler: SharedCypherCompiler): Promise<StoredCallable> {
        // nulls_equal's flag gates the text's float, toFloat()'s, too (drivine-cypher-spec#624).
        const nullsEqual =
            !compiler.callsStoredNullsEqual ||
            (await OracleStoredFunctions.nullsEqual(this.connection, this.database, this.graph));
        const era =
            !compiler.callsStoredEra || (await OracleStoredFunctions.era(this.connection, this.database, this.graph));
        // The function of temporal arithmetic and the list's text, toString()'s, which the one flag gates: a store made
        // before the list's text function (drivine-cypher-spec#346) lacks it until the graph is ensured again.
        const temporalArithmetic =
            !compiler.callsStoredTemporalArithmetic ||
            (await OracleStoredFunctions.temporalArithmetic(this.connection, this.database, this.graph));
        // The functions of casing, which toLower() and toUpper() call: compiled again without them, they write the casing
        // out, the same text, which Oracle may take past PGA_AGGREGATE_LIMIT to parse where a statement groups and orders
        // by one (drivine-cypher-spec#919).
        const casing =
            !compiler.callsStoredCasing ||
            (await OracleStoredFunctions.casing(this.connection, this.database, this.graph));
        return { nullsEqual, era, temporalArithmetic, casing };
    }

    /**
     * Makes sure the session may call the stored functions of the graph that the object manager's statement calls, as
     * the shared module's fragments in it say (`calls`): the module compiles a fragment to call those a graph is made
     * with, and the library's own SQL can't be compiled again without them, as a Cypher statement is (see
     * {@link compiled}). Where it may not call one, the statement is refused, saying why, before it runs.
     */
    private async callable<T>(calls: StoredFunctionCalls, spec: QuerySpecification<T>): Promise<void> {
        const missing = [
            ...(calls.nullsEqual &&
            !(await OracleStoredFunctions.nullsEqual(this.connection, this.database, calls.graph))
                ? OracleStoredFunctions.nullsEqualMissing(this.database, calls.graph)
                : []),
            ...(calls.era && !(await OracleStoredFunctions.era(this.connection, this.database, calls.graph))
                ? [`${calls.graph}_era`, `${calls.graph}_era_date`, `${calls.graph}_temporal_key`]
                : []),
            ...(calls.temporalArithmetic &&
            !(await OracleStoredFunctions.temporalArithmetic(this.connection, this.database, calls.graph))
                ? OracleStoredFunctions.temporalArithmeticMissing(this.database, calls.graph)
                : []),
            // The object manager renders a filter of the query DSL again with the casing written out where the session
            // may not call these (drivine-cypher-spec#919): a statement that still calls them is one it couldn't.
            ...(calls.casing && !(await OracleStoredFunctions.casing(this.connection, this.database, calls.graph))
                ? casingFunctions(calls.graph)
                : [])
        ];
        if (missing.length) {
            throw new DrivineError(
                `The query DSL's statement calls ${listed(missing)}, ${
                    missing.length > 1 ? 'functions' : 'a function'
                } the Oracle graph '${calls.graph}' ` +
                    `keeps, which this session may not call. Ensure the graph as a user who may make a function ` +
                    `(CREATE PROCEDURE, which the RESOURCE role grants), or compare the value in a Cypher statement.`,
                undefined,
                spec
            );
        }
    }

    private async run<T>(
        spec: QuerySpecification<T>,
        finalized: QuerySpecification<T>,
        cypher?: CompiledSpecification<T>
    ): Promise<any[]> {
        const compiled = new OracleSpecCompiler(finalized).compile();
        const hrStart = timerStart();
        let result;
        try {
            result = await this.connection.execute<any>(compiled.statement, compiled.parameters, {
                ...EXECUTE_OPTIONS,
                autoCommit: !this.inTransaction,
                // Oracle keeps a cursor's memory while the driver keeps its statement, and a compiled Cypher statement holds
                // megabytes of it: about 4 MB, and over 20 MB where it reads a text past 32 KB. Kept in the driver's cache, 30
                // statements a session, a few dozen ran the instance out of PGA (ORA-04036, liberation-data/drivine4j#313).
                // Closed, its memory goes back. Drivine's own statements, a few the same each time, are still kept.
                keepInStmtCache: !cypher
            });
        } catch (e) {
            // A store made before the list's text function, toString()'s, which the session couldn't be told of by the
            // probe (a function dropped since), says what to do about it. Oracle's text's float, toFloat()'s, goes with
            // nulls_equal's flag: where the session may not call it, the statement is compiled to call neither. A compiled
            // statement's failure that carries the fail channel's code, or is the store's own that Neo4j raises too, throws
            // Neo4j's failure (see failed).
            throw (cypher && (missingStoreFunction(e, this.graph, spec) || failed(e, 'oracle', spec))) || e;
        }
        new StatementLogger(this.sessionId()).log(spec, hrStart);
        const rows =
            result.rows ?? implicitRows(result.implicitResults?.[0] as any[] | undefined, cypher !== undefined);
        const returned = !cypher
            ? finalized._exactIntegers
                ? rows.map(ownRow)
                : rows
            : result.rows
            ? rows.map(readRow)
            : returnedRows(rows, cypher.rows);
        return this.resultMapper.mapQueryResults<T>(returned, finalized);
    }
}

/**
 * The rows of a compiled Cypher statement that writes, from the rows `rows` its PL/SQL block returned in the shape
 * `shape` (see {@link CompiledRows}): `'one'`, the items of the one row's `rows`, as the shared compiler returns them
 * with `oracleRowsAsText` (see SharedCypherCompiler), their floats and the layout read as the text was (see
 * implicitRows); `'each'`, the rows as they
 * are, one a row in the column `RESULT`, which the result mapper takes the value of. Read as the statement says, never
 * by a column's name.
 */
function returnedRows(rows: any[], shape: CompiledRows): any[] {
    // Their floats are read already, with the rest of the layout, as the block's text was parsed (see implicitRows).
    return shape === 'each' ? rows : (rows[0]?.rows ?? []).map((it: any) => ({ result: it }));
}

/**
 * A row of a compiled Cypher statement that only reads: its one column, the value as its text in Oracle's extended JSON
 * (`oracleReadsAsText`), read with each whole number past 2^53 a bigint of its digits and each float the number it is (see
 * withFloats), as a write's rows are (#737). A null is null.
 */
function readRow(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
            key,
            value === null || value === undefined ? value : readLayoutAfter(String(value), withFloats)
        ])
    );
}

/**
 * A row of the object manager's own statement (#741): each column the driver read, a JSON column as the object it
 * holds, read in the store layout (see readLayoutOf), as Postgres and SQLite read it; a column `<name>:json`, JSON as its
 * text in Oracle's extended JSON, read so too, its floats as a write's rows' are (see withFloats), and named `<name>`.
 * A user's own SQL is not.
 */
function ownRow(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(row).map(([key, value]) =>
            key.endsWith(':json')
                ? [key.slice(0, -':json'.length), value == null ? value : readLayoutAfter(String(value), withFloats)]
                : [key, readLayoutOf(value)]
        )
    );
}

/** Oracle's names in its extended JSON for NaN and the infinities, and the numbers they are. */
const NON_FINITE = new Map<unknown, number>([
    ['Nan', NaN],
    ['Inf', Infinity],
    ['-Inf', -Infinity]
]);

/**
 * A row's value from the text of its rows, which Oracle writes as extended JSON so a float stays one: each map that is
 * exactly a float, `{"$numberDouble": 2.5}`, or NaN or an infinity, `{"$numberDouble": "Nan"}` ("Inf", "-Inf"), the
 * number it is, at any depth. A map of a user's own with that one key reads so too, as drivine4j's reader reads it.
 */
function withFloats(value: any): any {
    if (Array.isArray(value)) {
        return value.map(withFloats);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$numberDouble') {
        const number = value.$numberDouble;
        // A whole one past 2^53 is read as a bigint of its digits (see implicitRows): it is a float all the same.
        if (typeof number === 'number' || typeof number === 'bigint') {
            return Number(number);
        }
        if (NON_FINITE.has(number)) {
            return NON_FINITE.get(number);
        }
    }
    return Object.fromEntries(keys.map((key) => [key, withFloats(value[key])]));
}

/**
 * The rows a PL/SQL block returned. A block returns JSON as text, in a column named `<name>:json`, which is parsed here,
 * where `exact` each whole number past 2^53 a `bigint` (see parseExactIntegers), and named `<name>`: in thin mode, a
 * returned result set with a JSON column gave only its prefetched rows before node-oracledb 26.1.0
 * (oracle/node-oracledb#1795), and a JSON value's whole number past 2^53 loses its digits (liberation-data/drivine#908).
 */
function implicitRows(rows: any[] | undefined, exact: boolean): any[] {
    const parse = exact ? (text: string): any => readLayoutAfter(text, withFloats) : JSON.parse;
    return (rows ?? []).map((row) => {
        const out: Record<string, any> = {};
        for (const [key, value] of Object.entries(row)) {
            if (key.endsWith(':json')) {
                out[key.slice(0, -':json'.length)] = value == null ? value : parse(value as string);
            } else {
                out[key] = value;
            }
        }
        return out;
    });
}
