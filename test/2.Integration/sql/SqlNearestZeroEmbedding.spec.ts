import {
    backendFor,
    DatabaseRegistry,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    StatelessGraphObjectManager,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import { SqlSeed, sqlPersistenceManager, sqlStores } from '../support/SqlStores';

// Oracle makes a vector index's side table, its trigger and its index, and Postgres an HNSW index, in each beforeAll.
jest.setTimeout(120_000);

/**
 * Each fragment's first label is its own, which the vector index of a fragment is made on: no index of another
 * fragment's answers its search. The second, `ZeroNorm`, which no index is made on, is the suite's, to clear.
 */
@NodeFragment({ labels: ['ZeroNormUnindexed', 'ZeroNorm'] })
class Unindexed {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

@NodeFragment({ labels: ['ZeroNormIndexed', 'ZeroNorm'] })
class Indexed {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

@NodeFragment({ labels: ['ZeroNormEuclidean', 'ZeroNorm'] })
class Euclidean {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3, similarity: 'EUCLIDEAN' }) embedding?: number[];
}

@NodeFragment({ labels: ['ZeroNormEuclideanIndexed', 'ZeroNorm'] })
class EuclideanIndexed {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3, similarity: 'EUCLIDEAN' }) embedding?: number[];
}

/** An all-zero embedding, whose cosine is undefined, beside three of a length. */
const EMBEDDINGS: Record<string, number[]> = {
    zero: [0, 0, 0],
    north: [1, 0, 0],
    'north-east': [0.8, 0.6, 0],
    up: [0, 0, 1]
};

/** Wide enough that every node is measured, approximate or not. */
const TOP_K = 10;

/**
 * An all-zero embedding has no cosine with any vector: Postgres's and Oracle's hand-written searches measured it as NaN,
 * which sorts above every number, so it came first, ranked #1 (liberation-data/drivine4j#1035). The shared module's plan
 * leaves it out of a cosine search, as Neo4j's cosine index does, measured or through the index, and keeps it in a
 * Euclidean one, where it is as far as any vector of its distance. pgvector's HNSW index holds no zero vector under
 * cosine, so on Postgres only a search the index doesn't answer met one; Oracle's side table holds it, so it met one
 * either way.
 */
describe.each(sqlStores())('A nearest search on $name with an all-zero embedding', (store) => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;
    let seed: SqlSeed;
    const unindexed = vectorIndex('ZeroNormUnindexed', 'embedding', 3);
    const made = [
        vectorIndex('ZeroNormIndexed', 'embedding', 3),
        vectorIndex('ZeroNormEuclideanIndexed', 'embedding', 3, 'EUCLIDEAN')
    ];

    const ids = (hits: { value: { id: string } }[]): string[] => hits.map((it) => it.value.id);

    beforeAll(async () => {
        pm = sqlPersistenceManager(store);
        gom = new StatelessGraphObjectManager(pm, backendFor(store.type), new ModelRegistry());
        seed = new SqlSeed(pm, store, 'ZeroNorm');
        await seed.prepare();
        await seed.clear();
        // The indexes first: on Postgres making one makes pgvector's extension, which a search without one reads too.
        for (const spec of made) {
            await gom.indexes.ensure(spec);
        }
        await gom.indexes.drop(unindexed);
        for (const type of [Unindexed, Indexed, Euclidean, EuclideanIndexed]) {
            await gom.saveAll(
                Object.entries(EMBEDDINGS).map(([id, embedding]) => Object.assign(new type(), { id, embedding }))
            );
        }
    });

    afterAll(async () => {
        await seed.clear();
        for (const spec of made) {
            await gom.indexes.drop(spec);
        }
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
    });

    it('should leave out an all-zero embedding by cosine where no index answers the search, the nearest first', async () => {
        // No index of the label is recorded, so the search measures every node.
        const backend = backendFor(store.type);
        const lookup =
            backend.vectorIndexTable?.('ZeroNormUnindexed', 'embedding', 3) ??
            backend.vectorIndex!('ZeroNormUnindexed', 'embedding').statement;
        expect(await pm.query(lookup.spec())).toEqual([]);
        const hits = await gom.loadNearest(Unindexed, [1, 0, 0], { topK: TOP_K });
        // On the hand-written searches, Postgres's and Oracle's gave ['zero', 'north', 'north-east', 'up'].
        expect(ids(hits)).toEqual(['north', 'north-east', 'up']);
        expect(hits.map((it) => it.score)).toEqual([
            expect.closeTo(1, 4),
            expect.closeTo((1 + 0.8) / 2, 4),
            expect.closeTo(0.5, 4)
        ]);
    });

    it('should leave out an all-zero embedding by cosine through the index', async () => {
        // The index made for the label is recorded, so the search goes through it.
        const backend = backendFor(store.type);
        const lookup =
            backend.vectorIndexTable?.('ZeroNormIndexed', 'embedding', 3) ??
            backend.vectorIndex!('ZeroNormIndexed', 'embedding').statement;
        expect(await pm.query(lookup.spec())).toHaveLength(1);
        const hits = await gom.loadNearest(Indexed, [1, 0, 0], { topK: TOP_K });
        // On Oracle's hand-written search through the index, ['zero', 'north', 'north-east', 'up'].
        expect(ids(hits)).toEqual(['north', 'north-east', 'up']);
        expect(hits.every((it) => Number.isFinite(it.score))).toBe(true);
    });

    it('should leave out an all-zero embedding by cosine from a wider search, filtered and trimmed', async () => {
        const hits = await gom.loadNearest(Unindexed, [1, 0, 0], {
            topK: 1,
            searchK: TOP_K,
            where: (q) => q.id.neq('north')
        });
        expect(ids(hits)).toEqual(['north-east']);
    });

    it('should keep an all-zero embedding by Euclidean, as Neo4j does, measured and through the index', async () => {
        for (const type of [Euclidean, EuclideanIndexed]) {
            const hits = await gom.loadNearest(type, [1, 0, 0], { topK: TOP_K });
            expect(ids(hits)).toEqual(['north', 'north-east', 'zero', 'up']);
            // 1 / (1 + d²): the all-zero embedding is 1 from the vector.
            expect(hits[2].score).toBeCloseTo(0.5, 4);
        }
    });
});
