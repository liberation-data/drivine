import { Neo4jResultMapper } from '@/connection/neo4j/Neo4jResultMapper';
import { Neo4jSpecCompiler } from '@/connection/neo4j/Neo4jSpecCompiler';
import { QuerySpecification } from '@/query/QuerySpecification';
import { GraphObjectMapper, ModelRegistry, NodeFragment, NodeId } from '@liberation-data/drivine';
import neo4j from 'neo4j-driver';

@NodeFragment({ labels: ['Tally'] })
class Tally {
    @NodeId() id: bigint;
    count?: number;
}

// A whole number Neo4j's or Memgraph's driver gives as an Integer (#942).
describe('Neo4jResultMapper.toNative of a whole number', () => {
    const mapper = new Neo4jResultMapper();

    it('is a number where a JavaScript number holds it exactly', () => {
        expect(mapper.toNative(neo4j.int(7))).toBe(7);
        expect(mapper.toNative(neo4j.int(-7))).toBe(-7);
        expect(mapper.toNative(neo4j.int(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
        expect(mapper.toNative(neo4j.int(Number.MIN_SAFE_INTEGER))).toBe(Number.MIN_SAFE_INTEGER);
    });

    it('is a bigint of its digits past 2^53, either sign, as the SQL stores give one', () => {
        // A node's id on Neo4j 2026.11's block format.
        expect(mapper.toNative(neo4j.int('1152931400211497015'))).toBe(BigInt('1152931400211497015'));
        expect(mapper.toNative(neo4j.int('9007199254740992'))).toBe(BigInt('9007199254740992'));
        expect(mapper.toNative(neo4j.int('-9007199254740993'))).toBe(BigInt('-9007199254740993'));
        expect(mapper.toNative(neo4j.int('9223372036854775807'))).toBe(BigInt('9223372036854775807'));
        expect(mapper.toNative(neo4j.int('-9223372036854775808'))).toBe(BigInt('-9223372036854775808'));
    });

    it('is so in a list, a map and a node, at any depth', () => {
        const big = neo4j.int('9007199254740993');
        expect(mapper.toNative([neo4j.int(1), [big]])).toEqual([1, [BigInt('9007199254740993')]]);
        expect(mapper.toNative({ a: { b: big }, c: neo4j.int(2) })).toEqual({
            a: { b: BigInt('9007199254740993') },
            c: 2
        });
        const node = new neo4j.types.Node(big, ['Thing'], { id: big, n: neo4j.int(3) }, 'element');
        expect(mapper.toNative(node)).toEqual({ id: BigInt('9007199254740993'), n: 3 });
    });

    it('is bound as read, a bigint the driver sends as an integer, so a read id finds its node again', () => {
        const read = mapper.toNative(neo4j.int('1152931400211497015'));
        const spec = new QuerySpecification({ text: 'MATCH (n) WHERE id(n) = $id RETURN n', language: 'CYPHER' }).bind({
            id: read,
            ids: [read]
        });
        expect(new Neo4jSpecCompiler(spec).formattedParams()).toEqual({
            id: BigInt('1152931400211497015'),
            ids: [BigInt('1152931400211497015')]
        });
    });

    it('is loaded by the object manager as the model declares the field, a bigint or the nearest number', () => {
        const big = neo4j.int('9007199254740993');
        const node = new neo4j.types.Node(big, ['Tally'], { id: big, count: big }, 'element');
        const loaded = new GraphObjectMapper().fragment<Tally>(new ModelRegistry().fragment(Tally), {
            props: mapper.toNative(node),
            labels: ['Tally']
        });
        expect(loaded.id).toBe(BigInt('9007199254740993'));
        expect(loaded.count).toBe(9007199254740992);
    });
});
