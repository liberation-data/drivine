import {
    backendFor,
    DatabaseRegistry,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    rangeIndex,
    StatelessGraphObjectManager,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import { SqlSeed, sqlPersistenceManager, sqlStores } from '../support/SqlStores';

jest.setTimeout(300_000);

/**
 * A nearest search through the vector index, filtered by a property a range index of the label holds. On Oracle the
 * module's plan joins the index's side table back to the node table key to key (`c.nid = k.nid`), where the compiler's
 * own joins compare `a = b + 0 AND b = a + 0`: compared column to column, Oracle may drop the join and read another row
 * by the key it dropped, or end the server process, where a filter reads an indexed property. Each hit must be a node
 * of the filter, in order, scored as its own embedding is from the vector.
 */
@NodeFragment({ labels: ['SameKeyProbe'] })
class Probe {
    @NodeId() id: string;
    category: string;
    rank: number;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

const COUNT = 200;
const cosine = (a: number[], b: number[]): number => {
    const dot = a.reduce((s, x, i) => s + x * b[i], 0);
    const norm = (v: number[]): number => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return (1 + dot / (norm(a) * norm(b))) / 2;
};

describe.each(sqlStores())('A nearest search on $name through the index, filtered by an indexed property', (store) => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;
    let seed: SqlSeed;
    const vectors = vectorIndex('SameKeyProbe', 'embedding', 3);
    const categories = rangeIndex('SameKeyProbe', 'category');
    const ranks = rangeIndex('SameKeyProbe', 'rank');
    const nodes: Probe[] = [];

    beforeAll(async () => {
        pm = sqlPersistenceManager(store);
        gom = new StatelessGraphObjectManager(pm, backendFor(store.type), new ModelRegistry());
        seed = new SqlSeed(pm, store, 'SameKeyProbe');
        await seed.prepare();
        await seed.clear();
        for (const spec of [vectors, categories, ranks]) {
            await gom.indexes.ensure(spec);
        }
        for (let i = 0; i < COUNT; i++) {
            const angle = (i / COUNT) * Math.PI;
            nodes.push(
                Object.assign(new Probe(), {
                    id: `p${String(i).padStart(3, '0')}`,
                    category: ['a', 'b', 'c', 'd'][i % 4],
                    rank: i,
                    embedding: [Math.cos(angle), Math.sin(angle), (i % 7) / 10]
                })
            );
        }
        await gom.saveAll(nodes);
    });

    afterAll(async () => {
        await seed.clear();
        for (const spec of [vectors, categories, ranks]) {
            await gom.indexes.drop(spec);
        }
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
    });

    const byId = (id: string): Probe => nodes.find((it) => it.id === id)!;
    const check = (hits: { value: Probe; score: number }[], keep: (p: Probe) => boolean, vector: number[]): void => {
        for (const hit of hits) {
            const node = byId(hit.value.id);
            expect(keep(node)).toBe(true);
            expect(hit.value.category).toEqual(node.category);
            expect(hit.value.rank).toEqual(node.rank);
            expect(hit.score).toBeCloseTo(cosine(node.embedding!, vector), 4);
        }
        for (let i = 1; i < hits.length; i++) {
            expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score - 1e-9);
        }
    };

    it('should find the index recorded', async () => {
        const backend = backendFor(store.type);
        const lookup =
            backend.vectorIndexTable?.('SameKeyProbe', 'embedding', 3) ??
            backend.vectorIndex!('SameKeyProbe', 'embedding').statement;
        expect(await pm.query(lookup.spec())).toHaveLength(1);
    });

    it.each([
        ['an equality on the indexed category', { where: (q: any) => q.category.eq('a') }, (p: Probe) => p.category === 'a'],
        ['a range on the indexed rank', { where: (q: any) => q.rank.gt(150) }, (p: Probe) => p.rank > 150],
        [
            'Cypher on the indexed category',
            { where: 'n.category = $c', bindings: { c: 'b' } },
            (p: Probe) => p.category === 'b'
        ]
    ])('should give only nodes of %s, each scored as its own embedding', async (_name, filter, keep) => {
        let found = 0;
        for (const vector of [
            [1, 0, 0],
            [0, 1, 0.3],
            [-0.5, 0.5, 0.1],
            [-1, 0.1, 0]
        ]) {
            const hits = await gom.loadNearest(Probe, vector, { topK: 10, searchK: 80, ...(filter as any) });
            check(hits as any, keep, vector);
            found += hits.length;
        }
        // A search near a vector finds the nodes near it: across the vectors, each filter keeps some.
        expect(found).toBeGreaterThan(0);
    });
});
