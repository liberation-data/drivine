import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CursorSpecification,
    DatabaseRegistry,
    DatabaseType,
    inDrivineContext,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    SqliteBackend,
    SqliteGraph,
    StatelessGraphObjectManager,
    TransactionContextHolder,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import { runVectorSpec, VectorSpecRun, vectorSpecGraph } from '../support/VectorSpec';

jest.setTimeout(60_000);

const TOLERANCE = 1e-6;

@NodeFragment({ labels: ['Chunk'] })
class Chunk {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

@NodeFragment({ labels: ['Place'] })
class Place {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3, similarity: 'EUCLIDEAN' }) embedding?: number[];
}

/**
 * The nodes searched. From [1, 0, 0] by cosine, `a` scores 1.0, `c` 0.8, `b` 0.5 and `g` 0.0; `f` has no embedding, and
 * `o` isn't a Chunk. From [0, 0, 0] by euclidean, `q` scores 1.0, `r` 1 / (1 + 3) and `p` 1 / (1 + 25).
 */
const CHUNKS =
    "CREATE (:Chunk {id: 'a', embedding: [1.0, 0.0, 0.0]}), (:Chunk {id: 'b', embedding: [0.0, 1.0, 0.0]}), " +
    "(:Chunk {id: 'c', embedding: [0.6, 0.8, 0.0]}), (:Chunk {id: 'g', embedding: [-1.0, 0.0, 0.0]}), " +
    "(:Chunk {id: 'f'}), (:Other {id: 'o', embedding: [1.0, 0.0, 0.0]}), " +
    "(:Place {id: 'p', embedding: [3.0, 4.0, 0.0]}), (:Place {id: 'q', embedding: [0.0, 0.0, 0.0]}), " +
    "(:Place {id: 'r', embedding: [1.0, 1.0, 1.0]})";

const DDL =
    'CREATE VECTOR INDEX chunk_cos FOR (c:Chunk) ON c.embedding OPTIONS {indexConfig: ' +
    "{`vector.dimensions`: 3, `vector.similarity_function`: 'cosine'}}";

const searchOf = (name: string, k: string | number = 2, vector = '[1.0, 0.0, 0.0]'): string =>
    `CALL db.index.vector.queryNodes(${name}, ${k}, ${vector}) YIELD node, score RETURN node.id, score`;

/** `[id, score]` rows alike: the same ids in the same order, each score within 1e-6. */
function expectScored(actual: [string, number][], expected: [string, number][]): void {
    expect(actual.map((it) => it[0])).toEqual(expected.map((it) => it[0]));
    expected.forEach(([id, score], i) => {
        if (Math.abs(actual[i][1] - score) > TOLERANCE) {
            throw new Error(`${id} scores ${actual[i][1]}, not ${score}, in ${JSON.stringify(actual)}`);
        }
    });
}

/**
 * Neo4j's `CALL db.index.vector.queryNodes(name, k, vector)` on SQLite, compiled by the shared module given the graph's
 * vector indexes as its catalog records them (liberation-data/drivine#980, drivine-python#657, drivine4j#1022): a search
 * finds an index made through the schema API by its name, and one Neo4j's DDL made by the DDL's name, and scores its
 * nodes as Neo4j does, reading the index's side table of packed embeddings where its record names one. Each test has a
 * graph of its own in one file, so the indexes are its alone.
 */
describe('db.index.vector.queryNodes compiled on SQLite (#980)', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-query-nodes-'));
    const file = path.join(folder, 'q.db');
    const registry = new ModelRegistry();
    let graphs = 0;

    interface Graph {
        name: string;
        pm: PersistenceManager;
        tpm: PersistenceManager;
        gom: StatelessGraphObjectManager;
        cypher(text: string, parameters?: Record<string, any>, pm?: PersistenceManager): Promise<any[]>;
        search(
            name: string,
            k?: string | number,
            vector?: string,
            parameters?: Record<string, any>,
            pm?: PersistenceManager
        ): Promise<[string, number][]>;
        sql(text: string): Promise<any[]>;
    }

    /** A graph of its own in the file, and the managers over it. */
    const graph = (): Graph => {
        const name = `vqn${++graphs}`;
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: file, defaultGraphPath: name })
            .register(name);
        const factory = new PersistenceManagerFactory(
            DatabaseRegistry.getInstance(),
            TransactionContextHolder.getInstance()
        );
        const pm = factory.get(name, 'NON_TRANSACTIONAL');
        const made: Graph = {
            name,
            pm,
            tpm: factory.get(name, 'TRANSACTIONAL'),
            gom: new StatelessGraphObjectManager(pm, new SqliteBackend(new SqliteGraph(name)), registry),
            cypher: async (text, parameters = {}, on = pm) =>
                on.query<any>(new QuerySpecification({ text, language: 'CYPHER' }).bind(parameters)),
            search: async (index, k, vector, parameters = {}, on = pm) =>
                made.cypher(searchOf(index, k, vector), parameters, on),
            sql: async (text) => pm.query<any>(new QuerySpecification(text))
        };
        return made;
    };

    afterAll(async () => {
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('should find an index the schema API made by its name, and score by cosine as Neo4j does', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.cypher(CHUNKS);
        expectScored(await g.search("'Chunk_embedding_vector'"), [
            ['a', 1.0],
            ['c', 0.8]
        ]);
        expectScored(await g.search("'Chunk_embedding_vector'", 10), [
            ['a', 1.0],
            ['c', 0.8],
            ['b', 0.5],
            ['g', 0.0]
        ]);
    });

    it("should find an index Neo4j's DDL made by the DDL's name, and by the name the schema API gives it", async () => {
        const g = graph();
        await g.pm.execute(new QuerySpecification({ text: DDL, language: 'CYPHER' }));
        await g.cypher(CHUNKS);
        expectScored(await g.search("'chunk_cos'"), [
            ['a', 1.0],
            ['c', 0.8]
        ]);
        expectScored(await g.search("'Chunk_embedding_vector'"), [
            ['a', 1.0],
            ['c', 0.8]
        ]);
    });

    it('should score by euclidean as Neo4j does, k and the vector bound as parameters, and refuse an index named by one', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Place', 'embedding', 3, 'EUCLIDEAN'));
        await g.cypher(CHUNKS);
        expectScored(await g.search("'Place_embedding_vector'", '$k', '$vector', { k: 2, vector: [0, 0, 0] }), [
            ['q', 1.0],
            ['r', 0.25]
        ]);
        // The index's table is read as the statement is compiled, so its name is written, not bound.
        await expect(g.search('$name', 2, '[1.0, 0.0, 0.0]', { name: 'Place_embedding_vector' })).rejects.toThrow(
            'with its index named by a string'
        );
    });

    it('should search inside a transaction on its connection, finding the nodes written in it, and leave it open', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await inDrivineContext()
            .withTransaction({ rollback: true })
            .run(async () => {
                await g.tpm.execute(new QuerySpecification({ text: CHUNKS, language: 'CYPHER' }));
                // Twice: the catalog's read leaves the transaction as it was.
                for (let i = 0; i < 2; i++) {
                    expectScored(await g.search("'Chunk_embedding_vector'", 2, undefined, {}, g.tpm), [
                        ['a', 1.0],
                        ['c', 0.8]
                    ]);
                }
                await g.tpm.execute(
                    new QuerySpecification({
                        text: "CREATE (:Chunk {id: 'h', embedding: [1.0, 0.1, 0.0]})",
                        language: 'CYPHER'
                    })
                );
                expect(
                    (await g.search("'Chunk_embedding_vector'", 2, undefined, {}, g.tpm)).map((it) => it[0])
                ).toEqual(['a', 'h']);
            });
        expect(await g.search("'Chunk_embedding_vector'")).toEqual([]);
    });

    it('should refuse a cursor over the search, as over any Cypher on SQLite, which a query compiles', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        const connection = await DatabaseRegistry.getInstance().connectionProvider(g.name)!.connect();
        try {
            await expect(
                connection.openCursor(
                    new CursorSpecification({ text: searchOf("'Chunk_embedding_vector'"), language: 'CYPHER' })
                )
            ).rejects.toThrow(/CYPHER is not run on SQLite by a cursor/);
        } finally {
            await connection.release();
        }
    });

    it('should refuse an index the graph has not made, or has dropped', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.cypher(CHUNKS);
        await expect(g.search("'missing'")).rejects.toThrow("The index 'missing' does not exist");
        expect((await g.search("'Chunk_embedding_vector'")).length).toBe(2);
        await g.gom.indexes.drop(vectorIndex('Chunk', 'embedding', 3));
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
    });

    it('should refuse a k or a vector Neo4j fails', async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await expect(g.search("'Chunk_embedding_vector'", '2.0')).rejects.toThrow(
            'takes a whole number of neighbours, not 2.0'
        );
        await expect(g.search("'Chunk_embedding_vector'", 0)).rejects.toThrow(
            'takes a number of neighbours from 1 to 2147483647, not 0'
        );
        await expect(g.search("'Chunk_embedding_vector'", 2, '[1.0, 0.0]')).rejects.toThrow(
            'is of vectors of 3 dimensions, and the query vector has 2'
        );
    });

    it('should refuse a search on a graph whose catalog is not there, as one of an index not made', async () => {
        const g = graph();
        await g.cypher(CHUNKS);
        await g.sql(`DROP TABLE IF EXISTS ${g.name}_schema`);
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
    });

    it("should read the index's side table where its record names one, with the nodes queued since by their JSON", async () => {
        const g = graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.cypher(CHUNKS);
        const table: string = (
            await g.sql(
                `SELECT object_name AS "table" FROM ${g.name}_schema WHERE kind = 'VECTOR_INDEX' AND label = 'Chunk'`
            )
        )[0].table;
        expect(table).toMatch(new RegExp(`^${g.name}_v2_Chunkembedding_`));
        const queued = async (): Promise<number> => Number((await g.sql(`SELECT COUNT(*) AS n FROM ${table}_q`))[0].n);
        const expected: [string, number][] = [
            ['a', 1.0],
            ['c', 0.8],
            ['b', 0.5]
        ];
        // Queued: each node's JSON.
        expect(await queued()).toBeGreaterThan(0);
        expectScored(await g.search("'Chunk_embedding_vector'", 3), expected);
        // Caught up by the object manager's search: the side table.
        expect((await g.gom.loadNearest(Chunk, [1, 0, 0], { topK: 3 })).map((it) => it.value.id)).toEqual([
            'a',
            'c',
            'b'
        ]);
        expect(await queued()).toBe(0);
        expectScored(await g.search("'Chunk_embedding_vector'", 3), expected);
        // What the search scores is the packed embedding: one packed by hand otherwise is read as it is.
        await g.sql(
            `UPDATE ${table} SET embedding = drivine_vector_pack('[0.0, 0.0, 1.0]', 3) WHERE nid = ` +
                `(SELECT nid FROM ${g.name}_node WHERE props ->> '$.id' = 'a')`
        );
        expectScored(await g.search("'Chunk_embedding_vector'", 3), [
            ['c', 0.8],
            // Ties by the node's id: a was made before b.
            ['a', 0.5],
            ['b', 0.5]
        ]);
        // A node written since is queued, and measured by its JSON beside the packed ones.
        await g.cypher("CREATE (:Chunk {id: 'h', embedding: [1.0, 0.0, 0.0]})");
        expect(await queued()).toBe(1);
        expectScored(await g.search("'Chunk_embedding_vector'", 2), [
            ['h', 1.0],
            ['c', 0.8]
        ]);
        // A side table dropped by hand, its record left, is searched through each node's JSON.
        await g.sql(`DROP TABLE ${table}`);
        expectScored(await g.search("'Chunk_embedding_vector'", 2), [
            ['a', 1.0],
            ['h', 1.0]
        ]);
    });

    /**
     * The Cypher spec's vector.yaml, on SQLite: each step of db.index.vector.queryNodes gives the rows it says, every number
     * within 1e-6 and a run of rows that score alike in any order, as the file compares them; a step whose `error` is
     * Neo4j's fails. A step the file says SQL stores give otherwise `today` (SEARCH, vector.similarity) is run and checked
     * not to give its rows, so its hold here comes off once the module compiles it. Run through each index's side table,
     * queued and caught up.
     */
    describe("the Cypher spec's vector.yaml", () => {
        let g: Graph;

        beforeAll(async () => {
            g = graph();
            await vectorSpecGraph(g.pm);
        });

        it.each([
            ['queued', false],
            ['caught up', true]
        ])('should give each step its rows, %s', async (_, caughtUp) => {
            const tables: { table: string }[] = await g.sql(
                `SELECT object_name AS "table" FROM ${g.name}_schema WHERE kind = 'VECTOR_INDEX' ORDER BY label`
            );
            expect(tables.length).toBe(2);
            if (caughtUp) {
                // Each side table caught up, as the object manager's search of its index catches it up.
                await g.gom.loadNearest(Chunk, [1, 0, 0], { topK: 1 });
                await g.gom.loadNearest(Place, [1, 0, 0], { topK: 1 });
            }
            for (const { table } of tables) {
                const queued = Number((await g.sql(`SELECT COUNT(*) AS n FROM ${table}_q`))[0].n);
                expect([table, queued > 0]).toEqual([table, !caughtUp]);
            }
            const { compared, failed, held }: VectorSpecRun = await runVectorSpec('sqlite', async (text, parameters) =>
                g.cypher(text, parameters)
            );
            expect([compared > 15, failed > 5, held > 10]).toEqual([true, true, true]);
        });
    });
});
