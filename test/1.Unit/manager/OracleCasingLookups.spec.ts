import {
    CaseInsensitive,
    count,
    key,
    ModelRegistry,
    NodeFragment,
    NodeId,
    OracleBackend,
    OracleGraph,
    PersistenceManager,
    QuerySpecification,
    StatelessGraphObjectManager
} from '@liberation-data/drivine';
import { casingFunctions } from '@/backend/oracle/OracleStoredFunctions';

@NodeFragment({ labels: ['CasedAccount'] })
class CasedAccount {
    @NodeId() id: string;
    @CaseInsensitive() email?: string;
    name?: string;
}

/**
 * A manager on Oracle whose statements are kept, not run, and whose session may call the graph's functions of casing as
 * `callable` says, counted in `asked`.
 */
function manager(callable: boolean): { gom: StatelessGraphObjectManager; ran: string[]; asked: () => number } {
    const ran: string[] = [];
    let asked = 0;
    const pm = {
        database: 'oracle-casing-lookups',
        // A statement written twice, the patch's block that writes the copies, as the session that may not call them runs it.
        query: async (spec: QuerySpecification<any>) => {
            ran.push(spec._casingInline && !callable ? spec._casingInline.text() : spec.statement.text);
            return Promise.resolve([]);
        },
        getOne: async (spec: QuerySpecification<any>) => {
            ran.push(spec._casingInline && !callable ? spec._casingInline.text() : spec.statement.text);
            return Promise.resolve(0);
        }
    } as unknown as PersistenceManager;
    const gom = new StatelessGraphObjectManager(pm, new OracleBackend(new OracleGraph()), new ModelRegistry());
    // The schema connection the manager asks on: a record of no copies filled in, and the session's answer.
    (gom as any).schemaExecutor = () => ({
        run: async () => Promise.resolve([]),
        casingStored: async () => {
            asked++;
            return Promise.resolve(callable);
        }
    });
    return { gom, ran, asked: () => asked };
}

const calls = (text: string): string[] => casingFunctions('drivine').filter((it) => text.includes(`${it}(`));

/**
 * The query DSL's lookups that ignore case on Oracle, where the session may not call the graph's functions of casing:
 * rendered again with the module's `casingStored` false, which writes the casing out, as a Cypher statement is compiled
 * again, and not refused (drivine-cypher-spec#919). drivine4j's CaseInsensitiveStatementsTest of OracleSelect.
 */
describe("The query DSL's lookups that ignore case on Oracle", () => {
    it("write the casing out where the session may not call the graph's functions of casing, asked once a statement", async () => {
        const { gom, ran, asked }: ReturnType<typeof manager> = manager(false);
        await gom.loadAll(CasedAccount, (q) => ({ where: q.email.eqIgnoreCase('Ann@X.com') }));
        expect(asked()).toEqual(1);
        await gom.count(CasedAccount, (q) => ({ where: q.email.containsIgnoreCase('NN@') }));
        await gom.deleteAll(CasedAccount, (q) => ({ where: q.email.eqIgnoreCase('Ann@X.com') }));
        await gom.patch(CasedAccount, 'a1', { set: { name: 'x' }, where: (q) => q.email.eqIgnoreCase('ann@x.com') });
        await gom.groups.load(CasedAccount, (q: any) => ({
            where: q.email.containsIgnoreCase('ann'),
            keys: { name: key('name') },
            aggregates: { nodes: count() }
        }));
        expect(asked()).toEqual(5);
        const lookups = ran.filter((it) => it.includes('LOWER('));
        expect(lookups).toHaveLength(5);
        for (const text of ran) {
            expect(calls(text)).toEqual([]);
            expect(text).not.toContain('/*drivine:calls');
        }
    });

    it('call the functions where the session may, asked once for the manager', async () => {
        const { gom, ran, asked }: ReturnType<typeof manager> = manager(true);
        await gom.loadAll(CasedAccount, (q) => ({ where: q.email.eqIgnoreCase('Ann@X.com') }));
        await gom.count(CasedAccount, (q) => ({ where: q.email.containsIgnoreCase('NN@') }));
        expect(asked()).toEqual(1);
        expect(ran).toHaveLength(2);
        for (const text of ran) {
            expect(calls(text)).toContain('drivine_lower_short');
        }
    });

    it('ask nothing of a lookup that calls none', async () => {
        const { gom, ran, asked }: ReturnType<typeof manager> = manager(false);
        await gom.loadAll(CasedAccount, (q) => ({ where: q.name.eq('Ann') }));
        await gom.count(CasedAccount, (q) => ({ where: q.id.eq('a1') }));
        expect(asked()).toEqual(0);
        expect(ran).toHaveLength(2);
    });
});
