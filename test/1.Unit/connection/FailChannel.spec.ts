import { DatabaseError, PoolClient } from 'pg';
import { Neo4jError } from 'neo4j-driver';
import { GQLError } from 'neo4j-driver-core';
import { DrivineError } from '@/DrivineError';
import { beforeContext, carried, failed, NOT_HELD, SQLITE_RESULT_CODES } from '@/connection/FailChannel';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { OracleConnection } from '@/connection/oracle/OracleConnection';
import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { QuerySpecification } from '@/query/QuerySpecification';
import { errorChain, MOST_CAUSES } from '@/utils/ErrorChain';

/** node-postgres's error of the server's: its message apart from its context, its code the SQLSTATE. */
const postgres = (message: string, code: string, where?: string): DatabaseError =>
    Object.assign(new DatabaseError(message, 0, 'error'), { code, severity: 'ERROR', where });

/** node-oracledb's error: its number, and its message with the lines after it. */
const oracle = (message: string, errorNum?: number): Error => Object.assign(new Error(message), { errorNum });

/** node:sqlite's error of the store's own: its extended result code. */
const sqlite = (message: string, errcode: number): Error =>
    Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode });

const CODED = 'x: "25N13|A property of a deleted node is read"';

/**
 * The fail channel's host side (FailChannel): what host.yaml's `failures.adopters` says a host owes, which the module
 * can't do for it, as walking a raised error is the host language's, and the GQL status a DrivineError carries on every
 * store. The spec's own steps run in HostSpec.
 */
describe('FailChannel', () => {
    it("raises Neo4j's failure for a code, its causes in order, with the store's error beneath it", () => {
        const store = new Error(
            'ERROR: invalid input syntax for type integer: "52N37>22N38>22N01|db.index.vector.queryNodes() takes its vector as a list of numbers, not "a""'
        );
        const raised = failed(store, 'postgres')!;
        expect(raised).toBeInstanceOf(DrivineError);
        expect([raised.gqlStatus, raised.gqlCauses, raised.neo4jCode]).toEqual([
            '52N37',
            ['22N38', '22N01'],
            'Neo.ClientError.Statement.TypeError'
        ]);
        expect(raised.message).toEqual('db.index.vector.queryNodes() takes its vector as a list of numbers, not "a"');
        expect(raised.rootCause).toBe(store);
        expect(raised.cause).toBe(store);
        expect(Object.keys(raised)).not.toContain('cause');
    });

    it("raises Drivine's own error for DRIVINE_NOT_HELD, with no error code of Neo4j's, whatever follows it", () => {
        const raised = failed(
            oracle('ORA-20419: DRIVINE_NOT_HELD;Neo.ClientError.Statement.TypeError|a year past 9999', 20419),
            'oracle'
        )!;
        expect([raised.gqlStatus, raised.gqlCauses, raised.neo4jCode]).toEqual(['DRIVINE_NOT_HELD', [], null]);
        expect(raised.message).toEqual(`${NOT_HELD}a year past 9999`);
    });

    it('keeps a bracket of the message its own, and takes off only the quote and the brackets of the carrier', () => {
        const held = "A year the store doesn't hold, isn't worked out yet (drivine-cypher-spec#263, #264)";
        expect(failed(new Error(`DRIVINE_NOT_HELD|${held}`), 'sqlite')!.message).toEqual(NOT_HELD + held);
        const twice = '[SQLITE_ERROR] SQL error or missing database (x: [SQLITE_ERROR] y (22N38>22N03|f (x)))';
        expect(failed(new Error(twice), 'sqlite')!.message).toEqual('f (x)');
        expect(failed(new Error('ERROR: invalid input syntax for type integer: "22N38>22N03|f (x)"'), 'postgres')!.message).toEqual('f (x)');
        expect(failed(oracle('ORA-20419: 22N38>22N03|f (x)\nORA-06512: at "G.G_FAIL", line 6', 20419), 'oracle')!.message).toEqual('f (x)');
    });

    it("reads the spec's pattern and context as Java does, in time linear in the text", () => {
        // A context's run of ASCII white space, CRLF and a vertical tab among it, is cut; a code before it is read.
        expect(beforeContext('25N13|x\r\nWhere: y')).toEqual('25N13|x');
        expect(beforeContext('a\vDetail: b')).toEqual('a');
        expect(carried('a\r\n  Hint: 25N13|x')).toBeUndefined();
        // A code's first character follows no letter, digit, underscore or `>`: any other, Unicode's among them, starts one.
        expect(carried('\u00e925N13|x')?.code.code).toEqual('25N13');
        expect(carried('\u{1F600}25N13|x')?.code.code).toEqual('25N13');
        expect(carried('_25N13|x')).toBeUndefined();
        // A word of five capitals before a bar that is no code is passed over, as is a chain past seven causes.
        expect(carried('AAAAA| 25N13|x')?.message).toEqual('x');
        expect(carried(`${'22G03>'.repeat(8)}22N01|x`)).toBeUndefined();
        // Crafted texts of a million characters, each read as the spec's engines read them, with no backtracking that
        // grows with the text.
        const long = 1_000_000;
        const started = Date.now();
        for (const text of [
            ' '.repeat(long) + 'x',
            ' \t'.repeat(long / 2) + 'Wher',
            'AAAAA>'.repeat(long / 6),
            `${'AAAAA>'.repeat(8)}AAAAA `.repeat(long / 55),
            '22G03>22N01;Neo.A.B.'.repeat(long / 20),
            (' LINE ' + '1'.repeat(1_000)).repeat(long / 1_006)
        ]) {
            expect(carried(text)).toBeUndefined();
            expect(carried(text, true)).toBeUndefined();
        }
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    describe("the adopters' duties", () => {
        it("follows each error's cause alone, rootCause before cause, never an error raised while handling one", () => {
            const coded = new Error(CODED);
            expect(failed(Object.assign(new Error('while reading rows'), { cause: coded }), 'postgres')?.gqlStatus).toEqual('25N13');
            expect(failed(new DrivineError('wrapped', coded), 'postgres')?.gqlStatus).toEqual('25N13');
            // rootCause is followed where an error has one, as every walk of Drivine's does.
            const both = Object.assign(new Error('both'), { rootCause: new Error('ERROR: y'), cause: coded });
            expect(failed(both, 'postgres')).toBeUndefined();
            // An error raised while handling the coded one, which holds it apart from its cause, is not that failure.
            const handling = Object.assign(new Error('rollback failed'), { suppressed: coded, error: new Error('x') });
            expect(failed(handling, 'postgres')).toBeUndefined();
            const Aggregate = (globalThis as any).AggregateError;
            expect(failed(new Aggregate([coded], 'several'), 'postgres')).toBeUndefined();
        });

        it('visits each error once, by identity, where causes make a cycle', () => {
            const first: any = new Error('first');
            const second: any = Object.assign(new Error('second'), { cause: first });
            first.cause = second;
            expect(failed(first, 'postgres')).toBeUndefined();
            const coded: any = new Error(CODED);
            const wrapper: any = Object.assign(new Error('wrapper'), { cause: coded });
            coded.cause = wrapper;
            expect(failed(wrapper, 'postgres')?.gqlStatus).toEqual('25N13');
        });

        it('reads no more than MOST_CAUSES errors of one failure', () => {
            const beneath = (depth: number): Error =>
                Array.from({ length: depth }).reduce<Error>(
                    (cause, _, i) => Object.assign(new Error(`wrapper ${i}`), { cause }),
                    new Error(CODED)
                );
            expect(errorChain(beneath(MOST_CAUSES))).toHaveLength(MOST_CAUSES);
            expect(failed(beneath(MOST_CAUSES - 1), 'postgres')?.gqlStatus).toEqual('25N13');
            expect(failed(beneath(MOST_CAUSES), 'postgres')).toBeUndefined();
        });

        it("reads a message its driver hands apart from its context whole, a value holding 'Detail:' among it", () => {
            // node-postgres's message alone, its context in `where`: a value there holds a context word, and the code
            // after it is read.
            const alone = postgres('invalid input syntax for type integer: "a Detail: b 25N13|x"', '22P02', 'context G1001|y');
            expect(failed(alone, 'postgres')?.gqlStatus).toEqual('25N13');
            // The same words as one text, as a driver that joins them writes it, are cut at the context.
            expect(failed(new Error('ERROR: invalid input syntax for type integer: "a\n  Detail: b 25N13|x"'), 'postgres')).toBeUndefined();
            // SQLite's error has no context, and is read whole.
            expect(failed(new Error('a\n  Detail: b 25N13|x'), 'sqlite')?.message).toEqual('x');
        });

        it('reads a field a driver leaves out as no code, and fails on none', () => {
            for (const store of ['postgres', 'oracle', 'sqlite'] as const) {
                for (const missing of [
                    undefined,
                    null,
                    'a text',
                    42,
                    {},
                    { message: null },
                    Object.assign(new Error(), { message: undefined }),
                    oracle('ORA-01476: divisor is equal to zero'),
                    oracle('ORA-01476: divisor is equal to zero', 0),
                    Object.assign(Object.create(null), { errorNum: undefined, message: undefined })
                ]) {
                    expect([store, missing, failed(missing, store)?.gqlStatus]).toEqual([store, missing, undefined]);
                }
            }
            // A store's own error by its code, with no message, is still mapped, named by its code's name.
            const division = failed({ code: '22012', severity: 'ERROR' }, 'postgres');
            expect([division?.gqlStatus, division?.message]).toEqual(['22012', 'DIVISION_BY_ZERO']);
            expect(failed({ errcode: 2067, message: null }, 'sqlite')?.gqlStatus).toEqual('22N79');
            expect(failed(Object.assign(Object.create(null), { errorNum: 1476 }), 'oracle')?.gqlStatus).toEqual('22012');
        });
    });

    describe("a store's own error that failures.native names", () => {
        it('is raised with its code, and the error code the entry gives, by its code and not its words', () => {
            const division = failed(postgres('division by zero', '22012'), 'postgres')!;
            expect([division.gqlStatus, division.gqlCauses, division.neo4jCode, division.message]).toEqual([
                '22012',
                ['22N28'],
                'Neo.ClientError.Statement.ArithmeticError',
                'division by zero'
            ]);
            const regex = failed(oracle('ORA-12726: unmatched bracket in regular expression', 12726), 'oracle')!;
            expect([regex.gqlStatus, regex.neo4jCode]).toEqual(['22000', 'Neo.ClientError.Statement.SemanticError']);
            // Postgres's 22008 is a date's text past its range only by its words: a timestamp past its range is none.
            const day = failed(postgres('date/time field value out of range: "2021-02-30"', '22008'), 'postgres')!;
            expect(day.neo4jCode).toEqual('Neo.ClientError.Statement.SyntaxError');
            expect(failed(postgres('timestamp out of range', '22008'), 'postgres')).toBeUndefined();
            // A store's number is none of another's.
            expect(failed(postgres('division by zero', '22012'), 'oracle')).toBeUndefined();
        });

        it('is read in a cause too, after a code a cause carries', () => {
            const coded = new Error(CODED);
            expect(failed(Object.assign(postgres('division by zero', '22012'), { cause: coded }), 'postgres')?.gqlStatus).toEqual('25N13');
            const unique = failed(Object.assign(new Error('while writing'), { cause: sqlite('UNIQUE constraint failed: t.k', 2067) }), 'sqlite')!;
            expect([unique.gqlStatus, unique.gqlCauses]).toEqual(['22N79', ['22N80']]);
        });

        it("is SQLite's by its result code alone, never a result code's name a message quotes", () => {
            expect(SQLITE_RESULT_CODES.SQLITE_CONSTRAINT_UNIQUE).toEqual(2067);
            // A host function's message that quotes the name, as a value of the user's may, with SQLite's own code.
            const quoted = sqlite("drivine_x: not a number: 'a [SQLITE_CONSTRAINT_UNIQUE]'", 1);
            expect(failed(quoted, 'sqlite')).toBeUndefined();
            expect(failed(new Error("drivine_x: not a number: 'a [SQLITE_CONSTRAINT_UNIQUE]'"), 'sqlite')).toBeUndefined();
            // Nor a driver's nested error that a value fakes, after a function's name.
            const nested = sqlite(
                "[SQLITE_ERROR] SQL error or missing database (drivine_x: 'a (org.sqlite.SQLiteException: [SQLITE_CONSTRAINT_UNIQUE]')",
                1
            );
            expect(failed(nested, 'sqlite')).toBeUndefined();
            expect(failed(new Error('drivine_x: (…SQLiteException: [SQLITE_CONSTRAINT_UNIQUE] A UNIQUE constraint failed'), 'sqlite')).toBeUndefined();
            // A primary key's, 1555, is none of them either: failures.native names UNIQUE's alone.
            expect(failed(sqlite('UNIQUE constraint failed: t.id', 1555), 'sqlite')).toBeUndefined();
        });
    });

    describe('the GQL status a DrivineError carries', () => {
        it("is a fail-channel failure's, kept as a persistence manager wraps it", () => {
            const raised = failed(new Error('ERROR: 22G03>22N01|a key is a text'), 'postgres')!;
            const wrapped = DrivineError.withRootCause(raised);
            expect([wrapped.gqlStatus, wrapped.gqlCauses, wrapped.neo4jCode, wrapped.message]).toEqual([
                '22G03',
                ['22N01'],
                'Neo.ClientError.Statement.TypeError',
                'a key is a text'
            ]);
            expect(new DrivineError('again', wrapped).gqlStatus).toEqual('22G03');
        });

        it("is the Neo4j driver's, its GQLSTATE, its causes in order and its code", () => {
            const beneath = new GQLError('the cause', '22N01', 'error: data exception - invalid type');
            const top = new GQLError('the first cause', '22N38', 'error: data exception', undefined, beneath);
            const neo4j = new Neo4jError(
                'Type mismatch',
                'Neo.ClientError.Statement.TypeError',
                '22G03',
                'error: data exception - invalid value type',
                undefined,
                top
            );
            const wrapped = DrivineError.withRootCause(neo4j);
            expect([wrapped.gqlStatus, wrapped.gqlCauses, wrapped.neo4jCode]).toEqual([
                '22G03',
                ['22N38', '22N01'],
                'Neo.ClientError.Statement.TypeError'
            ]);
            expect(wrapped.cause).toBe(neo4j);
        });

        it("takes the driver's causes only down to the first that is no GQL error, and no code that is no text", () => {
            const deeper = new GQLError('below a plain error', '22N01', 'error: data exception - invalid type');
            const plain = Object.assign(new Error('not a GQL error'), { cause: deeper });
            const top = new GQLError('the first cause', '22N38', 'error: data exception', undefined, plain);
            const neo4j = new Neo4jError('Type mismatch', 'Neo.ClientError.Statement.TypeError', '22G03', 'x', undefined, top);
            expect(DrivineError.withRootCause(neo4j).gqlCauses).toEqual(['22N38']);
            const uncoded = Object.assign(new Error('no code'), { name: 'Neo4jError', gqlStatus: '50N42', code: 7 });
            expect(DrivineError.withRootCause(uncoded).neo4jCode).toBeNull();
        });

        it("is whatever the driver gives Memgraph's failure, and none for an error that is no driver's, as FalkorDB's", () => {
            const memgraph = new Neo4jError(
                'Unique constraint violation',
                'Memgraph.ClientError.MemgraphError.MemgraphError',
                '50N42',
                'error: general processing exception - unexpected error'
            );
            const wrapped = DrivineError.withRootCause(memgraph);
            expect([wrapped.gqlStatus, wrapped.gqlCauses, wrapped.neo4jCode]).toEqual([
                '50N42',
                [],
                'Memgraph.ClientError.MemgraphError.MemgraphError'
            ]);
            // Never a code read from a graph engine's words.
            const falkor = DrivineError.withRootCause(new Error('22G03>22N01|Type mismatch: expected Integer'));
            expect([falkor.gqlStatus, falkor.gqlCauses, falkor.neo4jCode]).toEqual([null, [], null]);
            expect(new DrivineError('no cause').cause).toBeUndefined();
            expect('cause' in new DrivineError('no cause')).toBe(false);
        });
    });
});

describe("a connection's failure of a statement compiled from Cypher", () => {
    afterEach(() => jest.restoreAllMocks());

    it("is Neo4j's failure on Postgres, and a SQL statement's is the store's as it was", async () => {
        const store = postgres('invalid input syntax for type integer: "22012>22N28|/ by zero"', '22P02');
        const client = { query: async () => Promise.reject(store), release: jest.fn() } as unknown as PoolClient;
        const connection = new PostgresConnection(client, new PostgresResultMapper(), 'g');
        const compiled = await connection
            .query(new QuerySpecification({ text: 'RETURN 1 / $z', language: 'CYPHER' }).bind({ z: 0 }))
            .catch((e) => e);
        expect([compiled.gqlStatus, compiled.neo4jCode, compiled.message, compiled.rootCause]).toEqual([
            '22012',
            'Neo.ClientError.Statement.ArithmeticError',
            '/ by zero',
            store
        ]);
        await expect(connection.query(new QuerySpecification('SELECT 1'))).rejects.toBe(store);
    });

    it("is Neo4j's failure on Oracle, and a SQL statement's is the store's as it was", async () => {
        jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue([]);
        const store = oracle('ORA-20000: G1001|A node is deleted that still has relationships.\nORA-06512: at line 45', 20000);
        const session = {
            execute: jest.fn(async (sql: string) =>
                sql.startsWith('SELECT ') && sql.includes('(') && !sql.includes('DECLARE')
                    ? Promise.resolve({ rows: [[1]] })
                    : Promise.reject(store)
            )
        };
        const connection = new OracleConnection(session as any, new PostgresResultMapper(), 'o', `fc_${Date.now()}`);
        const compiled = await connection
            .query(new QuerySpecification({ text: 'MATCH (n:T) DETACH DELETE n', language: 'CYPHER' }))
            .catch((e) => e);
        expect([compiled.gqlStatus, compiled.gqlCauses, compiled.neo4jCode, compiled.rootCause]).toEqual([
            'G1001',
            [],
            'Neo.ClientError.Schema.ConstraintValidationFailed',
            store
        ]);
        await expect(connection.query(new QuerySpecification('DELETE FROM t'))).rejects.toBe(store);
    });
});
