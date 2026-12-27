import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DatabaseRegistry,
    DatabaseType,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    SqliteBackend,
    StatelessGraphObjectManager,
    TargetModel,
    TransactionContextHolder,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import type { NearestSearch } from '@/backend/GraphBackend';
import type { VectorIndex as FoundIndex } from '@/cypher/SharedCypherCompiler';

jest.setTimeout(60_000);

const DIMENSIONS = 16;

@NodeFragment({ labels: ['Chunk'] })
class Chunk {
    @NodeId() id: string;
    @VectorIndex({ dimensions: DIMENSIONS }) embedding?: number[];
}

@NodeFragment({ labels: ['Packed'] })
class Packed {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

@NodeFragment({ labels: ['Dollar'] })
class Dollar {
    @NodeId() id: string;
    @VectorIndex({ dimensions: DIMENSIONS, similarity: 'EUCLIDEAN' }) $e?: number[];
}

@NodeFragment({ labels: ['Legacy'] })
class Legacy {
    @NodeId() id: string;
    @VectorIndex({ dimensions: DIMENSIONS }) embedding?: number[];
}

/** Numbers from a seed, the same on every run: mulberry32. */
function seeded(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const random = seeded(834);
const embedding = (size: number = DIMENSIONS): number[] => Array.from({ length: size }, () => random() * 2 - 1);

/**
 * A vector index on SQLite is a side table of each node's embedding packed, with a queue of the nodes written since it
 * was caught up (liberation-data/drivine-cypher-spec#834): the module's `VectorSideTableTest`, `VectorSideSearchTest` and
 * the in-place build, run through Drivine for TypeScript. A search through the table finds what a search of each node's
 * JSON finds, each score within 1e-6 (the table holds 32-bit floats, as Neo4j's index does), before its catch-up, after
 * it, and beside nodes written since.
 */
describe('a SQLite vector index’s side table (liberation-data/drivine-cypher-spec#834)', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-vector-'));
    const NAME = 'vector-side';
    const registry = new ModelRegistry();
    const backend = new SqliteBackend();
    const target = (type: any): TargetModel => ({ kind: 'NODE_FRAGMENT', model: registry.fragment(type) });
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;

    const sql = async (text: string, bindings: Record<string, any> = {}): Promise<any[]> =>
        pm.query<any>(new QuerySpecification(text).bind(bindings));

    const cypher = async (text: string): Promise<any[]> =>
        pm.query<any>(new QuerySpecification({ text, language: 'CYPHER' }));

    const insert = async (labels: string[], props: Record<string, any>): Promise<void> => {
        await sql(`INSERT INTO drivine_node (labels, props) VALUES ($labels, $props)`, {
            labels: JSON.stringify(labels),
            props: JSON.stringify(props)
        });
    };

    /** What the catalog records of the index on the label's property, as the object manager looks it up. */
    const found = async (label: string, property: string): Promise<FoundIndex | undefined> => {
        const lookup = backend.vectorIndex(label, property);
        return lookup.found(await pm.query(lookup.statement.spec()));
    };

    const queued = async (table: string): Promise<number> =>
        Number((await sql(`SELECT COUNT(*) AS n FROM ${table}_q`))[0].n);

    /**
     * The nearest search of `vector`, through what the catalog records (`index`) or each node's JSON (none), its catch-up
     * run first where `caughtUp`, or the search run as it is: `[id, score]`, best first.
     */
    const nearest = async (
        type: any,
        vector: number[],
        options: Partial<NearestSearch> & { property?: string },
        index?: FoundIndex,
        caughtUp = true
    ): Promise<[string, number][]> => {
        const statement = backend.nearest(target(type), {
            label: options.partitionLabel ?? registry.fragment(type).labels[0],
            property: 'embedding',
            similarity: 'COSINE',
            k: 10,
            dimensions: vector.length,
            vector,
            index,
            ...options
        });
        const spec = statement.spec({ _threshold: 0 });
        if (!caughtUp) {
            spec._searchCatchUp = undefined;
        }
        const rows = await pm.query<any>(spec);
        return rows.map((it: any) => [it.value.props.id, it.score]);
    };

    /** Two searches' hits alike: each score within 1e-6, and the same ids, which ties within 1e-6 may order either way. */
    const expectAlike = (byJson: [string, number][], bySide: [string, number][], what: string): void => {
        expect([what, bySide.length]).toEqual([what, byJson.length]);
        byJson.forEach(([, score], i) => {
            if (Math.abs(score - bySide[i][1]) > 1e-6) {
                throw new Error(`${what}: ${JSON.stringify(byJson[i])} against ${JSON.stringify(bySide[i])}`);
            }
        });
        expect([what, new Set(bySide.map((it) => it[0]))]).toEqual([what, new Set(byJson.map((it) => it[0]))]);
    };

    beforeAll(async () => {
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: path.join(folder, 'v.db') })
            .register(NAME);
        pm = new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance()).get(
            NAME,
            'NON_TRANSACTIONAL'
        );
        gom = new StatelessGraphObjectManager(pm, backend, registry);
        // Make the store.
        await gom.saveAll([Object.assign(new Chunk(), { id: '0', embedding: embedding() })]);
    });

    afterAll(async () => {
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('should hold, once caught up, what packing every node of the label gives, after each kind of write', async () => {
        await cypher(
            "CREATE (:Packed {id: 'a', embedding: [1.0, 0.0, 0.0]}), (:Packed {id: 'b', embedding: [0.1, 0.2, 0.3]}), " +
                "(:Packed {id: 'short', embedding: [1.0, 2.0]}), (:Packed {id: 'text', embedding: 'x'}), " +
                "(:PackedOther {id: 'o', embedding: [1.0, 1.0, 1.0]}), (:Packed {id: 'none'})"
        );
        await gom.indexes.ensure(vectorIndex('Packed', 'embedding', 3));
        const index = (await found('Packed', 'embedding'))!;
        expect(index).toEqual({ dimensions: 3, table: expect.stringMatching(/^drivine_v2_Packedembedding_/) });
        const table = index.table!;
        const expectPacked = async (after: string): Promise<void> => {
            // The search catches the table up first, as the object manager's does.
            await nearest(Packed, [1, 0, 0], {}, index);
            const reference = await sql(
                `SELECT c.nid, hex(drivine_vector_pack(c.props -> '$."embedding"', 3)) AS packed FROM drivine_node c ` +
                    `WHERE instr(c.labels, '"Packed"') > 0 AND drivine_vector_pack(c.props -> '$."embedding"', 3) ` +
                    `IS NOT NULL ORDER BY c.nid`
            );
            expect([after, await sql(`SELECT nid, hex(embedding) AS packed FROM ${table} ORDER BY nid`)]).toEqual([
                after,
                reference
            ]);
            expect([after, await queued(table)]).toEqual([after, 0]);
        };
        await expectPacked('the index was made over the nodes there');
        const writes: [string, string][] = [
            ['a node made', "CREATE (:Packed {id: 'c', embedding: [0.0, 1.0, 0.0]})"],
            ['an embedding set', "MATCH (n:Packed {id: 'a'}) SET n.embedding = [0.5, 0.5, 0.0]"],
            ['an embedding set to another size', "MATCH (n:Packed {id: 'b'}) SET n.embedding = [1.0]"],
            ['an embedding set where there was none', "MATCH (n:Packed {id: 'none'}) SET n.embedding = [0.0, 0.0, 1.0]"],
            ['an embedding removed', "MATCH (n:Packed {id: 'c'}) REMOVE n.embedding"],
            ['another property set', "MATCH (n:Packed {id: 'a'}) SET n.title = 'kept'"],
            ['a label added', "MATCH (n:PackedOther {id: 'o'}) SET n:Packed"],
            ['a label removed', "MATCH (n:Packed {id: 'a'}) REMOVE n:Packed"],
            ['a node deleted', "MATCH (n:Packed {id: 'none'}) DETACH DELETE n"]
        ];
        for (const [what, statement] of writes) {
            await cypher(statement);
            await expectPacked(what);
        }
        // The object manager's own writes.
        await gom.save(Object.assign(new Packed(), { id: 'saved', embedding: [0.3, 0.3, 0.3] }));
        await gom.save(Object.assign(new Packed(), { id: 'saved', embedding: [0.3, 0.0, 0.9] }));
        await expectPacked("the object manager's saves");
        // A plain sqlite3's writes, which run no host function: the triggers queue them all the same.
        await sql(`INSERT INTO drivine_node (labels, props) VALUES ('["Packed"]', '{"id": "p", "embedding": [2.0, 0.0, 0.0]}')`);
        await sql(
            `UPDATE drivine_node SET props = json_set(props, '$.embedding', json('[0.0, 2.0, 0.0]')) ` +
                `WHERE props ->> '$.id' = 'p'`
        );
        await expectPacked("a plain sqlite3's writes");
        await sql(`UPDATE drivine_node SET labels = '["PackedOther"]' WHERE props ->> '$.id' = 'p'`);
        await expectPacked("a plain sqlite3's label taken off");
        // INSERT OR REPLACE deletes the row it replaces without its delete trigger: the insert's queues the node all the same.
        await sql(
            `INSERT OR REPLACE INTO drivine_node (nid, labels, props, stamp) SELECT nid, labels, ` +
                `json_set(props, '$.embedding', json('[0.0, 0.0, 3.0]')), stamp FROM drivine_node WHERE props ->> '$.id' = 'saved'`
        );
        await expectPacked("a plain sqlite3's INSERT OR REPLACE");
    });

    describe('a search through the side table', () => {
        let index: FoundIndex;

        beforeAll(async () => {
            for (let i = 1; i <= 300; i++) {
                await insert(['Chunk'], { id: `c${i}`, embedding: embedding() });
            }
            await insert(['Chunk'], { id: 'zeros', embedding: Array(DIMENSIONS).fill(0) });
            await insert(['Chunk'], { id: 'two', embedding: [1, 2] });
            await insert(['Chunk'], { id: 'two-b', embedding: [2, 1] });
            await insert(['Other'], { id: 'other', embedding: embedding() });
            await insert(['Chunk'], { id: 'text', embedding: 'text' });
            await gom.indexes.ensure(vectorIndex('Chunk', 'embedding', DIMENSIONS));
            index = (await found('Chunk', 'embedding'))!;
        });

        it('should find what the JSON’s finds, before its catch-up, after it, and beside nodes written since', async () => {
            const vector = embedding();
            const table = index.table!;
            expect(await queued(table)).toBeGreaterThan(0);
            for (const similarity of ['COSINE', 'EUCLIDEAN'] as const) {
                const byJson = await nearest(Chunk, vector, { similarity });
                expect(byJson.length).toBe(10);
                expectAlike(byJson, await nearest(Chunk, vector, { similarity }, index, false), `${similarity}, queued`);
            }
            expect(await queued(table)).toBeGreaterThan(0);
            for (const similarity of ['COSINE', 'EUCLIDEAN'] as const) {
                const byJson = await nearest(Chunk, vector, { similarity });
                expectAlike(byJson, await nearest(Chunk, vector, { similarity }, index), `${similarity}, caught up`);
                expect(await queued(table)).toBe(0);
            }
            // Each node of 16 numbers, the first saved and the one of zeros among them, which a cosine search leaves out.
            expect(Number((await sql(`SELECT COUNT(*) AS n FROM ${table}`))[0].n)).toBe(302);
            // Written since: queued, measured by their JSON beside the packed ones.
            for (let i = 301; i <= 316; i++) {
                await insert(['Chunk'], { id: `c${i}`, embedding: embedding() });
            }
            await sql(`UPDATE drivine_node SET props = json_set(props, '$.embedding', json($e)) WHERE props ->> '$.id' = 'c7'`, {
                e: JSON.stringify(vector)
            });
            expect(await queued(table)).toBe(17);
            for (const similarity of ['COSINE', 'EUCLIDEAN'] as const) {
                const byJson = await nearest(Chunk, vector, { similarity, k: 30, limit: 12 });
                expect(byJson[0][0]).toEqual('c7');
                expectAlike(
                    byJson,
                    await nearest(Chunk, vector, { similarity, k: 30, limit: 12 }, index, false),
                    `${similarity}, written since`
                );
            }
        });

        it('should find through the object manager what the JSON’s search finds, filtered and cut alike', async () => {
            const vector = embedding();
            const byJson = await nearest(Chunk, vector, { k: 25, limit: 7, threshold: true, where: "n_.props ->> '$.id' <> 'c3'" });
            const loaded = await gom.loadNearest(Chunk, vector, { topK: 7, searchK: 25, threshold: 0, where: "n.id <> 'c3'" });
            expectAlike(
                byJson,
                loaded.map((it) => [it.value.id, it.score]),
                'loadNearest'
            );
        });

        it("should measure each node's JSON for a vector of another size than the index's, as Postgres does", async () => {
            const statement = backend.nearest(target(Chunk), {
                label: 'Chunk',
                property: 'embedding',
                similarity: 'COSINE',
                k: 5,
                dimensions: 2,
                index
            });
            expect(statement.catchUp).toBeUndefined();
            expect(statement.text).not.toContain(index.table!);
            expect((await nearest(Chunk, [1, 2], { k: 5 }, index)).map((it) => it[0])).toEqual(['two', 'two-b']);
            expect((await gom.loadNearest(Chunk, [1, 2], { topK: 5 })).map((it) => it.value.id)).toEqual(['two', 'two-b']);
        });

        it("should search a partition through its label's side table, whose catch-up packs that label's nodes", async () => {
            for (let i = 1; i <= 60; i++) {
                await insert(['Chunk', i % 2 === 0 ? 'TenantA' : 'TenantB'], { id: `t${i}`, embedding: embedding() });
            }
            await gom.indexes.ensure(vectorIndex('TenantA', 'embedding', DIMENSIONS));
            const tenant = (await found('TenantA', 'embedding'))!;
            expect(tenant.table).toMatch(/^drivine_v2_TenantAembedding_/);
            const vector = embedding();
            const byJson = await nearest(Chunk, vector, { partitionLabel: 'TenantA', k: 8 });
            expect(byJson.every(([id]) => Number(id.substring(1)) % 2 === 0)).toBe(true);
            expectAlike(byJson, await nearest(Chunk, vector, { partitionLabel: 'TenantA', k: 8 }, tenant, false), 'queued');
            expectAlike(byJson, await nearest(Chunk, vector, { partitionLabel: 'TenantA', k: 8 }, tenant), 'caught up');
            expect(Number((await sql(`SELECT COUNT(*) AS n FROM ${tenant.table}`))[0].n)).toBe(30);
            const loaded = await gom.loadNearest(Chunk, vector, { topK: 8, partitionLabel: 'TenantA' });
            expectAlike(
                byJson,
                loaded.map((it) => [it.value.id, it.score]),
                'loadNearest of a partition'
            );
        });
    });

    it('should pack and search a property whose name begins with a dollar at the key it is held under', async () => {
        await gom.saveAll(
            Array.from({ length: 40 }, (_, i) => Object.assign(new Dollar(), { id: `d${i}`, $e: embedding() }))
        );
        // Store layout 2 holds `$e` under `$$e`.
        expect((await sql(`SELECT props ->> '$."$$e"' IS NOT NULL AS held FROM drivine_node WHERE props ->> '$.id' = 'd0'`))[0].held).toBe(1);
        await gom.indexes.ensure(vectorIndex('Dollar', '$e', DIMENSIONS, 'EUCLIDEAN'));
        const index = (await found('Dollar', '$e'))!;
        expect(index.table).toBeDefined();
        const vector = embedding();
        const options = { property: '$e', similarity: 'EUCLIDEAN' as const, k: 5 };
        const byJson = await nearest(Dollar, vector, options);
        expect(byJson.length).toBe(5);
        expectAlike(byJson, await nearest(Dollar, vector, options, index), 'a dollar property, caught up');
        expect(Number((await sql(`SELECT COUNT(*) AS n FROM ${index.table}`))[0].n)).toBe(40);
        const loaded = await gom.loadNearest(Dollar, vector, { topK: 5 });
        expectAlike(
            byJson,
            loaded.map((it) => [it.value.id, it.score]),
            'loadNearest of a dollar property'
        );
    });

    it('should build a vector index an earlier version recorded alone in place at the next ensure, keeping its name', async () => {
        for (let i = 1; i <= 50; i++) {
            await insert(['Legacy'], { id: `l${i}`, embedding: embedding() });
        }
        // As a version before #834 made it: the record alone, of form 2.
        await sql(
            `INSERT INTO drivine_schema (kind, label, properties, name, object_name, details) VALUES ('VECTOR_INDEX', ` +
                `'Legacy', '["embedding"]', 'Legacy_embedding_vector', NULL, ` +
                `'{"form": 2, "dimensions": ${DIMENSIONS}, "similarity": "COSINE"}')`
        );
        expect(await found('Legacy', 'embedding')).toEqual({ dimensions: DIMENSIONS });
        const vector = embedding();
        const before = await nearest(Legacy, vector, {}, await found('Legacy', 'embedding'));
        expect(before.length).toBe(10);
        const ensured = await gom.indexes.ensure(vectorIndex('Legacy', 'embedding', DIMENSIONS));
        expect(ensured.status).toEqual('ALREADY_MATCHING');
        const index = (await found('Legacy', 'embedding'))!;
        expect(index.table).toMatch(/^drivine_v2_Legacyembedding_/);
        expect(
            await sql(`SELECT name, object_name, details FROM drivine_schema WHERE label = 'Legacy' AND kind = 'VECTOR_INDEX'`)
        ).toEqual([
            {
                name: 'Legacy_embedding_vector',
                object_name: index.table,
                details: `{"form":3,"dimensions":${DIMENSIONS},"similarity":"COSINE"}`
            }
        ]);
        expect(await queued(index.table!)).toBe(50);
        expectAlike(before, await nearest(Legacy, vector, {}, index), 'built in place');
        expect(Number((await sql(`SELECT COUNT(*) AS n FROM ${index.table}`))[0].n)).toBe(50);
        // Ensured again, as a second process would: nothing changes, and nothing is queued.
        expect((await gom.indexes.ensure(vectorIndex('Legacy', 'embedding', DIMENSIONS))).status).toEqual(
            'ALREADY_MATCHING'
        );
        expect(await queued(index.table!)).toBe(0);
    });

    it("should refuse a side table that isn't a name Drivine makes, and search each node's JSON where the table is gone", async () => {
        await expect(nearest(Chunk, embedding(), {}, { dimensions: DIMENSIONS, table: 'drivine_v2_x; DROP TABLE drivine_node' })).rejects.toThrow(
            "The vector index's side table 'drivine_v2_x; DROP TABLE drivine_node' isn't a name Drivine makes."
        );
        const index = (await found('Packed', 'embedding'))!;
        await sql(`DROP TABLE ${index.table}`);
        expect(await found('Packed', 'embedding')).toEqual({ dimensions: 3 });
        expect((await gom.loadNearest(Packed, [1, 0, 0], { topK: 1 })).length).toBe(1);
    });
});
