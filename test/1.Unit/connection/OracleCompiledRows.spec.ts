import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { OracleConnection } from '@/connection/oracle/OracleConnection';
import { OracleResultMapper } from '@/connection/oracle/OracleResultMapper';
import { QuerySpecification } from '@/query/QuerySpecification';
import { CompiledSpecification } from '@/cypher/CompiledSpecification';
import { CompiledRows } from '@/cypher/CompiledCypher';
import { compiledAs } from '../../CompiledAs';

/** A session whose every statement gives `result`, as node-oracledb gives it. */
function session(result: unknown): { execute: jest.Mock } {
    return { execute: jest.fn(async () => Promise.resolve(result)) };
}

const connection = (it: { execute: jest.Mock }): OracleConnection =>
    new OracleConnection(it as any, new OracleResultMapper(), 'oracle.1', `rows_${Date.now()}`, 'db|me');

/** A PL/SQL block, compiled already, whose rows come back in the shape `rows`. */
const block = (rows: CompiledRows): CompiledSpecification<unknown> => ({
    spec: new QuerySpecification({ text: 'BEGIN NULL; END;', language: 'SQL' }),
    setup: [],
    rows,
    nonFinite: false
});

/**
 * An implicit result of the shared compiler with `oracleRowsAsText`: one row, its column `rows:json` the rows as JSON
 * text, a CLOB read as text.
 */
const ONE = { implicitResults: [[{ 'rows:json': '[1, {"a": [2, "x"]}, null]' }]] };

/** An implicit result of the shared compiler otherwise: a row for each, in a JSON column `result`, which Oracle names `RESULT`. */
const EACH = { implicitResults: [[{ RESULT: 1 }, { RESULT: { a: [2, 'x'] } }, { RESULT: null }]] };

/**
 * Which rows a compiled write's implicit result gives, by the shape the compiler says it has, and never by a column's
 * name (liberation-data/drivine#673).
 */
describe('The rows of a compiled Oracle write', () => {
    // What the catalog lists of the graph's labelled indexes is read apart (see OracleIndexedProperties): none here.
    beforeEach(() => jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue([]));
    afterEach(() => jest.restoreAllMocks());

    it("should read 'one' as the items of the one row's rows:json", async () => {
        expect(await compiledAs(connection(session(ONE)), block('one'))).toEqual([1, { a: [2, 'x'] }, null]);
    });

    it("should read 'each' as a row for each row of the implicit result, its RESULT's value", async () => {
        expect(await compiledAs(connection(session(EACH)), block('each'))).toEqual([1, { a: [2, 'x'] }, null]);
    });

    it("should read 'each' with one row, and with none", async () => {
        expect(
            await compiledAs(connection(session({ implicitResults: [[{ RESULT: { n: 1 } }]] })), block('each'))
        ).toEqual([{ n: 1 }]);
        expect(await compiledAs(connection(session({ implicitResults: [[]] })), block('each'))).toEqual([]);
        expect(await compiledAs(connection(session({})), block('each'))).toEqual([]);
    });

    it('should not pick the shape by the name of a column', async () => {
        // A RESULT column read as 'one' has no rows, and a rows:json column read as 'each' is one row: its array.
        expect(await compiledAs(connection(session(EACH)), block('one'))).toEqual([]);
        expect(await compiledAs(connection(session(ONE)), block('each'))).toEqual([[1, { a: [2, 'x'] }, null]]);
    });

    it.each(['one', 'each'] as const)(
        "should read a compiled read's rows from their extended JSON text, said to be '%s' (#737)",
        async (rows) => {
            const read = {
                rows: [
                    { RESULT: '1' },
                    { RESULT: '{"a":2}' },
                    { RESULT: '9007199254740993' },
                    { RESULT: '{"$numberDouble":2.5}' },
                    { RESULT: '[{"$numberDouble":"Nan"}]' },
                    { RESULT: '"9007199254740993"' },
                    { RESULT: null }
                ]
            };
            expect(await compiledAs(connection(session(read)), block(rows))).toEqual([
                1,
                { a: 2 },
                BigInt('9007199254740993'),
                2.5,
                [NaN],
                '9007199254740993',
                null
            ]);
        }
    );

    it("should keep a compiled statement out of the driver's cache, as a Cypher statement is", async () => {
        const it = session(EACH);
        await compiledAs(connection(it), block('each'));
        expect(it.execute.mock.calls[0][2].keepInStmtCache).toBe(false);
    });

    it("should read a Cypher write compiled by the shared compiler as 'one', its rows as text", async () => {
        const it = session(ONE);
        const rows = await connection(it).query(
            new QuerySpecification({ text: 'CREATE (n:T) RETURN n.x AS x', language: 'CYPHER' })
        );
        expect(it.execute.mock.calls.at(-1)[0]).toContain('AS "rows:json"');
        expect(rows).toEqual([1, { a: [2, 'x'] }, null]);
    });

    it("should read a float, NaN and the infinities of Oracle's extended JSON in a write's rows, at any depth", async () => {
        const floats = {
            implicitResults: [
                [
                    {
                        'rows:json':
                            '[{"$numberDouble": 2}, [{"$numberDouble": 2.5}, {"$numberDouble": "Nan"}], ' +
                            '{"k": {"$numberDouble": "Inf"}, "l": {"$numberDouble": "-Inf"}}, ' +
                            '{"$numberDouble": "x"}, {"$numberDouble": "constructor"}, {"$numberDouble": 1, "y": 2}, "2026-01-02T03:04:05.123Z"]'
                    }
                ]
            ]
        };
        const rows = await compiledAs(connection(session(floats)), block('one'));
        expect(rows).toEqual([
            2,
            [2.5, NaN],
            { k: Infinity, l: -Infinity },
            { $numberDouble: 'x' },
            { $numberDouble: 'constructor' },
            { $numberDouble: 1, y: 2 },
            '2026-01-02T03:04:05.123Z'
        ]);
    });

    it("should hand back a SQL block's implicit result as it is, whatever its columns are named", async () => {
        const sql = new QuerySpecification('BEGIN NULL; END;');
        expect(await connection(session(ONE)).query(sql)).toEqual([[1, { a: [2, 'x'] }, null]]);
        expect(await connection(session(EACH)).query(sql)).toEqual([1, { a: [2, 'x'] }, null]);
    });
});

/**
 * The object manager's own statements' rows on Oracle, a JSON column the driver hands over parsed: read in the store
 * layout, as on Postgres and SQLite, so a load gives a date back as its text and a key that begins with `$` as it was.
 */
describe("The object manager's own rows on Oracle", () => {
    const own = (text: string): QuerySpecification<unknown> => new QuerySpecification(text).exactIntegers();
    const tag = { $t: 'datetime', v: '2026-11-02T10:30:00.123Z', s: '10000020261102103000123000000064800' };

    it('should read a tag as its text and an escaped key as it was, in a row and in an implicit result', async () => {
        const props = { at: tag, $$k: { $$j: [tag, -0, 2.5] }, n: 1, s: '$5' };
        const read = {
            at: '2026-11-02T10:30:00.123Z',
            $k: { $j: ['2026-11-02T10:30:00.123Z', -0, 2.5] },
            n: 1,
            s: '$5'
        };
        expect(
            await connection(session({ rows: [{ result: { props, labels: ['T'] } }] })).query(own('SELECT 1'))
        ).toEqual([{ props: read, labels: ['T'] }]);
        const [row] = (await connection(session({ rows: [{ result: { props } }] })).query(own('SELECT 1'))) as any[];
        expect(Object.is(row.props.$k.$j[1], -0)).toBe(true);
        expect(
            await connection(session({ implicitResults: [[{ 'result:json': JSON.stringify({ props }) }]] })).query(
                own('BEGIN NULL; END;')
            )
        ).toEqual([{ props: { ...read, $k: { $j: ['2026-11-02T10:30:00.123Z', 0, 2.5] } } }]);
    });

    it('should read a <name>:json column of a row from its extended JSON text, as the held properties are', async () => {
        const text = `{"at":${JSON.stringify(
            tag
        )},"f":{"$numberDouble":2},"d":{"$numberDouble":2.5},"x":{"$numberDouble":"Nan"},"big":9007199254740993,"$$k":{"$$numberDouble":1},"n":2}`;
        const [held] = (await connection(session({ rows: [{ 'props:json': text }] })).query(own('SELECT 1'))) as any[];
        // A whole number past 2^53 keeps its digits as a bigint, the precision #908 lost when the driver decoded it.
        expect(held).toEqual({
            at: '2026-11-02T10:30:00.123Z',
            f: 2,
            d: 2.5,
            x: NaN,
            big: BigInt('9007199254740993'),
            $k: { $numberDouble: 1 },
            n: 2
        });
        expect(await connection(session({ rows: [{ 'props:json': null }] })).query(own('SELECT 1'))).toEqual([null]);
    });

    it('should name a <name>:json column <name>, beside a column read as the object the driver gives', async () => {
        // Two columns, so the row is kept as a record: the :json one named without its suffix, the other read as it is.
        const rows = [{ 'props:json': '{"big":9007199254740993}', labels: ['T'] }];
        expect(await connection(session({ rows })).query(own('SELECT 1'))).toEqual([
            { props: { big: BigInt('9007199254740993') }, labels: ['T'] }
        ]);
    });

    it("should hand back a user's own SQL as the driver gives it", async () => {
        const rows = [{ result: { at: tag, $$k: 1 } }];
        expect(await connection(session({ rows })).query(new QuerySpecification('SELECT 1'))).toEqual([
            { at: tag, $$k: 1 }
        ]);
    });
});
