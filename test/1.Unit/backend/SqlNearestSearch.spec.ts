import {
    ModelRegistry,
    NodeFragment,
    NodeId,
    OracleBackend,
    OracleGraph,
    PostgresBackend,
    PostgresGraph,
    TargetModel,
    VectorIndex
} from '@liberation-data/drivine';
import type { GraphBackend, NearestSearch } from '@/backend/GraphBackend';

@NodeFragment({ labels: ['Note', 'Kept'] })
class Note {
    @NodeId() id: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

/**
 * Each store's test that an embedding has a length, which the shared module's plan adds to a cosine search, of the node
 * measured (`c`), and through the index (`s`). A cosine of an all-zero embedding is undefined: Postgres and Oracle gave
 * NaN, which sorts first, so the node was ranked first (liberation-data/drivine4j#1035). Neo4j's cosine index leaves it
 * out; by Euclidean it is measured as any other node.
 */
const LENGTH_TESTS = {
    postgres: {
        measured: `vector_norm(CAST(CAST((c.props -> 'embedding') AS text) AS vector(3))) > 0`,
        indexed: `vector_norm(CAST(CAST((s.props -> 'embedding') AS text) AS vector(3))) > 0`
    },
    oracle: {
        measured: `VECTOR_NORM(TO_VECTOR(JSON_QUERY(c.props, '$.embedding' RETURNING CLOB))) > 0`,
        indexed: 'WHERE VECTOR_NORM(s.embedding) > 0'
    }
};

/**
 * A nearest search on Postgres and Oracle is the shared module's plan, as on SQLite (#1013): the module's candidates,
 * each node's own row, filtered, ordered and cut here, and the query vector bound under the name the plan gives it.
 */
/** A store whose search is tested: its backend, what its catalog gives of an index made, and the vector as it binds it. */
interface Store {
    store: 'postgres' | 'oracle';
    backend: GraphBackend;
    table: string;
    bound: string | number[];
}

describe.each<Store>([
    {
        store: 'postgres',
        backend: new PostgresBackend(new PostgresGraph()),
        // What the catalog gives of an index made: on Postgres the size of the embeddings it holds.
        table: '3',
        // pgvector reads a vector from its text: node-postgres would send a list as an array's text, `{1,0,0}`.
        bound: '[1,0,0]'
    },
    {
        store: 'oracle',
        backend: new OracleBackend(new OracleGraph()),
        // On Oracle, the index's table, which the module names itself as it made it.
        table: 'drivine_v2_Noteembedding_1a2b3c',
        bound: [1, 0, 0]
    }
])('A nearest search on $store from the shared module', ({ store, backend, table, bound }: Store) => {
    const note: TargetModel = { kind: 'NODE_FRAGMENT', model: new ModelRegistry().fragment(Note) };
    const search: NearestSearch = {
        label: 'Note',
        property: 'embedding',
        similarity: 'COSINE',
        k: 5,
        dimensions: 3,
        vector: [1, 0, 0]
    };

    it('should leave out an all-zero embedding by cosine, measured and through the index (drivine4j#1035)', () => {
        expect(backend.nearest(note, search).text).toContain(LENGTH_TESTS[store].measured);
        expect(backend.nearest(note, { ...search, table }).text).toContain(LENGTH_TESTS[store].indexed);
    });

    it('should keep an all-zero embedding by Euclidean, as Neo4j does', () => {
        const euclidean = { ...search, similarity: 'EUCLIDEAN' as const };
        for (const it of [euclidean, { ...euclidean, table }]) {
            expect(backend.nearest(note, it).text).not.toMatch(/vector_norm|VECTOR_NORM/);
        }
    });

    it("should bind the vector under the plan's name, as the store reads it, and the plan's own parameters", () => {
        const statement = backend.nearest(note, search);
        expect(statement.text).toContain('$_cy_vec1');
        expect(statement.text).not.toContain('$_vector');
        expect(statement.bindings).toEqual({ _cy_vec1: bound, _cy_vec2: 5 });
    });

    it("should read the hit from the module's candidate, its own row, with no second join of the node table", () => {
        const text = backend.nearest(note, { ...search, threshold: true, k: 20, limit: 2 }).text;
        expect(text).toContain('\nFROM (SELECT c.nid, c.labels, c.props, c.stamp, ');
        expect(text).toMatch(/\) n_\nWHERE n_\.score >= \$_threshold\nORDER BY n_\.score DESC, n_\.nid\nFETCH FIRST 2 ROWS ONLY$/);
        expect(text).not.toContain(' JOIN drivine_node n_');
    });

    it("should search through the index only where it was made for the vector's size", () => {
        const through = backend.nearest(note, { ...search, table }).text;
        expect(through).toMatch(store === 'postgres' ? /AS vector\(3\)\) AS distance/ : /FETCH APPROX FIRST/);
        // Oracle's catalog gives no index of another size (see vectorIndexTable); Postgres's gives the size it holds.
        if (store === 'postgres') {
            expect(backend.nearest(note, { ...search, table: '4' }).text).not.toContain('AS distance');
        }
    });

    it('should refuse a search without the size of its vector, which the module plans by', () => {
        expect(() => backend.nearest(note, { ...search, dimensions: undefined })).toThrow(
            `A nearest search on ${store === 'postgres' ? 'Postgres' : 'Oracle'} gives the size of its vector.`
        );
    });
});
