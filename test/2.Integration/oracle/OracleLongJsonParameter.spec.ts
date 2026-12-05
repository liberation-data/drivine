import { Connection, DatabaseRegistry, QuerySpecification } from '@liberation-data/drivine';
import * as oracledb from 'oracledb';
import { OracleSpecCompiler } from '@/connection/oracle/OracleSpecCompiler';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { describeOnOracle } from '../support/Oracle';

jest.setTimeout(300_000);

/** A JSON text, and how many numbers it holds and their sum. */
interface Sample {
    text: string;
    count: number;
    sum: number;
}

/**
 * The compact JSON text of a list of numbers, 0, 1, …, exactly `bytes` bytes long: the last number is written longer,
 * with digits added to it, to make up the length, so the text is the one the host writes for the list itself, with no
 * space in it (`JSON.stringify`), and a list given as a list binds a text of exactly `bytes` bytes too.
 */
function numbersText(bytes: number): Sample {
    const items: string[] = [];
    let length = 2;
    while (length + String(items.length).length + (items.length ? 1 : 0) <= bytes) {
        length += String(items.length).length + (items.length ? 1 : 0);
        items.push(String(items.length));
    }
    const count = items.length;
    const last = Number(items[count - 1]);
    items[count - 1] += '7'.repeat(bytes - length);
    const longer = Number(items[count - 1]);
    const text = `[${items.join(',')}]`;
    return { text, count, sum: (count * (count - 1)) / 2 - last + longer };
}

/**
 * The extended JSON text of a map holding a list of `count` doubles, 0.5, 1.5, …, padded with spaces to exactly `bytes`
 * bytes, as a literal holding doubles is written for `JSON(:p EXTENDED)`.
 */
function doublesText(bytes: number): Sample {
    const items: string[] = [];
    const item = (i: number): string => `{"$numberDouble":${i}.5}`;
    let length = '{"xs":[]}'.length;
    while (length + item(items.length).length + 1 <= bytes) {
        length += item(items.length).length + (items.length ? 1 : 0);
        items.push(item(items.length));
    }
    const text = `{"xs":[${items.join(',')}]`;
    const padded = `${text}${' '.repeat(bytes - text.length - 1)}}`;
    const count = items.length;
    return { text: padded, count, sum: (count * (count - 1)) / 2 + count * 0.5 };
}

const SIZES = [4_000, 4_001, 32_767, 32_768, 100 * 1024, 1024 * 1024];

/** The longest text a PL/SQL `VARCHAR2` holds: past it, the host binds a text as a CLOB (OracleSpecCompiler). */
const MAX_STRING = 32_767;

/**
 * The one text `spec`'s SQL binds, as the host binds it (OracleSpecCompiler): a list or map as its JSON text, as a CLOB
 * past {@link MAX_STRING} bytes. So a case can check that the text it binds is the length it claims, on the side of
 * 32,767 bytes it claims, and is bound as a CLOB just where it is past it.
 */
function boundText(spec: QuerySpecification<any>, bytes: number): void {
    const binds: any[] = Object.values(new OracleSpecCompiler(spec.finalizedCopy('SQL')).compile().parameters);
    expect(binds).toHaveLength(1);
    const [bind] = binds;
    const clob = bind !== null && typeof bind === 'object' && bind.type === oracledb.CLOB;
    const text: string = clob ? bind.val : bind;
    expect(typeof text).toBe('string');
    expect(Buffer.byteLength(text, 'utf8')).toBe(bytes);
    expect(clob).toBe(bytes > MAX_STRING);
}

/**
 * A statement that reads a long JSON text bound as a parameter, as the shared compiler will bind a large list or map
 * literal (`_cyl_<n>`, read as `JSON(:p)`, or `JSON(:p EXTENDED)` where it holds doubles): the text binds and is read
 * whole on a statement that only reads, at each size around a `VARCHAR2`'s limits, in SQL (4,000 bytes) and PL/SQL
 * (32,767), and well past them. The compiler is to bind such literals, not write them into the SQL, so that batches of
 * one shape share one cursor (liberation-data/drivine4j#955); a text past 32,767 bytes binds only as a CLOB.
 */
describeOnOracle('a JSON text parameter past 32 KB read on Oracle', () => {
    let connection: Connection;
    /** The rows of `text` bound with `parameters`, once the one text it binds is checked to be `bytes` bytes long. */
    const sql = async (text: string, parameters: Record<string, any>, bytes: number): Promise<any[]> => {
        const spec = new QuerySpecification(text).bind(parameters);
        boundText(spec, bytes);
        return connection.query(spec);
    };

    beforeAll(async () => {
        DatabaseRegistry.buildOrResolveFromEnv('ORACLE');
        connection = await DatabaseRegistry.getInstance().connectionProvider('ORACLE')!.connect();
    });

    afterAll(async () => {
        await connection.release();
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
    });

    it.each(SIZES)('reads a list of numbers %i bytes long with JSON(:p)', async (bytes) => {
        const { text, count, sum }: Sample = numbersText(bytes);
        expect(Buffer.byteLength(text, 'utf8')).toBe(bytes);
        const rows = await sql(
            `SELECT COUNT(*) AS "n", SUM(v) AS "s" FROM JSON_TABLE(JSON($p), '$[*]' COLUMNS (v NUMBER PATH '$'))`,
            { p: text },
            bytes
        );
        expect(rows).toEqual([{ n: count, s: sum }]);
    });

    it.each(SIZES)('reads a map of doubles %i bytes long with JSON(:p EXTENDED)', async (bytes) => {
        const { text, count, sum }: Sample = doublesText(bytes);
        expect(Buffer.byteLength(text, 'utf8')).toBe(bytes);
        const rows = await sql(
            `SELECT COUNT(*) AS "n", SUM(v) AS "s", COUNT(CASE WHEN t = 'double' THEN 1 END) AS "d"
             FROM JSON_TABLE(JSON($p EXTENDED), '$.xs[*]'
                 COLUMNS (v BINARY_DOUBLE PATH '$', t VARCHAR2(20) PATH '$.type()'))`,
            { p: text },
            bytes
        );
        expect(rows).toEqual([{ n: count, s: sum, d: count }]);
    });

    it.each(SIZES)('reads back a text %i bytes long whole from JSON(:p)', async (bytes) => {
        // A text of multibyte characters: its length in bytes, not characters, is what a VARCHAR2 is short of.
        const chars = Math.floor((bytes - 2) / 3);
        const value = 'é'.repeat(Math.floor(chars / 2)) + 'x'.repeat(bytes - 2 - Math.floor(chars / 2) * 2);
        const text = JSON.stringify(value);
        expect(Buffer.byteLength(text, 'utf8')).toBe(bytes);
        const rows = await sql(`SELECT JSON_VALUE(JSON($p), '$' RETURNING CLOB) AS "v" FROM DUAL`, { p: text }, bytes);
        // A row of one column is its value. Compared so, as a failure would print a megabyte.
        expect(rows).toHaveLength(1);
        expect(String(rows[0]).length).toBe(value.length);
        expect(rows[0] === value).toBe(true);
    });

    it.each(SIZES)('reads a list parameter %i bytes long given as a list', async (bytes) => {
        // A list the caller gives, not its text: the host writes its compact JSON text, the same length.
        const { text, count, sum }: Sample = numbersText(bytes);
        const list: number[] = JSON.parse(text);
        expect(list).toHaveLength(count);
        const rows = await sql(
            `SELECT COUNT(*) AS "n", SUM(v) AS "s" FROM JSON_TABLE(JSON($p), '$[*]' COLUMNS (v NUMBER PATH '$'))`,
            { p: list },
            bytes
        );
        expect(rows).toEqual([{ n: count, s: sum }]);
    });

    it.each(SIZES)('reads a list parameter %i bytes long in Cypher', async (bytes) => {
        const { text, count, sum }: Sample = numbersText(bytes);
        const list: number[] = JSON.parse(text);
        const cypher = 'UNWIND $xs AS x RETURN {n: count(x), s: sum(x)}';
        // The list binds as the compiled SQL binds it, as its compact JSON text: compiled here, as the host compiles it.
        const compiled = new SharedCypherCompiler('oracle', { name: 'drivine_long_json' }).compile(cypher, {
            xs: list
        });
        boundText(new QuerySpecification(compiled.sql).bind(compiled.parameters), bytes);
        const rows = await connection.query(
            new QuerySpecification({ text: cypher, language: 'CYPHER' }).bind({ xs: list })
        );
        expect(rows).toEqual([{ n: count, s: sum }]);
    });
});
