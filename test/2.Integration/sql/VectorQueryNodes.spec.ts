import {
    backendFor,
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    DatabaseType,
    inDrivineContext,
    ModelRegistry,
    NodeFragment,
    NodeId,
    OracleGraph,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    StatelessGraphObjectManager,
    TransactionContextHolder,
    vectorIndex
} from '@liberation-data/drivine';
import { SqlStore, sqlStores } from '../support/SqlStores';
import { runVectorSpec, VectorSpecRun, vectorSpecGraph } from '../support/VectorSpec';

// A graph of its own for each test: on Oracle its tables, property graph and functions are made for each.
jest.setTimeout(180_000);

const TOLERANCE = 1e-6;

@NodeFragment({ labels: ['Chunk'] })
class Chunk {
    @NodeId() id: string;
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

/** The labels whose vector indexes a test makes: on Oracle each one's side table is dropped with the graph. */
const LABELS = ['Chunk', 'Place', 'Alpha', 'Beta', 'Gamma'];

const searchOf = (name: string, k: string | number = 2, vector = '[1.0, 0.0, 0.0]'): string =>
    `CALL db.index.vector.queryNodes(${name}, ${k}, ${vector}) YIELD node, score RETURN node.id, score`;

/** `[id, score]` rows alike: the same ids in the same order, each score within 1e-6. */
function expectScored(actual: [string, number][], expected: [string, number][]): void {
    expect(actual.map((it) => it[0])).toEqual(expected.map((it) => it[0]));
    expected.forEach(([id, score], i) => {
        if (Math.abs(Number(actual[i][1]) - score) > TOLERANCE) {
            throw new Error(`${id} scores ${actual[i][1]}, not ${score}, in ${JSON.stringify(actual)}`);
        }
    });
}

/**
 * Neo4j's `CALL db.index.vector.queryNodes(name, k, vector)` on each SQL store, through a persistence manager: compiled
 * by the shared module given the graph's vector indexes as its catalog records them (liberation-data/drivine#980,
 * drivine-cypher-spec#160, drivine4j#1013), so a search finds an index made through the schema API by its name, and one
 * Neo4j's DDL made by the DDL's name, and scores its nodes as Neo4j does: (1 + cos) / 2 by cosine, 1 / (1 + d²) by
 * euclidean. An index the graph has not made is refused as Neo4j refuses one that doesn't exist, and so is a `k` or a
 * vector Neo4j fails. Each test has a graph of its own, so the indexes are its alone. Ported from drivine4j's
 * VectorQueryNodesCrossEngineTest, itself from drivine-python's `test_vector_query_nodes.py`.
 */
describe.each(sqlStores())('db.index.vector.queryNodes compiled on $name (#980)', (store: SqlStore) => {
    const registry = new ModelRegistry();
    const made: string[] = [];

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
        count(pm?: PersistenceManager): Promise<number>;
    }

    /** A graph of its own, made, and the managers over it. */
    const graph = async (): Promise<Graph> => {
        const name = `vqn${Math.floor(Math.random() * 2 ** 31).toString(36)}`;
        made.push(name);
        const connection = `${store.name}_${name}`;
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({ ...ConnectionPropertiesFromEnv(store.name), defaultGraphPath: name })
            .register(connection);
        const factory = new PersistenceManagerFactory(
            DatabaseRegistry.getInstance(),
            TransactionContextHolder.getInstance()
        );
        const pm = factory.get(connection, 'NON_TRANSACTIONAL');
        const it: Graph = {
            name,
            pm,
            tpm: factory.get(connection, 'TRANSACTIONAL'),
            gom: new StatelessGraphObjectManager(pm, backendFor(store.type, name), registry),
            cypher: async (text, parameters = {}, on = pm) =>
                on.query<any>(new QuerySpecification({ text, language: 'CYPHER' }).bind(parameters)),
            search: async (index, k, vector, parameters = {}, on = pm) =>
                it.cypher(searchOf(index, k, vector), parameters, on),
            sql: async (text) => pm.query<any>(new QuerySpecification(text)),
            count: async (on = pm) => Number((await it.cypher('MATCH (n:Chunk) RETURN count(n)', {}, on))[0])
        };
        // The object manager's first statement makes the graph's tables and its catalog.
        await it.gom.count(Chunk);
        return it;
    };

    /** The SQL that records `aliases`, a JSON list, as the aliases of the vector index of `label` in `g`'s catalog. */
    const aliased = (g: Graph, label: string, aliases: string): string =>
        store.type === DatabaseType.POSTGRES
            ? `UPDATE ${g.name}_schema SET details = jsonb_set(details, '{aliases}', '${aliases}'::jsonb) ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : store.type === DatabaseType.ORACLE
            ? `UPDATE ${g.name}_schema SET details = JSON_MERGEPATCH(details, '{"aliases": ${aliases}}') ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : `UPDATE ${g.name}_schema SET details = json_set(details, '$.aliases', json('${aliases}')) ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`;

    /** The SQL that records `value`, JSON, as the `key` of the details of the vector index of `label` in `g`'s catalog. */
    const detailed = (g: Graph, label: string, key: string, value: string): string =>
        store.type === DatabaseType.POSTGRES
            ? `UPDATE ${g.name}_schema SET details = jsonb_set(details, '{${key}}', '${value}'::jsonb) ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : store.type === DatabaseType.ORACLE
            ? `UPDATE ${g.name}_schema SET details = JSON_MERGEPATCH(details, '{"${key}": ${value}}') ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : `UPDATE ${g.name}_schema SET details = json_set(details, '$.${key}', json('${value}')) ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`;

    /** The SQL that takes the similarity out of the details of `g`'s record of the vector index of `label`. */
    const unmeasured = (g: Graph, label: string): string =>
        store.type === DatabaseType.POSTGRES
            ? `UPDATE ${g.name}_schema SET details = details - 'similarity' ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : store.type === DatabaseType.ORACLE
            ? `UPDATE ${g.name}_schema SET details = JSON_TRANSFORM(details, REMOVE '$.similarity') ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`
            : `UPDATE ${g.name}_schema SET details = json_remove(details, '$.similarity') ` +
              `WHERE kind = 'VECTOR_INDEX' AND label = '${label}'`;

    /** The SQL that drops `g`'s catalog table. */
    const dropCatalog = (g: Graph): string =>
        store.type === DatabaseType.ORACLE ? `DROP TABLE ${g.name}_schema PURGE` : `DROP TABLE ${g.name}_schema`;

    /** Drops the graph `name`, and what was made beside it: its tables, side tables and functions. */
    const drop = async (pm: PersistenceManager, name: string): Promise<void> => {
        const run = async (sql: string): Promise<any[]> => pm.query<any>(new QuerySpecification(sql));
        if (store.type === DatabaseType.POSTGRES) {
            // CASCADE: the store's functions return a row of its node table.
            await run(`DROP TABLE IF EXISTS ${name}_edge, ${name}_node, ${name}_schema CASCADE`);
            const functions = await run(
                `SELECT p.oid::regprocedure::text AS "f" FROM pg_proc p WHERE p.pronamespace = ` +
                    `current_schema()::regnamespace AND p.proname LIKE '${name}\\_%'`
            );
            for (const it of functions) {
                await run(`DROP FUNCTION IF EXISTS ${it.f ?? it} CASCADE`);
            }
        } else if (store.type === DatabaseType.ORACLE) {
            const oracle = new OracleGraph(name);
            for (const sql of [
                `DROP PROPERTY GRAPH IF EXISTS ${name}`,
                ...LABELS.map((label) => `DROP TABLE IF EXISTS ${oracle.vectors(label, 'embedding')} PURGE`),
                `DROP TABLE IF EXISTS ${name}_edge PURGE`,
                // CASCADE CONSTRAINTS: a side table of a label this list doesn't name refers to the node table.
                `DROP TABLE IF EXISTS ${name}_node CASCADE CONSTRAINTS PURGE`,
                `DROP TABLE IF EXISTS ${name}_schema PURGE`
            ]) {
                await run(sql);
            }
            const functions = await run(
                `SELECT object_name AS "f" FROM user_objects WHERE object_type = 'FUNCTION' ` +
                    `AND object_name LIKE UPPER('${name}\\_%') ESCAPE '\\'`
            );
            for (const it of functions) {
                await run(`DROP FUNCTION "${it.f ?? it}"`);
            }
        } else {
            // The side tables of the indexes and their queues, with their triggers.
            const tables = await run(
                `SELECT name AS "t" FROM sqlite_master WHERE type = 'table' AND name LIKE '${name}\\_%' ESCAPE '\\'`
            );
            for (const it of tables) {
                await run(`DROP TABLE IF EXISTS "${it.t ?? it}"`);
            }
        }
    };

    afterAll(async () => {
        if (made.length === 0) {
            return;
        }
        const pm = new PersistenceManagerFactory(
            DatabaseRegistry.getInstance(),
            TransactionContextHolder.getInstance()
        ).get(`${store.name}_${made[0]}`, 'NON_TRANSACTIONAL');
        const failed: unknown[] = [];
        for (const name of made) {
            // Each graph's tables are dropped even where another's drop fails; the first failure is thrown after.
            await drop(pm, name).catch((e: unknown) => failed.push(e));
        }
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        if (failed.length > 0) {
            throw failed[0];
        }
    });

    it('should find an index the schema API made by its name, and score by cosine as Neo4j does', async () => {
        const g = await graph();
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
        const g = await graph();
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
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Place', 'embedding', 3, 'EUCLIDEAN'));
        await g.cypher(CHUNKS);
        expectScored(await g.search("'Place_embedding_vector'", '$k', '$vector', { k: 2, vector: [0, 0, 0] }), [
            ['q', 1.0],
            ['r', 0.25]
        ]);
        // The index is found as the statement is compiled, so its name is written, not bound.
        await expect(g.search('$name', 2, '[1.0, 0.0, 0.0]', { name: 'Place_embedding_vector' })).rejects.toThrow(
            'with its index named by a string'
        );
    });

    it('should refuse an index the graph has not made, as Neo4j refuses one that does not exist', async () => {
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.cypher(CHUNKS);
        await expect(g.search("'missing'")).rejects.toThrow("The index 'missing' does not exist");
    });

    it("should refuse an index whose record's similarity is a list or a map, not a name, as one not made", async () => {
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.gom.indexes.ensure(vectorIndex('Place', 'embedding', 3));
        await g.cypher(CHUNKS);
        await g.sql(detailed(g, 'Chunk', 'similarity', '["COSINE"]'));
        await g.sql(detailed(g, 'Place', 'similarity', '{"name": "COSINE"}'));
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
        await expect(g.search("'Place_embedding_vector'")).rejects.toThrow(
            "The index 'Place_embedding_vector' does not exist"
        );
    });

    it("should refuse an index whose record's similarity is empty text, as one not made, not measured by cosine", async () => {
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.gom.indexes.ensure(vectorIndex('Other', 'embedding', 3));
        await g.cypher(CHUNKS);
        await g.sql(detailed(g, 'Chunk', 'similarity', '""'));
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
        expect((await g.search("'Other_embedding_vector'", 1)).map(([id]) => id)).toEqual(['o']);
    });

    it("should refuse an index whose record's size is true, or a number only a double rounds to a whole one", async () => {
        // Each store writes the details' number as its text, read exactly, as drivine4j reads it.
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.gom.indexes.ensure(vectorIndex('Place', 'embedding', 3));
        await g.gom.indexes.ensure(vectorIndex('Other', 'embedding', 3));
        await g.cypher(CHUNKS);
        await g.sql(detailed(g, 'Chunk', 'dimensions', 'true'));
        await g.sql(detailed(g, 'Place', 'dimensions', '3.0000000000000000001'));
        await g.sql(detailed(g, 'Other', 'dimensions', '3.0'));
        await expect(g.search("'Chunk_embedding_vector'", 2, '[1.0]')).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
        await expect(g.search("'Place_embedding_vector'")).rejects.toThrow(
            "The index 'Place_embedding_vector' does not exist"
        );
        expect((await g.search("'Other_embedding_vector'", 1)).map(([id]) => id)).toEqual(['o']);
    });

    it('should search an index whose record has no similarity by cosine', async () => {
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await g.cypher(CHUNKS);
        await g.sql(unmeasured(g, 'Chunk'));
        expectScored(await g.search("'Chunk_embedding_vector'"), [
            ['a', 1.0],
            ['c', 0.8]
        ]);
    });

    it('should refuse a k or a vector Neo4j fails', async () => {
        const g = await graph();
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

    it('should refuse a search on a graph whose catalog is not there as one of an index not made', async () => {
        const g = await graph();
        await g.cypher(CHUNKS);
        await g.sql(dropCatalog(g));
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow(
            "The index 'Chunk_embedding_vector' does not exist"
        );
    });

    it('should search inside a transaction on its connection, and leave the transaction to go on', async () => {
        const g = await graph();
        await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
        await inDrivineContext()
            .withTransaction({ rollback: true })
            .run(async () => {
                await g.cypher(CHUNKS, {}, g.tpm);
                // The catalog is read on the transaction's connection, so the search finds the nodes written in it;
                // and the transaction goes on after. Twice: the read leaves it as it was.
                for (let i = 0; i < 2; i++) {
                    expectScored(await g.search("'Chunk_embedding_vector'", 2, undefined, {}, g.tpm), [
                        ['a', 1.0],
                        ['c', 0.8]
                    ]);
                }
            });
        expect(await g.search("'Chunk_embedding_vector'")).toEqual([]);
    });

    it("should leave the caller's transaction to go on and commit where a search is refused for want of a catalog", async () => {
        const g = await graph();
        await g.sql(dropCatalog(g));
        await inDrivineContext()
            .withTransaction()
            .run(async () => {
                await g.cypher("CREATE (:Chunk {id: 't1', embedding: [1.0, 0.0, 0.0]})", {}, g.tpm);
                await expect(g.search("'Chunk_embedding_vector'", 2, undefined, {}, g.tpm)).rejects.toThrow(
                    "The index 'Chunk_embedding_vector' does not exist"
                );
                await g.cypher("CREATE (:Chunk {id: 't2', embedding: [0.0, 1.0, 0.0]})", {}, g.tpm);
                expect(await g.count(g.tpm)).toBe(2);
            });
        expect(await g.count()).toBe(2);
    });

    it("should fail only the search where the catalog's read fails, and leave the caller's transaction to go on and commit", async () => {
        const g = await graph();
        // A table of the catalog's name that isn't one: the catalog is there, and its read fails. On Postgres a
        // statement that fails ends the transaction it is in, unless it ran in a savepoint.
        await g.sql(dropCatalog(g));
        await g.sql(`CREATE TABLE ${g.name}_schema (x INT)`);
        await inDrivineContext()
            .withTransaction()
            .run(async () => {
                await g.cypher("CREATE (:Chunk {id: 't1', embedding: [1.0, 0.0, 0.0]})", {}, g.tpm);
                await expect(g.search("'Chunk_embedding_vector'", 2, undefined, {}, g.tpm)).rejects.toThrow();
                await g.cypher("CREATE (:Chunk {id: 't2', embedding: [0.0, 1.0, 0.0]})", {}, g.tpm);
                expect(await g.count(g.tpm)).toBe(2);
            });
        expect(await g.count()).toBe(2);
    });

    it('should find an index made or dropped since the last search as it now is', async () => {
        const g = await graph();
        await g.cypher(CHUNKS);
        const spec = vectorIndex('Chunk', 'embedding', 3);
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow('does not exist');
        await g.gom.indexes.ensure(spec);
        expectScored(await g.search("'Chunk_embedding_vector'"), [
            ['a', 1.0],
            ['c', 0.8]
        ]);
        await g.gom.indexes.drop(spec);
        await expect(g.search("'Chunk_embedding_vector'")).rejects.toThrow('does not exist');
    });

    it('should find an alias two records carry on the record read first, an unnamed one first, then by name byte by byte', async () => {
        const g = await graph();
        for (const label of ['Alpha', 'Beta', 'Gamma']) {
            await g.gom.indexes.ensure(vectorIndex(label, 'embedding', 3));
        }
        // Byte by byte "B_vec" comes before "a_vec", which a collation of a language puts first; and a record of no
        // name, which an earlier version wrote, answers to its default name and is read first.
        await g.sql(`UPDATE ${g.name}_schema SET name = 'a_vec' WHERE kind = 'VECTOR_INDEX' AND label = 'Alpha'`);
        await g.sql(`UPDATE ${g.name}_schema SET name = 'B_vec' WHERE kind = 'VECTOR_INDEX' AND label = 'Beta'`);
        await g.sql(`UPDATE ${g.name}_schema SET name = NULL WHERE kind = 'VECTOR_INDEX' AND label = 'Gamma'`);
        await g.sql(aliased(g, 'Alpha', '["shared"]'));
        await g.sql(aliased(g, 'Beta', '["shared", "shared2"]'));
        await g.sql(aliased(g, 'Gamma', '["shared2"]'));
        await g.cypher(
            "CREATE (:Alpha {id: 'alpha', embedding: [1.0, 0.0, 0.0]}), (:Beta {id: 'beta', embedding: [1.0, 0.0, 0.0]}), " +
                "(:Gamma {id: 'gamma', embedding: [1.0, 0.0, 0.0]})"
        );
        const ids = async (name: string): Promise<string[]> => (await g.search(`'${name}'`)).map((it) => it[0]);
        expect(await ids('shared')).toEqual(['beta']);
        expect(await ids('shared2')).toEqual(['gamma']);
        expect(await ids('a_vec')).toEqual(['alpha']);
        expect(await ids('Gamma_embedding_vector')).toEqual(['gamma']);
    });

    if (store.type === DatabaseType.POSTGRES) {
        it('should find an index whose HNSW index was dropped through its record, and measure every node of the label', async () => {
            const g = await graph();
            await g.gom.indexes.ensure(vectorIndex('Chunk', 'embedding', 3));
            await g.cypher(CHUNKS);
            const [index] = await g.sql(
                `SELECT object_name AS "made" FROM ${g.name}_schema WHERE kind = 'VECTOR_INDEX'`
            );
            await g.sql(`DROP INDEX ${index.made ?? index}`);
            // The schema listing leaves out a record whose object is gone; a search reads the record as it is.
            expect((await g.gom.indexes.list('VECTOR')).filter((it) => it.label === 'Chunk')).toEqual([]);
            expectScored(await g.search("'Chunk_embedding_vector'"), [
                ['a', 1.0],
                ['c', 0.8]
            ]);
        });
    }

    /**
     * The Cypher spec's vector.yaml on the store (see runVectorSpec). SQLite's own suite runs it through each index's
     * side table, queued and caught up (SqliteVectorQueryNodes.spec).
     */
    if (store.type !== DatabaseType.SQLITE) {
        it("should give each step of the Cypher spec's vector.yaml its rows", async () => {
            const g = await graph();
            await vectorSpecGraph(g.pm);
            const { compared, failed, held }: VectorSpecRun = await runVectorSpec(
                store.type === DatabaseType.POSTGRES ? 'postgres' : 'oracle',
                async (text, parameters) => g.cypher(text, parameters)
            );
            expect([compared > 15, failed > 5, held > 10]).toEqual([true, true, true]);
        });
    }
});
