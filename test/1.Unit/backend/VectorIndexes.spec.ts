import { PoolClient } from 'pg';
import {
    CatalogQuery,
    exactSize,
    ORACLE_CATALOG_MADE,
    oracleVectorIndexRecords,
    POSTGRES_CATALOG_MADE,
    postgresVectorIndexRecords,
    readOracleVectorIndexes,
    readPostgresVectorIndexes,
    recordOf,
    searchesVectors,
    VECTOR_INDEXES_SAVEPOINT,
    VectorIndexes,
    vectorIndexesOf,
    VectorIndexRow,
    wholeSize
} from '@/backend/sql/VectorIndexes';
import { sideTable, vectorIndexRecords } from '@/backend/sqlite/SqliteVectorIndexes';
import { OracleIndexedProperties } from '@/backend/oracle/OracleIndexedProperties';
import { OracleConnection } from '@/connection/oracle/OracleConnection';
import { OracleResultMapper } from '@/connection/oracle/OracleResultMapper';
import { PostgresConnection } from '@/connection/postgres/PostgresConnection';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { DrivineLogger } from '@/logger/DrivineLogger';
import { QuerySpecification } from '@/query/QuerySpecification';

const SEARCH =
    "CALL db.index.vector.queryNodes('chunk_cos', 2, [1.0, 0.0, 0.0]) YIELD node, score RETURN node.id, score";

/**
 * A record as every store reads it, raw, of the label `label`, its details their JSON text: drivine4j's
 * VectorIndexesTest's `record`.
 */
const record = (
    label: string | null,
    {
        name = null,
        aliases,
        dimensions = '3',
        similarity = 'COSINE',
        properties = '["embedding"]',
        table = null
    }: {
        name?: string | null;
        aliases?: string[];
        dimensions?: string | number | null;
        similarity?: string | null;
        properties?: string | null;
        table?: string | null;
    } = {}
): VectorIndexRow => ({
    name,
    label,
    properties,
    details: JSON.stringify({ dimensions, similarity, ...(aliases ? { aliases } : {}) }),
    table
});

const of = (rows: VectorIndexRow[], graph = 'g'): VectorIndexes => vectorIndexesOf(rows.map(recordOf), graph);
const names = (found: VectorIndexes): string[] =>
    found.indexes.map((it) => it.name ?? `${it.label}_${it.property}_vector`);
/** Which record's label each name is given for. */
const labels = (found: VectorIndexes): Record<string, string> =>
    Object.fromEntries(found.indexes.map((it) => [it.name ?? `${it.label}_${it.property}_vector`, it.label]));

/**
 * The vector indexes a graph's catalog records, as each SQL store gives them to the compiler (liberation-data/drivine#980,
 * drivine4j#1013): the rules of names every store shares, from rows as a store reads them. Ported from drivine4j's
 * VectorIndexesTest.
 */
describe("A SQL graph's vector indexes, for compiled queryNodes", () => {
    afterEach(() => jest.restoreAllMocks());

    describe('the rules of names', () => {
        it('reads a statement only where it names the procedure, in any case', () => {
            expect(searchesVectors("CALL db.index.vector.queryNodes('i', 2, $v) YIELD node RETURN node")).toBe(true);
            expect(searchesVectors('call DB.INDEX.VECTOR.QUERYNODES($i, 2, $v)')).toBe(true);
            expect(searchesVectors('MATCH (n) RETURN n')).toBe(false);
        });

        it('gives a record its own name and each alias, its size, measure, label and property', () => {
            expect(
                of([record('Chunk', { name: 'chunk_api', aliases: ['chunk_cos'], similarity: 'EUCLIDEAN' })])
            ).toEqual({
                indexes: [
                    {
                        name: 'chunk_api',
                        label: 'Chunk',
                        property: 'embedding',
                        dimensions: 3,
                        similarity: 'EUCLIDEAN'
                    },
                    {
                        name: 'chunk_cos',
                        label: 'Chunk',
                        property: 'embedding',
                        dimensions: 3,
                        similarity: 'EUCLIDEAN'
                    }
                ],
                tables: {}
            });
        });

        it('gives a record of no name, or a blank one, by its default name, and one of no similarity measures by cosine', () => {
            const found = of([
                record('Chunk'),
                record('Blank', { name: ' ' }),
                record('Plain', { name: 'plain_vec', similarity: null })
            ]);
            expect(names(found)).toEqual(['Chunk_embedding_vector', 'Blank_embedding_vector', 'plain_vec']);
            expect(found.indexes[0].name).toBeUndefined();
            expect(found.indexes[2].similarity).toEqual('COSINE');
        });

        it('reads a size as a whole number, written as a number or its text', () => {
            expect(wholeSize('8')).toBe(8);
            expect(wholeSize(' 8 ')).toBe(8);
            expect(wholeSize('8.0')).toBe(8);
            expect(wholeSize(8)).toBe(8);
            expect(wholeSize(BigInt(8))).toBe(8);
            expect(wholeSize('8.5')).toBeUndefined();
            expect(wholeSize(8.5)).toBeUndefined();
            expect(wholeSize('eight')).toBeUndefined();
            expect(wholeSize('0x10')).toBeUndefined();
            expect(wholeSize('')).toBeUndefined();
            expect(wholeSize(null)).toBeUndefined();
            expect(wholeSize('2147483648')).toBeUndefined();
            expect(wholeSize('-2147483648')).toBe(-2147483648);
            expect(wholeSize('8E0')).toBe(8);
            expect(wholeSize('.8E1')).toBe(8);
            expect(wholeSize('8.0000000000000000001')).toBeUndefined();
            expect(wholeSize('1E1000000000')).toBeUndefined();
            expect(wholeSize('0E1000000000')).toBe(0);
            expect(of([record('Chunk', { dimensions: '8.0' })]).indexes.map((it) => it.dimensions)).toEqual([8]);
        });

        it("gives a name once, a record's own before another's alias of it, whichever the catalog reads first", () => {
            // The record read first also answers to the second's own name.
            const found = of([
                record('First', { name: 'first_vec', aliases: ['second_vec'], table: 't1' }),
                record('Second', { name: 'second_vec', table: 't2' })
            ]);
            expect(names(found)).toEqual(['first_vec', 'second_vec']);
            expect(labels(found)).toEqual({ first_vec: 'First', second_vec: 'Second' });
            expect(found.tables).toEqual({ first_vec: 't1', second_vec: 't2' });
        });

        it('gives an alias two records carry for the record the catalog reads first, with its side table', () => {
            const found = of([
                record('First', { name: 'first_vec', aliases: ['shared'], table: 't1' }),
                record('Second', { name: 'second_vec', aliases: ['shared'], table: 't2' })
            ]);
            expect([...names(found)].sort()).toEqual(['first_vec', 'second_vec', 'shared']);
            expect(labels(found).shared).toEqual('First');
            expect(found.tables.shared).toEqual('t1');
        });

        it("leaves out an alias of no text or only whitespace, and gives the record's others", () => {
            expect(names(of([record('Chunk', { name: 'chunk_vec', aliases: ['  ', '', 'ok_alias'] })]))).toEqual([
                'chunk_vec',
                'ok_alias'
            ]);
        });

        it("leaves out a record the compiler can't take, which still holds its name, so another's alias of it isn't given", () => {
            const found = of([
                record('Dot', { name: 'dot_vec', similarity: 'DOT' }),
                record('Zero', { name: 'zero_vec', dimensions: '0' }),
                record('Unsized', { dimensions: null }),
                record('Half', { name: 'half_vec', dimensions: '2.5' }),
                record('Pair', { name: 'pair_vec', properties: '["a", "b"]' }),
                record('Left', { similarity: 'DOT' }),
                record('Good', {
                    name: 'good_vec',
                    aliases: [
                        'dot_vec',
                        'zero_vec',
                        'Unsized_embedding_vector',
                        'half_vec',
                        'pair_vec',
                        'Left_embedding_vector',
                        'free'
                    ]
                })
            ]);
            expect(names(found)).toEqual(['good_vec', 'free']);
        });

        it('gives a record of no label or property and no name no name to hold, so its alias is given', () => {
            const found = of([
                record(null, { properties: null }),
                record('Good', { name: 'good_vec', aliases: ['null_embedding_vector'] })
            ]);
            expect(names(found)).toEqual(['good_vec', 'null_embedding_vector']);
        });

        it("reads aliases that aren't a list, properties that aren't JSON, and details that aren't a JSON object as none", () => {
            const found = of([
                { name: 'a_vec', label: 'A', properties: '["embedding"]', details: '{"dimensions":3,"aliases":"a2"}' },
                { name: 'b_vec', label: 'B', properties: 'embedding', details: '{"dimensions":3}' },
                { name: 'c_vec', label: 'C', properties: '["embedding"]', details: 'not json' },
                { name: 'd_vec', label: 'D', properties: '["embedding"]', details: '[3]' },
                { name: 'e_vec', label: 'E', properties: '["embedding"]', details: null }
            ]);
            expect(names(found)).toEqual(['a_vec']);
        });

        it('reads a list or a map a driver has read already as its text', () => {
            expect(
                names(
                    of([
                        {
                            name: 'a_vec',
                            label: 'A',
                            properties: ['embedding'],
                            details: { dimensions: 3, aliases: ['a2'] }
                        }
                    ])
                )
            ).toEqual(['a_vec', 'a2']);
        });

        it("warns of a similarity Drivine doesn't know once for each graph, index and similarity", () => {
            const warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            const graph = `warned${Date.now()}`;
            for (let i = 0; i < 3; i++) {
                of(
                    [record('Dot', { name: 'dot_vec', similarity: 'DOT' }), record('Good', { name: 'good_vec' })],
                    graph
                );
            }
            const warnings = (): string[] =>
                warn.mock.calls.map(([it]) => String(it)).filter((it) => it.includes('dot_vec'));
            expect(warnings()).toEqual([
                `The vector index dot_vec of graph '${graph}' measures by 'DOT', which isn't a similarity Drivine ` +
                    `knows, so it isn't searched.`
            ]);
            of([record('Dot', { name: 'dot_vec', similarity: 'MANHATTAN' })], graph);
            expect(warnings().length).toBe(2);
            of(
                [
                    {
                        name: 'dot_vec',
                        label: 'Dot',
                        properties: '["e"]',
                        details: '{"dimensions":3,"similarity":["COSINE"]}'
                    }
                ],
                graph
            );
            expect(warnings()[2]).toContain(`measures by '["COSINE"]', which isn't a similarity Drivine knows`);
        });
    });

    /**
     * Every store reads a record's details raw, as their JSON text: Postgres `details::text`, Oracle JSON_SERIALIZE of
     * its native JSON, SQLite the text it holds. So each reads them here, by one set of rules, and a value of a kind other
     * than the one asked for is read alike on all three: no store's JSON function reads it its own way.
     */
    describe('the details, read raw on every store', () => {
        /** The index the record of `details` gives, of the label `Chunk`, named `chunk_vec`: undefined where it is left out. */
        const given = (details: string): VectorIndexes['indexes'] =>
            of([{ name: 'chunk_vec', label: 'Chunk', properties: '["embedding"]', details }], `raw${Date.now()}`)
                .indexes;
        const measured = (details: string): string | undefined => {
            const [index] = given(details);
            return index?.similarity;
        };
        beforeEach(() => jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined));

        it.each([
            ['not there', '{"dimensions":3}', 'COSINE'],
            ['null', '{"dimensions":3,"similarity":null}', 'COSINE'],
            ['COSINE', '{"dimensions":3,"similarity":"COSINE"}', 'COSINE'],
            ['EUCLIDEAN', '{"dimensions":3,"similarity":"EUCLIDEAN"}', 'EUCLIDEAN'],
            ['cosine, matched exactly', '{"dimensions":3,"similarity":"cosine"}', undefined],
            ['a name Drivine does not know', '{"dimensions":3,"similarity":"DOT"}', undefined],
            ['a list', '{"dimensions":3,"similarity":["COSINE"]}', undefined],
            ['a map', '{"dimensions":3,"similarity":{"name":"COSINE"}}', undefined],
            ['a number', '{"dimensions":3,"similarity":1}', undefined],
            ['a boolean', '{"dimensions":3,"similarity":true}', undefined]
        ])('reads a similarity that is %s as the same measure, or none', (_, details, similarity) => {
            expect(measured(details)).toEqual(similarity);
        });

        it('leaves out a record whose similarity is not a name, which still holds its name', () => {
            const found = of(
                [
                    {
                        name: 'list_vec',
                        label: 'L',
                        properties: '["e"]',
                        details: '{"dimensions":3,"similarity":["COSINE"]}'
                    },
                    {
                        name: 'good_vec',
                        label: 'G',
                        properties: '["e"]',
                        details: '{"dimensions":3,"aliases":["list_vec","g2"]}'
                    }
                ],
                `held${Date.now()}`
            );
            expect(names(found)).toEqual(['good_vec', 'g2']);
        });

        it.each([
            ['3', '{"dimensions":3}', 3],
            ['"3"', '{"dimensions":"3"}', 3],
            ['3.0', '{"dimensions":3.0}', 3],
            ['1.5', '{"dimensions":1.5}', undefined],
            ['"1.5"', '{"dimensions":"1.5"}', undefined],
            ['true', '{"dimensions":true}', undefined],
            ['[3]', '{"dimensions":[3]}', undefined],
            // As Postgres's details::text and Oracle's JSON_SERIALIZE write a number, read exactly, as drivine4j reads it:
            // one only a double rounds to a whole one is none.
            ['3E0', '{"dimensions":3E0}', 3],
            ['3.0E+000', '{"dimensions":3.0E+000}', 3],
            ['30E-1', '{"dimensions":30E-1}', 3],
            ['3.0000000000000000001', '{"dimensions":3.0000000000000000001}', undefined],
            ['"3.0000000000000000001"', '{"dimensions":"3.0000000000000000001"}', undefined],
            ['2147483647.0000000001', '{"dimensions":2147483647.0000000001}', undefined],
            ['1E400', '{"dimensions":1E400}', undefined],
            ['" 3 "', '{"dimensions":" 3 "}', 3],
            ['1e2', '{"dimensions":1e2}', 100],
            ['"1e2"', '{"dimensions":"1e2"}', 100],
            ['1', '{"dimensions":1}', 1],
            ['0', '{"dimensions":0}', undefined],
            ['-3', '{"dimensions":-3}', undefined],
            ['"-3"', '{"dimensions":"-3"}', undefined],
            ['not there', '{}', undefined]
        ])('reads dimensions of %s as a whole size, or none', (_, details, dimensions) => {
            expect(given(details)[0]?.dimensions).toEqual(dimensions);
        });

        it('falls back to the parsed number where the runtime gives its reviver no source text, never throwing', () => {
            // An older browser's JSON.parse hands the reviver two arguments: a whole number is then taken as it parsed.
            expect(exactSize('dimensions', 3)).toBe(3);
            expect(exactSize('dimensions', 3, {})).toBe(3);
            expect(exactSize('dimensions', 3, { source: '3.0' })).toBe('3.0');
            expect(exactSize('similarity', 3, { source: '3' })).toBe(3);
            expect(wholeSize(exactSize('dimensions', 3.5) as number)).toBeUndefined();
            expect(wholeSize(exactSize('dimensions', 1e300) as number)).toBeUndefined();
        });

        it.each([['0'], ['-3'], ['"-3"']])(
            "leaves out a record whose dimensions are %s, which still holds its name, so another's alias of it is not given",
            (dimensions) => {
                const found = of(
                    [
                        { name: 'none_vec', label: 'N', properties: '["e"]', details: `{"dimensions":${dimensions}}` },
                        {
                            name: 'good_vec',
                            label: 'G',
                            properties: '["e"]',
                            details: '{"dimensions":3,"aliases":["none_vec","g2"]}'
                        }
                    ],
                    `size${Date.now()}`
                );
                expect(names(found)).toEqual(['good_vec', 'g2']);
            }
        );

        it.each([
            ['a list', '{"dimensions":3,"aliases":["a1"," ","",2,null,"a2"]}', ['chunk_vec', 'a1', 'a2']],
            ['not there', '{"dimensions":3}', ['chunk_vec']],
            ['a map', '{"dimensions":3,"aliases":{"a1":true}}', ['chunk_vec']],
            ['a text', '{"dimensions":3,"aliases":"a1"}', ['chunk_vec']],
            ["a list's JSON text", '{"dimensions":3,"aliases":"[\\"a1\\"]"}', ['chunk_vec']]
        ])('reads aliases that are %s as the names they list, or none', (_, details, aliases) => {
            expect(given(details).map((it) => it.name)).toEqual(aliases);
        });
    });

    describe("each store's read", () => {
        it('reads every record as it is, ordered by name, an unnamed one first, byte by byte', () => {
            expect(postgresVectorIndexRecords('g_schema')).toEqual(
                `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", c.details::text AS "details" ` +
                    `FROM g_schema c WHERE c.kind = 'VECTOR_INDEX' ` +
                    `ORDER BY c.name COLLATE "C" NULLS FIRST, c.label COLLATE "C", c.properties COLLATE "C"`
            );
            expect(oracleVectorIndexRecords('g_schema')).toEqual(
                `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", ` +
                    `JSON_SERIALIZE(c.details RETURNING CLOB) AS "details" FROM g_schema c ` +
                    `WHERE c.kind = 'VECTOR_INDEX' ORDER BY NLSSORT(c.name, 'NLS_SORT=BINARY') NULLS FIRST, ` +
                    `NLSSORT(c.label, 'NLS_SORT=BINARY'), NLSSORT(c.properties, 'NLS_SORT=BINARY')`
            );
            // SQLite's BINARY collation orders text byte by byte, and puts a null first.
            expect(vectorIndexRecords('g_schema')).toEqual(
                `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", c.details AS "details", ` +
                    `${sideTable('c')} AS "table" ` +
                    `FROM g_schema c WHERE c.kind = 'VECTOR_INDEX' ORDER BY c.name, c.label, c.properties`
            );
        });

        it("reads no store's details through its JSON functions", () => {
            for (const sql of [
                postgresVectorIndexRecords('g_schema'),
                oracleVectorIndexRecords('g_schema'),
                vectorIndexRecords('g_schema')
            ]) {
                expect(sql).not.toMatch(/->|json_extract|JSON_VALUE|JSON_QUERY/i);
            }
        });

        interface Recording {
            run: Array<[string, unknown[]]>;
            query: CatalogQuery;
            statements: () => string[];
        }
        /** A query that records each statement, finds the catalog where `made`, and gives `rows` for its records. */
        const recording = (made: boolean, rows: Record<string, any>[] = [], failure?: Error): Recording => {
            const run: Array<[string, unknown[]]> = [];
            const query: CatalogQuery = async (sql, parameters) => {
                await Promise.resolve();
                run.push([sql, parameters]);
                if (sql === POSTGRES_CATALOG_MADE || sql === ORACLE_CATALOG_MADE) {
                    return [{ made: made ? '1' : '0' }];
                }
                if (sql.includes('VECTOR_INDEX')) {
                    if (failure) {
                        throw failure;
                    }
                    return rows;
                }
                return [];
            };
            return { run, query, statements: () => run.map(([sql]) => sql) };
        };
        const row = {
            name: 'A_e_vector',
            label: 'A',
            properties: '["e"]',
            details: '{"dimensions":3,"similarity":null,"aliases":["a_cos"]}'
        };
        const read: VectorIndexes = {
            indexes: [
                { name: 'A_e_vector', label: 'A', property: 'e', dimensions: 3, similarity: 'COSINE' },
                { name: 'a_cos', label: 'A', property: 'e', dimensions: 3, similarity: 'COSINE' }
            ],
            tables: {}
        };

        it('on Postgres finds none where the catalog is not there, asking by its name in lower case', async () => {
            const { query, run }: Recording = recording(false);
            expect(await readPostgresVectorIndexes(query, 'G', 'G_schema', false)).toEqual({ indexes: [], tables: {} });
            expect(run).toEqual([[POSTGRES_CATALOG_MADE, ['g_schema']]]);
        });

        it('on Postgres outside a transaction takes no savepoint', async () => {
            const { query, statements }: Recording = recording(true, [row]);
            expect(await readPostgresVectorIndexes(query, 'g', 'g_schema', false)).toEqual(read);
            expect(statements()).toEqual([POSTGRES_CATALOG_MADE, postgresVectorIndexRecords('g_schema')]);
            const failing = recording(true, [], new Error("the catalog can't be read"));
            await expect(readPostgresVectorIndexes(failing.query, 'g', 'g_schema', false)).rejects.toThrow(
                "the catalog can't be read"
            );
            expect(failing.statements().some((it) => it.includes('SAVEPOINT'))).toBe(false);
        });

        it('on Postgres in a transaction reads in a savepoint, released where it reads', async () => {
            const { query, statements }: Recording = recording(true, [row]);
            expect(await readPostgresVectorIndexes(query, 'g', 'g_schema', true)).toEqual(read);
            expect(statements()).toEqual([
                `SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                POSTGRES_CATALOG_MADE,
                postgresVectorIndexRecords('g_schema'),
                `RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`
            ]);
        });

        it('on Postgres in a transaction a read that fails is rolled back to its savepoint, which is released, and the failure thrown', async () => {
            const { query, statements }: Recording = recording(true, [], new Error("the catalog can't be read"));
            await expect(readPostgresVectorIndexes(query, 'g', 'g_schema', true)).rejects.toThrow(
                "the catalog can't be read"
            );
            expect(statements()).toEqual([
                `SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                POSTGRES_CATALOG_MADE,
                postgresVectorIndexRecords('g_schema'),
                `ROLLBACK TO SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                `RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`
            ]);
            expect(statements().some((it) => it === 'ROLLBACK' || it === 'COMMIT')).toBe(false);
        });

        it('on Oracle finds none where the catalog is not there, asking by its name in upper case, and reads in no savepoint', async () => {
            const none = recording(false);
            expect(await readOracleVectorIndexes(none.query, 'g', 'g_schema')).toEqual({ indexes: [], tables: {} });
            expect(none.run).toEqual([[ORACLE_CATALOG_MADE, ['G_SCHEMA']]]);
            const { query, statements }: Recording = recording(true, [row]);
            expect(await readOracleVectorIndexes(query, 'g', 'g_schema')).toEqual(read);
            expect(statements()).toEqual([ORACLE_CATALOG_MADE, oracleVectorIndexRecords('g_schema')]);
        });
    });

    describe("the compiler's request", () => {
        const index = {
            name: 'chunk_cos',
            label: 'Chunk',
            property: 'embedding',
            dimensions: 3,
            similarity: 'COSINE'
        } as const;

        it.each(['postgres', 'oracle'] as const)(
            'on %s finds an index it is given, and refuses one it is not',
            (store) => {
                expect(
                    new SharedCypherCompiler(store, { name: 'g', vectorIndexes: [index] }).compile(SEARCH).sql
                ).toContain('g_node');
                expect(() => new SharedCypherCompiler(store, { name: 'g' }).compile(SEARCH)).toThrow(
                    "The index 'chunk_cos' does not exist"
                );
            }
        );
    });

    describe('a Postgres connection', () => {
        let graphs = 0;
        const graph = (): string => `pgvec_${++graphs}_${Date.now()}`;
        const records = [
            {
                name: 'Chunk_embedding_vector',
                label: 'Chunk',
                properties: '["embedding"]',
                details: '{"dimensions":3,"similarity":"COSINE","aliases":["chunk_cos"]}'
            }
        ];

        /** A connection to `g` whose catalog holds `records`, and whose every statement run is recorded. */
        interface Connected {
            connection: PostgresConnection;
            run: string[];
        }
        const connection = (g: string, failRead = false): Connected => {
            const run: string[] = [];
            const client = {
                query: async (sql: string | { text: string }) => {
                    await Promise.resolve();
                    const text = typeof sql === 'string' ? sql : sql.text;
                    run.push(text);
                    if (text === POSTGRES_CATALOG_MADE) {
                        return { rows: [{ made: '1' }] };
                    }
                    if (text === postgresVectorIndexRecords(`${g}_schema`)) {
                        if (failRead) {
                            throw new Error("the catalog can't be read");
                        }
                        return { rows: records };
                    }
                    if (text.includes('has_function_privilege')) {
                        return { rows: [{ found: true }] };
                    }
                    return { rows: [] };
                },
                getTypeParser: () => (it: string) => it,
                release: jest.fn()
            } as unknown as PoolClient;
            return { connection: new PostgresConnection(client, new PostgresResultMapper(), g), run };
        };
        const cypher = (text: string): QuerySpecification<unknown> =>
            new QuerySpecification({ text, language: 'CYPHER' });

        it('reads the catalog only for a statement that may search a vector index by name, and compiles with it', async () => {
            const g = graph();
            const { connection: it, run }: Connected = connection(g);
            await it.query(cypher('RETURN 1'));
            expect(run.filter((sql) => sql === POSTGRES_CATALOG_MADE)).toEqual([]);
            await it.query(cypher(SEARCH));
            expect(run.filter((sql) => sql === POSTGRES_CATALOG_MADE).length).toBe(1);
            expect(run).toContain(
                new SharedCypherCompiler('postgres', {
                    name: g,
                    failStored: true,
                    vectorIndexes: vectorIndexesOf(records.map(recordOf)).indexes
                }).compile(SEARCH).sql
            );
            expect(run.some((sql) => sql.includes('SAVEPOINT'))).toBe(false);
        });

        it('reads in a savepoint inside a transaction, and in none once it ends', async () => {
            const g = graph();
            const { connection: it, run }: Connected = connection(g);
            await it.startTransaction();
            await it.query(cypher(SEARCH));
            expect(run.filter((sql) => sql.includes('SAVEPOINT'))).toEqual([
                `SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                `RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`
            ]);
            await it.commitTransaction();
            await it.query(cypher(SEARCH));
            expect(run.filter((sql) => sql.includes('SAVEPOINT')).length).toBe(2);
        });

        it('reads in no savepoint once a transaction is rolled back, or its commit fails', async () => {
            const g = graph();
            const { connection: it, run }: Connected = connection(g);
            const savepoints = (): number => run.filter((sql) => sql.startsWith('SAVEPOINT')).length;
            await it.startTransaction();
            await it.rollbackTransaction();
            await it.query(cypher(SEARCH));
            expect(savepoints()).toBe(0);
            const query = it.client.query.bind(it.client) as (sql: string) => Promise<unknown>;
            (it.client as unknown as { query: unknown }).query = async (sql: string) =>
                sql === 'COMMIT' ? Promise.reject(new Error('could not serialize access')) : query(sql);
            await it.startTransaction();
            await expect(it.commitTransaction()).rejects.toThrow('could not serialize access');
            await it.query(cypher(SEARCH));
            expect(savepoints()).toBe(0);
        });

        it('fails the search alone where the read fails in a transaction, rolling back to the savepoint and releasing it', async () => {
            const g = graph();
            const { connection: it, run }: Connected = connection(g, true);
            await it.startTransaction();
            await expect(it.query(cypher(SEARCH))).rejects.toThrow("the catalog can't be read");
            expect(run.filter((sql) => sql.includes('SAVEPOINT') || sql === 'ROLLBACK')).toEqual([
                `SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                `ROLLBACK TO SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`,
                `RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`
            ]);
        });
    });

    describe('an Oracle connection', () => {
        beforeEach(() => jest.spyOn(OracleIndexedProperties, 'of').mockResolvedValue([]));

        it('reads the catalog only for a statement that may search a vector index by name, and compiles with it', async () => {
            const g = `oravec_${Date.now()}`;
            const records = [
                {
                    name: null,
                    label: 'Chunk',
                    properties: '["embedding"]',
                    details: '{"dimensions":3,"similarity":"COSINE","aliases":["chunk_cos"]}'
                }
            ];
            const execute = jest.fn(async (sql: string, _binds?: unknown[], _options?: unknown) => {
                await Promise.resolve();
                if (sql === ORACLE_CATALOG_MADE) {
                    return { rows: [{ made: 1 }] };
                }
                if (sql === oracleVectorIndexRecords(`${g}_schema`)) {
                    return { rows: records };
                }
                return { rows: [] };
            });
            const it = new OracleConnection({ execute } as any, new OracleResultMapper(), 'oracle.1', g, 'db|me');
            const run = (): string[] => execute.mock.calls.map(([sql]) => sql);
            await it.query(new QuerySpecification({ text: 'RETURN 1', language: 'CYPHER' }));
            expect(run().filter((sql) => sql === ORACLE_CATALOG_MADE)).toEqual([]);
            await it.query(new QuerySpecification({ text: SEARCH, language: 'CYPHER' }));
            expect(execute.mock.calls.find(([sql]) => sql === ORACLE_CATALOG_MADE)?.[1]).toEqual([
                `${g}_schema`.toUpperCase()
            ]);
            expect(run().join('\n')).toContain(
                new SharedCypherCompiler('oracle', {
                    name: g,
                    indexedProperties: [],
                    failStored: true,
                    vectorIndexes: vectorIndexesOf(records.map(recordOf)).indexes
                }).compile(SEARCH).sql
            );
        });
    });
});

/**
 * Blank as Kotlin's `isBlank` finds it, which the module's check of a name uses: U+001C to U+001F are whitespace there and
 * U+FEFF isn't, unlike JavaScript's `trim()`. An alias kept here but blank to the module would fail every search of the
 * graph (drivine4j#1032).
 */
describe('a blank name or alias, as Kotlin finds it', () => {
    it('drops an alias of U+001F alone, and keeps one of U+FEFF, as the module reads them', () => {
        const found = of([
            record('Chunk', { name: 'chunk_vec', aliases: ['\u001F', '\u001C\u001D', '\uFEFF', 'kept'] })
        ]);
        expect(names(found).sort()).toEqual(['\uFEFF', 'chunk_vec', 'kept'].sort());
    });

    it('reads a name of U+001F alone as none, answering to its default', () => {
        expect(names(of([record('Chunk', { name: '\u001F' })]))).toEqual(['Chunk_embedding_vector']);
    });

    it('trims a size as Kotlin trims it', () => {
        expect(wholeSize('\u001F3\u001E')).toEqual(3);
        expect(wholeSize('\uFEFF3')).toBeUndefined();
    });
});
