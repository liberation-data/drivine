import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DatabaseRegistry,
    DatabaseType,
    GraphObjectManagerFactory,
    NodeFragment,
    NodeId,
    nodeRef,
    PersistenceManagerFactory,
    rangeIndex,
    SchemaCatalog,
    SchemaManager,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger';
import { NodeIdIndexCheck } from '@/schema/NodeIdIndexCheck';

jest.setTimeout(30_000);

@NodeFragment({ labels: ['UsedTicket'] })
class UsedTicket {
    @NodeId() id: string;
    seat?: string;
}

@NodeFragment({ labels: ['UsedVenue'] })
class UsedVenue {
    @NodeId() id: string;
}

/**
 * A fragment saved to a database no catalog names it on is warned of there, where its saves scan the label, as on the
 * database whose catalog names it (#858). Two SQLite graphs, `a` and `b`, stand for two databases. drivine4j's
 * SqliteNodeIdUsedTest.
 */
describe('the unindexed @NodeId warning on the databases a fragment is used on', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-used-'));
    let warnings: string[];

    beforeAll(() => {
        for (const graph of ['a', 'b']) {
            DatabaseRegistry.getInstance()
                .builder()
                .withProperties({
                    databaseType: DatabaseType.SQLITE,
                    host: '',
                    databaseName: path.join(folder, `${graph}.db`),
                    defaultGraphPath: graph
                })
                .register(graph);
        }
    });

    afterAll(() => {
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    beforeEach(() => {
        NodeIdIndexCheck.reset();
        warnings = [];
        jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation((message: any) => {
            if (/UsedTicket|UsedVenue/.test(String(message))) {
                warnings.push(String(message));
            }
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        NodeIdIndexCheck.reset();
    });

    it('should warn of a fragment catalogued for one database and saved to another on both', async () => {
        const factory = new GraphObjectManagerFactory(
            new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance())
        );
        const schema = new SchemaManager(factory, {
            catalogs: [
                // UsedTicket's id is left without its index on a, whose catalogs make another item; b's names another label only.
                SchemaCatalog.fromFragments(undefined, UsedTicket)
                    .withoutNodeIdIndexes()
                    .forDatabase('a')
                    .named('tickets'),
                SchemaCatalog.of(rangeIndex('Elsewhere', 'code')).forDatabase('a').named('other-a'),
                SchemaCatalog.of(rangeIndex('Elsewhere', 'code')).forDatabase('b').named('other')
            ]
        });
        await schema.enforce();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/ On database 'a'\.$/);

        const ticket = new UsedTicket();
        ticket.id = 't1';
        await factory.get('b').save(ticket);
        expect(warnings).toHaveLength(2);
        expect(warnings[1]).toMatch(/ On database 'b'\.$/);
    });

    it('should take each operation of a manager, its edges and its groups as a use on its database', async () => {
        const factory = new GraphObjectManagerFactory(
            new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance())
        );
        const b = factory.get('b');
        const ticket = (): UsedTicket => Object.assign(new UsedTicket(), { id: 't1' });
        const venue = Object.assign(new UsedVenue(), { id: 'v1' });
        await b.saveAll([ticket(), venue]);
        const ticketRef = nodeRef(UsedTicket, 't1');
        const operations: [string, () => Promise<unknown>, boolean?][] = [
            // A search of a class with no such index is refused, its class used all the same.
            ['loadNearest', async () => b.loadNearest(UsedTicket, [1, 0], { topK: 1 }).catch(() => [])],
            ['loadMatching', async () => b.loadMatching(UsedTicket, 'a', { topK: 1 }).catch(() => [])],
            ['loadAll', async () => b.loadAll(UsedTicket)],
            ['load', async () => b.load(UsedTicket, 't1')],
            ['count', async () => b.count(UsedTicket)],
            ['save', async () => b.save(ticket())],
            ['saveAll', async () => b.saveAll([ticket()])],
            ['create', async () => b.create(ticket())],
            ['update', async () => b.update(UsedTicket, 't1', () => undefined)],
            ['patch', async () => b.patch(UsedTicket, 't1', { set: { seat: 'A1' } })],
            ['patchAll', async () => b.patchAll([ticket()], { only: ['seat'] })],
            ['delete', async () => b.delete(UsedTicket, 'none')],
            ['deleteAll', async () => b.deleteAll(UsedTicket, "n.id = 'none'")],
            ['relate', async () => b.edges.relate(nodeRef(UsedVenue, 'v1'), ticketRef, 'SOLD'), true],
            ['unrelate', async () => b.edges.unrelate(nodeRef(UsedVenue, 'v1'), ticketRef, 'SOLD'), true],
            ['unrelateAll', async () => b.edges.unrelateAll(ticketRef, 'SOLD')],
            [
                'loadRelated',
                async () => b.edges.loadRelated(nodeRef(UsedVenue, 'v1'), 'SOLD', undefined, UsedTicket),
                true
            ],
            ['groups', async () => b.groups.countBy(UsedTicket, 'id')]
        ];
        const missed: string[] = [];
        for (const [name, operation, usesVenue = false] of operations) {
            NodeIdIndexCheck.reset();
            warnings = [];
            NodeIdIndexCheck.managed();
            NodeIdIndexCheck.catalogued(
                new Map([
                    ['a', ['UsedTicket', 'UsedVenue']],
                    ['b', []]
                ])
            );
            NodeIdIndexCheck.listed('a', [{ kind: 'RANGE', label: 'UsedTicket', properties: ['id'] }]);
            NodeIdIndexCheck.listed('b', []);
            await operation();
            const usedOnB = (type: string): boolean =>
                warnings.some((it) => it.includes(`of ${type} `) && it.endsWith(" On database 'b'."));
            // The other node an edge operation names is used too, and no class an operation doesn't name.
            if (!usedOnB('UsedTicket') || usedOnB('UsedVenue') !== usesVenue) {
                missed.push(name);
            }
        }
        expect(missed).toEqual([]);
    });
});
