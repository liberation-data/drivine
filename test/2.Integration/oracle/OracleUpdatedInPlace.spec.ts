import {
    backendFor,
    DatabaseRegistry,
    DatabaseType,
    ModelRegistry,
    NodeFragment,
    NodeId,
    NodeLabels,
    NullPolicy,
    PersistenceManager,
    PropertyBag,
    QuerySpecification,
    StatelessGraphObjectManager
} from '@liberation-data/drivine';
import { describeOnOracle, oraclePersistenceManager } from '../support/Oracle';

jest.setTimeout(120_000);

const Property = (): PropertyDecorator => () => undefined;

@NodeFragment({ labels: ['InPlaceBag', 'InPlace'] })
class Bagged {
    @NodeId() id: string;
    @Property() name?: string;
    @Property() bio?: string;
    @PropertyBag() meta: Record<string, any> = {};
}

@NodeFragment({ labels: ['InPlaceOpen', 'InPlace'] })
class OpenLabelled {
    @NodeId() id: string;
    @Property() name?: string;
    @Property() bio?: string;
    @NodeLabels() labels: string[] = [];
}

/**
 * A save that clears the properties it isn't given, and `update()`, read the properties the node holds first
 * (OracleBackend.heldProperties) for a class with a property bag or open labels. Oracle 23.26.4 hands back a document
 * updated in place as OSON version 2 even re-encoded, which node-oracledb 7.0.1 failed to read (NJS-126), and the next
 * statement on the pool then failed with ORA-01002 (liberation-data/drivine#908, oracle/node-oracledb#1796).
 * node-oracledb 26.1.0 reads it. On the pinned 23.26.3 image this passes either way: run it with ORACLE_TEST_IMAGE set
 * to a 23.26.4 image to see the fix.
 */
describeOnOracle('A save after an update in place on Oracle', () => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;
    let next = 0;
    const cypher = async (text: string, parameters: Record<string, any> = {}): Promise<any[]> =>
        pm.query(new QuerySpecification({ text, language: 'CYPHER' }).bind(parameters));

    beforeAll(async () => {
        pm = oraclePersistenceManager();
        gom = new StatelessGraphObjectManager(pm, backendFor(DatabaseType.ORACLE), new ModelRegistry());
        await cypher('MATCH (n:InPlace) DETACH DELETE n');
    });

    afterAll(async () => {
        await cypher('MATCH (n:InPlace) DETACH DELETE n');
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
    });

    /** A node of `type` saved, then updated in place by a Cypher SET, as any statement that changes it does. */
    const updatedInPlace = async (type: typeof Bagged | typeof OpenLabelled): Promise<string> => {
        const id = `in-place-${++next}`;
        const node: any = Object.assign(new type(), { id, name: 'Ada', bio: 'b0' });
        if (node instanceof Bagged) {
            node.meta = { a: 'one', b: 'two' };
        } else {
            node.labels = ['One'];
        }
        await gom.save(node);
        await cypher('MATCH (n:InPlace {id: $id}) SET n.bio = $bio', { id, bio: 'g'.repeat(400) });
        return id;
    };

    const stored = async (id: string): Promise<any> =>
        (await cypher('MATCH (n:InPlace {id: $id}) RETURN {name: n.name, bio: n.bio}', { id }))[0];

    describe.each([
        ['a property bag', Bagged],
        ['open labels', OpenLabelled]
    ])('of a class with %s', (_, type: any) => {
        it('should save with NullPolicy.CLEAR, and the next statement on the pool should run', async () => {
            const id = await updatedInPlace(type);
            const loaded: any = await gom.load(type, id);
            await gom.save(Object.assign(loaded, { name: 'Grace' }), { nullPolicy: NullPolicy.CLEAR });
            expect(await stored(id)).toEqual({ name: 'Grace', bio: 'g'.repeat(400) });
            await gom.save(Object.assign(loaded, { name: 'Edsger' }), { nullPolicy: NullPolicy.CLEAR });
            expect(await stored(id)).toEqual({ name: 'Edsger', bio: 'g'.repeat(400) });
        });

        it('should update(), and the next statement on the pool should run', async () => {
            const id = await updatedInPlace(type);
            await gom.update<any>(type, id, (it: any) => {
                it.name = 'Grace';
            });
            expect(await stored(id)).toEqual({ name: 'Grace', bio: 'g'.repeat(400) });
            await gom.update<any>(type, id, (it: any) => {
                it.name = 'Edsger';
            });
            expect(await stored(id)).toEqual({ name: 'Edsger', bio: 'g'.repeat(400) });
        });
    });
});
