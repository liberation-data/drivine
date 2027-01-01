import {
    readVectorIndexes,
    searchesVectors,
    SqliteVectorIndexes,
    sideTable,
    vectorIndexesOf,
    vectorIndexRecords
} from '@/backend/sqlite/SqliteVectorIndexes';
import { SqliteBackend } from '@/backend/sqlite/SqliteBackend';
import { SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { SqliteConnection } from '@/connection/sqlite/SqliteConnection';
import { openSqlite, SqliteDatabase } from '@/connection/sqlite/SqliteDriver';
import { SqliteFunctions } from '@/connection/sqlite/SqliteFunctions';
import { PostgresResultMapper } from '@/connection/postgres/PostgresResultMapper';
import { cypherCompilerModule, SharedCypherCompiler, useCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { QuerySpecification } from '@/query/QuerySpecification';
import { DrivineLogger } from '@/logger/DrivineLogger';
import type { CatalogValue } from '@/backend/sql/VectorIndexes';

const SEARCH =
    "CALL db.index.vector.queryNodes('chunk_cos', 2, [1.0, 0.0, 0.0]) YIELD node, score RETURN node.id, score";

/** The requests the shared compiler is asked while `block` runs. */
async function asked(block: () => void): Promise<string[]> {
    const module = cypherCompilerModule();
    const requests: string[] = [];
    useCypherCompiler({
        ...module,
        compile: (request: string) => {
            requests.push(request);
            return module.compile(request);
        }
    });
    try {
        block();
        return Promise.resolve(requests);
    } finally {
        useCypherCompiler(module);
    }
}

/**
 * Compiled `db.index.vector.queryNodes` on SQLite finds the graph's vector indexes as its catalog records them, by each
 * record's name and aliases, and reads each one's side table where its record names it (liberation-data/drivine#980,
 * as drivine4j's SqliteVectorIndexes).
 */
describe("A SQLite graph's vector indexes, for compiled queryNodes", () => {
    afterEach(() => jest.restoreAllMocks());

    describe('searchesVectors', () => {
        it('is true of a statement that holds the procedure, in any case, and of no other', () => {
            expect(searchesVectors(SEARCH)).toBe(true);
            expect(searchesVectors('CALL db.index.vector.QUERYNODES($i, 2, $v) YIELD node RETURN node')).toBe(true);
            expect(searchesVectors('CALL db.index.vector.`queryNodes`($i, 2, $v) YIELD node RETURN node')).toBe(true);
            expect(searchesVectors('MATCH (n:Chunk) RETURN n')).toBe(false);
            expect(
                searchesVectors('CALL db.index.fulltext.queryRelationships($i, $q) YIELD relationship RETURN 1')
            ).toBe(false);
        });
    });

    describe('vectorIndexesOf', () => {
        /** A record as recordOf reads it, its aliases written as their JSON text for short, and read here as its details hold them. */
        const record = ({ aliases = '[]', ...overrides }: Record<string, any> = {}) => ({
            name: 'Chunk_embedding_vector',
            label: 'Chunk',
            property: 'embedding',
            dimensions: 3,
            similarity: 'COSINE',
            aliases: held(aliases),
            table: null,
            ...overrides
        });
        const held = (text: string): CatalogValue => {
            try {
                return JSON.parse(text);
            } catch {
                return text;
            }
        };

        it("gives one index for the record's name and one for each alias, each with the record's side table", () => {
            expect(
                vectorIndexesOf([
                    record({ aliases: '["chunk_cos","by_ddl"]', table: 'drivine_v_Chunkembedding_1' }),
                    record({ name: 'Place_embedding_vector', label: 'Place', similarity: 'EUCLIDEAN' })
                ])
            ).toEqual({
                indexes: [
                    {
                        name: 'Chunk_embedding_vector',
                        label: 'Chunk',
                        property: 'embedding',
                        dimensions: 3,
                        similarity: 'COSINE'
                    },
                    { name: 'chunk_cos', label: 'Chunk', property: 'embedding', dimensions: 3, similarity: 'COSINE' },
                    { name: 'by_ddl', label: 'Chunk', property: 'embedding', dimensions: 3, similarity: 'COSINE' },
                    {
                        name: 'Place_embedding_vector',
                        label: 'Place',
                        property: 'embedding',
                        dimensions: 3,
                        similarity: 'EUCLIDEAN'
                    }
                ],
                tables: {
                    Chunk_embedding_vector: 'drivine_v_Chunkembedding_1',
                    chunk_cos: 'drivine_v_Chunkembedding_1',
                    by_ddl: 'drivine_v_Chunkembedding_1'
                }
            });
        });

        it('measures by cosine where the record gives no similarity, and reads aliases that are no list of texts as none', () => {
            expect(vectorIndexesOf([record({ similarity: null, aliases: '{"a": 1}' })]).indexes).toEqual([
                {
                    name: 'Chunk_embedding_vector',
                    label: 'Chunk',
                    property: 'embedding',
                    dimensions: 3,
                    similarity: 'COSINE'
                }
            ]);
            expect(vectorIndexesOf([record({ aliases: '["x", 2, null]' })]).indexes.map((it) => it.name)).toEqual([
                'Chunk_embedding_vector',
                'x'
            ]);
            expect(vectorIndexesOf([record({ aliases: 'not json' })]).indexes.length).toBe(1);
        });

        it('leaves out a record the compiler could not search: of no size, label or property, or a similarity it does not know', () => {
            expect(
                vectorIndexesOf([
                    record({ dimensions: null }),
                    record({ dimensions: 0 }),
                    record({ label: null }),
                    record({ property: null }),
                    record({ similarity: 'DOT' })
                ])
            ).toEqual({ indexes: [], tables: {} });
        });

        it('gives a record of no name unnamed, which the module finds as <label>_<property>_vector', () => {
            expect(vectorIndexesOf([record({ name: null })]).indexes).toEqual([
                { label: 'Chunk', property: 'embedding', dimensions: 3, similarity: 'COSINE' }
            ]);
        });

        it("gives a name once, a record's own before another's alias, with that record's side table", () => {
            // The module searches the first index of a name: its side table must be that index's, not another label's.
            const { indexes, tables }: SqliteVectorIndexes = vectorIndexesOf([
                record({ aliases: '["Place_embedding_vector","shared"]', table: 'g_v_Chunk' }),
                record({ name: 'Place_embedding_vector', label: 'Place', aliases: '["shared"]', table: 'g_v_Place' })
            ]);
            expect(indexes.map((it) => [it.name, it.label])).toEqual([
                ['Chunk_embedding_vector', 'Chunk'],
                ['shared', 'Chunk'],
                ['Place_embedding_vector', 'Place']
            ]);
            expect(tables).toEqual({
                Chunk_embedding_vector: 'g_v_Chunk',
                shared: 'g_v_Chunk',
                Place_embedding_vector: 'g_v_Place'
            });
        });
        it("gives an unnamed record's default name as its own, before another record's alias of it, with its side table", () => {
            const { indexes, tables }: SqliteVectorIndexes = vectorIndexesOf([
                record({ aliases: '["Place_embedding_vector"]', table: 'g_v_Chunk' }),
                record({ name: null, label: 'Place', aliases: '["place_cos"]', table: 'g_v_Place' })
            ]);
            expect(indexes.map((it) => [it.name, it.label])).toEqual([
                ['Chunk_embedding_vector', 'Chunk'],
                [undefined, 'Place'],
                ['place_cos', 'Place']
            ]);
            expect(tables).toEqual({
                Chunk_embedding_vector: 'g_v_Chunk',
                Place_embedding_vector: 'g_v_Place',
                place_cos: 'g_v_Place'
            });
        });

        it("a left-out record still holds its name, so another record's alias of it is not given", () => {
            // Left out: a similarity the module doesn't know, no size, and two with no name, each holding its default.
            const { indexes, tables }: SqliteVectorIndexes = vectorIndexesOf([
                record({
                    aliases:
                        '["dot_vec","zero_vec","Left_embedding_vector","Unsized_embedding_vector","Two_embedding_vector"]',
                    table: 'g_v_Chunk'
                }),
                record({ name: 'dot_vec', label: 'Dot', similarity: 'DOT' }),
                record({ name: 'zero_vec', label: 'Zero', dimensions: 0 }),
                record({ name: null, label: 'Left', similarity: 'DOT' }),
                record({ name: null, label: 'Unsized', dimensions: null }),
                record({ name: '  ', label: 'Two', dimensions: 1.5 })
            ]);
            expect(indexes.map((it) => it.name)).toEqual(['Chunk_embedding_vector']);
            expect(tables).toEqual({ Chunk_embedding_vector: 'g_v_Chunk' });
        });

        it("gives each record's own name when each record also aliases the other's own name", () => {
            // Catches a loop that checks a name only against the record's own, and one where the last record wins.
            const { indexes, tables }: SqliteVectorIndexes = vectorIndexesOf([
                record({ aliases: '["Place_embedding_vector"]', table: 'g_v_Chunk' }),
                record({
                    name: 'Place_embedding_vector',
                    label: 'Place',
                    aliases: '["Chunk_embedding_vector"]',
                    table: 'g_v_Place'
                })
            ]);
            expect(indexes.map((it) => [it.name, it.label])).toEqual([
                ['Chunk_embedding_vector', 'Chunk'],
                ['Place_embedding_vector', 'Place']
            ]);
            expect(tables).toEqual({ Chunk_embedding_vector: 'g_v_Chunk', Place_embedding_vector: 'g_v_Place' });
        });

        it('gives an alias two records both carry once, for the record the catalog reads first, with its side table', () => {
            const { indexes, tables }: SqliteVectorIndexes = vectorIndexesOf([
                record({ aliases: '["shared_vec"]', table: 'g_v_Chunk' }),
                record({
                    name: 'Place_embedding_vector',
                    label: 'Place',
                    aliases: '["shared_vec"]',
                    table: 'g_v_Place'
                })
            ]);
            expect(indexes.filter((it) => it.name === 'shared_vec').map((it) => it.label)).toEqual(['Chunk']);
            expect(tables.shared_vec).toBe('g_v_Chunk');
        });

        it('leaves out an alias that is blank, and reads a blank name as none, as the module refuses a name of only whitespace', () => {
            expect(vectorIndexesOf([record({ aliases: '["  ", "", "x"]' })]).indexes.map((it) => it.name)).toEqual([
                'Chunk_embedding_vector',
                'x'
            ]);
            expect(vectorIndexesOf([record({ name: ' ', table: 'g_v_Chunk' })])).toEqual({
                indexes: [{ label: 'Chunk', property: 'embedding', dimensions: 3, similarity: 'COSINE' }],
                tables: { Chunk_embedding_vector: 'g_v_Chunk' }
            });
        });
    });

    describe('readVectorIndexes', () => {
        let db: SqliteDatabase;
        const graph = new SqliteGraph('g');

        beforeEach(() => {
            db = openSqlite(':memory:');
        });

        afterEach(() => db.close());

        const catalog = (): void => {
            db.exec(
                `CREATE TABLE g_schema (kind TEXT NOT NULL, label TEXT NOT NULL, properties TEXT NOT NULL, name TEXT, ` +
                    `object_name TEXT, details TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (kind, label, properties))`
            );
        };

        it('finds none in a graph with no catalog', () => {
            expect(readVectorIndexes(db, graph.catalog)).toEqual({ indexes: [], tables: {} });
        });

        it('reads every vector record as it is, naming a side table only where it and its queue are there', () => {
            catalog();
            db.exec(`CREATE TABLE g_v_made (nid INTEGER); CREATE TABLE g_v_made_q (nid INTEGER)`);
            db.exec(`CREATE TABLE g_v_noqueue (nid INTEGER)`);
            db.exec(
                `INSERT INTO g_schema VALUES ` +
                    `('VECTOR_INDEX', 'A', '["e"]', 'A_e_vector', 'g_v_made', '{"form":3,"dimensions":3,"similarity":"COSINE","aliases":["a_cos"]}'), ` +
                    `('VECTOR_INDEX', 'B', '["e"]', 'B_e_vector', 'g_v_noqueue', '{"form":3,"dimensions":4,"similarity":"EUCLIDEAN"}'), ` +
                    `('VECTOR_INDEX', 'C', '["e"]', 'C_e_vector', NULL, '{"form":2,"dimensions":2,"similarity":"COSINE"}'), ` +
                    `('RANGE_INDEX', 'A', '["id"]', 'A_id', 'g_i_A_id', '{}')`
            );
            expect(readVectorIndexes(db, graph.catalog)).toEqual({
                indexes: [
                    { name: 'A_e_vector', label: 'A', property: 'e', dimensions: 3, similarity: 'COSINE' },
                    { name: 'a_cos', label: 'A', property: 'e', dimensions: 3, similarity: 'COSINE' },
                    { name: 'B_e_vector', label: 'B', property: 'e', dimensions: 4, similarity: 'EUCLIDEAN' },
                    { name: 'C_e_vector', label: 'C', property: 'e', dimensions: 2, similarity: 'COSINE' }
                ],
                tables: { A_e_vector: 'g_v_made', a_cos: 'g_v_made' }
            });
        });

        it("reads each record's details raw, by the rules every SQL store shares, whatever kind each value is", () => {
            jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
            catalog();
            const details = [
                ['none', '{"dimensions":3}'],
                ['nulled', '{"dimensions":3,"similarity":null}'],
                ['lower', '{"dimensions":3,"similarity":"cosine"}'],
                ['listed', '{"dimensions":3,"similarity":["COSINE"]}'],
                ['mapped', '{"dimensions":3,"similarity":{"name":"COSINE"}}'],
                ['numbered', '{"dimensions":3,"similarity":1}'],
                ['flagged', '{"dimensions":3,"similarity":true}'],
                ['texted', '{"dimensions":"4","similarity":"EUCLIDEAN","aliases":["texted2"," "]}'],
                ['half', '{"dimensions":1.5}'],
                ['mapAliases', '{"dimensions":3,"aliases":{"m":1}}']
            ];
            db.exec(
                `INSERT INTO g_schema VALUES ` +
                    details
                        .map(([label, it]) => `('VECTOR_INDEX', '${label}', '["e"]', NULL, NULL, '${it}')`)
                        .join(', ')
            );
            expect(readVectorIndexes(db, graph.catalog, `raw${Date.now()}`).indexes).toEqual([
                { label: 'mapAliases', property: 'e', dimensions: 3, similarity: 'COSINE' },
                { label: 'none', property: 'e', dimensions: 3, similarity: 'COSINE' },
                { label: 'nulled', property: 'e', dimensions: 3, similarity: 'COSINE' },
                { label: 'texted', property: 'e', dimensions: 4, similarity: 'EUCLIDEAN' },
                { name: 'texted2', label: 'texted', property: 'e', dimensions: 4, similarity: 'EUCLIDEAN' }
            ]);
        });

        it("checks a side table as the object manager's lookup of an index does, by one expression", () => {
            expect(vectorIndexRecords(graph.catalog)).toContain(sideTable('c'));
            expect(new SqliteBackend(graph).vectorIndex('A', 'e').statement.text).toContain(sideTable('c'));
        });
    });

    describe("the compiler's request", () => {
        const graphOf = (request: string) => JSON.parse(request).graph;

        it('gives the indexes and their side tables where there are any, and is as it was where there are none', async () => {
            const requests = await asked(() => {
                new SharedCypherCompiler('sqlite', {
                    name: 'g',
                    vectorIndexes: [
                        {
                            name: 'chunk_cos',
                            label: 'Chunk',
                            property: 'embedding',
                            dimensions: 3,
                            similarity: 'COSINE'
                        },
                        { label: 'Place', property: 'embedding', dimensions: 3, similarity: 'EUCLIDEAN' }
                    ],
                    vectorTables: { chunk_cos: 'g_v_Chunkembedding_1' }
                }).compile(SEARCH);
                new SharedCypherCompiler('sqlite', { name: 'g', vectorIndexes: [], vectorTables: {} }).compile(
                    'RETURN 1'
                );
            });
            expect(graphOf(requests[0])).toEqual({
                name: 'g',
                vectorIndexes: [
                    { name: 'chunk_cos', label: 'Chunk', property: 'embedding', dimensions: 3, similarity: 'COSINE' },
                    { label: 'Place', property: 'embedding', dimensions: 3, similarity: 'EUCLIDEAN' }
                ],
                vectorTables: { chunk_cos: 'g_v_Chunkembedding_1' }
            });
            expect(requests[1]).toContain('"graph":{"name":"g"},');
        });
    });

    describe('a SQLite connection', () => {
        let db: SqliteDatabase;
        let connection: SqliteConnection;
        let prepared: string[];

        beforeEach(() => {
            db = openSqlite(':memory:');
            SqliteFunctions.register(db);
            connection = new SqliteConnection(db, new PostgresResultMapper(), 1_000, () => undefined, 'g');
            prepared = [];
            const prepare = db.prepare.bind(db);
            jest.spyOn(db, 'prepare').mockImplementation((sql: string) => {
                prepared.push(sql);
                return prepare(sql);
            });
        });

        afterEach(() => db.close());

        const cypher = async (text: string): Promise<any[]> =>
            connection.query(new QuerySpecification({ text, language: 'CYPHER' }));
        const catalogReads = () => prepared.filter((it) => it.includes('sqlite_master') && !it.includes('g_node'));

        it('reads the catalog only for a statement that may search a vector index by name', async () => {
            await cypher('RETURN 1');
            expect(catalogReads()).toEqual([]);
            await expect(cypher(SEARCH)).rejects.toThrow("The index 'chunk_cos' does not exist");
            expect(catalogReads().length).toBe(1);
        });

        const records = (...values: string[]): void => {
            db.exec(
                `CREATE TABLE g_schema (kind TEXT NOT NULL, label TEXT NOT NULL, properties TEXT NOT NULL, name TEXT, ` +
                    `object_name TEXT, details TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (kind, label, properties))`
            );
            db.exec(`INSERT INTO g_schema VALUES ${values.join(', ')}`);
            db.exec(`CREATE TABLE g_node (nid INTEGER PRIMARY KEY, labels TEXT, props TEXT, stamp TEXT)`);
        };
        const search = async (index: string): Promise<any[]> =>
            cypher(`CALL db.index.vector.queryNodes('${index}', 2, [1.0, 0.0, 0.0]) YIELD node RETURN node.id`);

        it("refuses an alias of a left-out record's name as an index not made, not searching the other index", async () => {
            records(
                `('VECTOR_INDEX', 'Chunk', '["embedding"]', 'Chunk_embedding_vector', NULL, ` +
                    `'{"dimensions":3,"similarity":"COSINE","aliases":["dot_vec","Left_embedding_vector"]}')`,
                `('VECTOR_INDEX', 'Dot', '["embedding"]', 'dot_vec', NULL, '{"dimensions":3,"similarity":"DOT"}')`,
                `('VECTOR_INDEX', 'Left', '["embedding"]', NULL, NULL, '{"dimensions":3,"similarity":"DOT"}')`
            );
            expect(await search('Chunk_embedding_vector')).toEqual([]);
            for (const index of ['dot_vec', 'Left_embedding_vector']) {
                await expect(search(index)).rejects.toThrow(`The index '${index}' does not exist`);
            }
        });

        it("searches the graph's indexes where a record carries an alias of only whitespace", async () => {
            records(
                `('VECTOR_INDEX', 'Chunk', '["embedding"]', 'Chunk_embedding_vector', NULL, ` +
                    `'{"dimensions":3,"similarity":"COSINE","aliases":["  "]}')`,
                `('VECTOR_INDEX', 'Place', '["embedding"]', '  ', NULL, '{"dimensions":3,"similarity":"COSINE"}')`
            );
            expect(await search('Chunk_embedding_vector')).toEqual([]);
            expect(await search('Place_embedding_vector')).toEqual([]);
        });

        it('finds a name by its case, as Neo4j does, giving two names that differ only by case each its own index', async () => {
            records(
                `('VECTOR_INDEX', 'Chunk', '["embedding"]', 'Chunk_vec', NULL, '{"dimensions":3,"similarity":"COSINE"}')`,
                `('VECTOR_INDEX', 'Place', '["embedding"]', 'chunk_vec', NULL, '{"dimensions":3,"similarity":"COSINE"}')`
            );
            db.exec(`INSERT INTO g_node VALUES (1, '["Chunk"]', '{"id":"c","embedding":[1.0,0.0,0.0]}', NULL)`);
            db.exec(`INSERT INTO g_node VALUES (2, '["Place"]', '{"id":"p","embedding":[1.0,0.0,0.0]}', NULL)`);
            expect(await search('Chunk_vec')).toEqual(['c']);
            expect(await search('chunk_vec')).toEqual(['p']);
            await expect(search('CHUNK_VEC')).rejects.toThrow("The index 'CHUNK_VEC' does not exist");
        });

        it('searches two indexes in one statement, reading the catalog once', async () => {
            records(
                `('VECTOR_INDEX', 'Chunk', '["embedding"]', 'chunk_cos', NULL, '{"dimensions":3,"similarity":"COSINE"}')`,
                `('VECTOR_INDEX', 'Place', '["embedding"]', 'place_cos', NULL, '{"dimensions":3,"similarity":"COSINE"}')`
            );
            db.exec(`INSERT INTO g_node VALUES (1, '["Chunk"]', '{"id":"c","embedding":[1.0,0.0,0.0]}', NULL)`);
            db.exec(`INSERT INTO g_node VALUES (2, '["Place"]', '{"id":"p","embedding":[0.0,1.0,0.0]}', NULL)`);
            const reads = catalogReads().length;
            expect(
                await cypher(
                    "CALL db.index.vector.queryNodes('chunk_cos', 1, [1.0, 0.0, 0.0]) YIELD node AS c " +
                        "CALL db.index.vector.queryNodes('place_cos', 1, [1.0, 0.0, 0.0]) YIELD node AS p " +
                        'RETURN c.id + p.id'
                )
            ).toEqual(['cp']);
            // Once: whether the catalog is there, then its records.
            expect(catalogReads().length - reads).toBe(2);
        });

        it('reads it again for each statement, so an index made since is found', async () => {
            await expect(cypher(SEARCH)).rejects.toThrow("The index 'chunk_cos' does not exist");
            db.exec(
                `CREATE TABLE g_schema (kind TEXT NOT NULL, label TEXT NOT NULL, properties TEXT NOT NULL, name TEXT, ` +
                    `object_name TEXT, details TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (kind, label, properties))`
            );
            db.exec(
                `INSERT INTO g_schema VALUES ('VECTOR_INDEX', 'Chunk', '["embedding"]', 'Chunk_embedding_vector', NULL, ` +
                    `'{"form":2,"dimensions":3,"similarity":"COSINE","aliases":["chunk_cos"]}')`
            );
            // The graph's tables, as an ensured store has them, for the compiled search to read.
            db.exec(`CREATE TABLE g_node (nid INTEGER PRIMARY KEY, labels TEXT, props TEXT, stamp TEXT)`);
            expect(await cypher(SEARCH)).toEqual([]);
            db.exec(`DELETE FROM g_schema`);
            await expect(cypher(SEARCH)).rejects.toThrow("The index 'chunk_cos' does not exist");
        });
    });
});
