import {
    ConnectionPropertiesFromEnv,
    DatabaseRegistry,
    DatabaseType,
    DrivineError,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    TransactionContextHolder
} from '@liberation-data/drivine';
import { sqlStores } from '../support/SqlStores';

jest.setTimeout(300_000);

/** #400's: `n.flag + 1` of a truth value, in a MERGE over the node whose `i` is the one given. */
const mergeArithmetic = (i: number): string =>
    `MATCH (n:DivP) WHERE n.i = ${i} MERGE (n)-[r:DB {w: n.flag + 1}]->(n) RETURN r.w`;
/** What a statement that writes says of a value whose kind only the row tells, before it writes anything. */
const GUARDED =
    'A value is of a kind Neo4j fails the statement for, which only the row tells, so the statement writes nothing';
/** The fail channel's code of GUARDED (drivine-cypher-spec#1019): a type mismatch, whichever test held (#1028). */
const GUARDED_CODE = '22G03>22N01';
/** #706's: `keys()` of a list, the label given. */
const keysOfList = (label: string): string => `MATCH (n:${label}) RETURN keys(collect(n.vn)[0])`;
const KEYS = 'keys() takes a map, a node or a relationship, as in Neo4j, not a';
/** The fail channel's code of KEYS: an argument of a kind the function doesn't take. */
const KEYS_CODE = '22N38>22N01';
/** A read of a node the statement deleted, the node's `k` given. */
const deletedRead = (k: number): string => `MATCH (n:DN) WHERE n.k = ${k} DELETE n RETURN n.v`;
const DELETED = 'A node the statement deleted has no properties or labels to read, as in Neo4j';
/** The fail channel's code of DELETED: an entity the statement deleted. */
const DELETED_CODE = '25N13';

const cypher = async (pm: PersistenceManager, text: string): Promise<any[]> =>
    pm.query(new QuerySpecification({ text, language: 'CYPHER' }));

const sql = async (pm: PersistenceManager, text: string): Promise<void> => {
    await pm.execute(new QuerySpecification(text));
};

/** The message of `e` and of each of its causes, one line each. */
function text(e: unknown): string {
    const lines: string[] = [];
    const seen = new Set<unknown>();
    let at: any = e;
    while (at && !seen.has(at)) {
        seen.add(at);
        lines.push(String(at.message ?? at));
        at = at.cause ?? at.rootCause;
    }
    return lines.join('\n');
}

/** A statement's failure: the error the persistence manager threw, and its messages and its causes', as {@link text}. */
interface Refusal {
    error: DrivineError;
    text: string;
}

/** The failure of `statement` on `pm`: the error, and its text after the statement. */
async function refused(pm: PersistenceManager, statement: string): Promise<Refusal> {
    try {
        await cypher(pm, statement);
    } catch (e) {
        return { error: e as DrivineError, text: `${statement}\n${text(e)}` };
    }
    throw new Error(`${statement} ran, where it was to be refused`);
}

/**
 * `refusal` is raised with the GQL status of the fail channel's `code` (drivine-cypher-spec#1019), the chain's head and
 * its causes, and the compiler's `message` after the code's bar, whichever carrier the store handed it through.
 */
function assertRaised(refusal: Refusal, code: string, message: string): void {
    const [gqlStatus, ...gqlCauses] = code.split('>');
    expect([refusal.error.gqlStatus, refusal.error.gqlCauses]).toEqual([gqlStatus, gqlCauses]);
    expect(refusal.error.message).toContain(message);
    expect(refusal.error.message).not.toContain(`${code}|`);
    expect(refusal.text).toContain(`${code}|${message}`);
}

/**
 * A statement refused only as a row reaches the refusal (drivine-cypher-spec#400, #706) fails with the compiler's own
 * message, through the graph's `<graph>_fail`, which ensuring makes: Postgres raises the message alone, and Oracle as
 * ORA-20419. Over rows that never reach it, the same statement runs and gives its rows. A store without the function
 * (made before it, or by a user who may not make one) fails as before, by casting the message to a number, and runs
 * everything else alike. drivine4j's RunTimeRefusalStoreTest.
 */
describe.each(sqlStores().filter((it) => it.type !== DatabaseType.SQLITE))('A run-time refusal on $name', (store) => {
    const postgres = store.type === DatabaseType.POSTGRES;
    const stamp = Date.now().toString(36);
    const graphs: string[] = [];
    const managed: string[] = [];
    const registry = DatabaseRegistry.getInstance();

    /** A non-transactional persistence manager of a pool of its own, named after `graph` and `suffix`, on `graph`. */
    const manager = (
        graph: string,
        suffix: string,
        as?: { userName: string; password: string }
    ): PersistenceManager => {
        const name = `${graph}_${suffix}`;
        managed.push(name);
        registry
            .builder()
            .withProperties({ ...ConnectionPropertiesFromEnv(store.name), defaultGraphPath: graph, ...(as ?? {}) })
            .register(name);
        return new PersistenceManagerFactory(registry, TransactionContextHolder.getInstance()).get(
            name,
            'NON_TRANSACTIONAL'
        );
    };
    const graphFor = (tag: string): string => {
        const graph = `rtr_${postgres ? 'pg' : 'ora'}_${tag}_${stamp}`;
        graphs.push(graph);
        return graph;
    };
    /** Ends the pool `name`, before its user is dropped, and leaves it out of those ended after all. */
    const ended = async (name: string): Promise<void> => {
        managed.splice(managed.indexOf(name), 1);
        await registry.connectionProvider(name)?.end();
    };
    const admin = (): PersistenceManager => manager(graphFor('admin'), 'admin');

    /** Raised from the graph's `<graph>_fail`, which hands the store the compiler's text alone. */
    const assertOwnMessage = (refusal: Refusal, code: string, message: string): void => {
        assertRaised(refusal, code, message);
        expect(refusal.text).toContain(postgres ? `${code}|${message}` : `ORA-20419: ${code}|${message}`);
        expect(refusal.text).not.toContain(postgres ? 'invalid input syntax' : 'ORA-01722');
    };
    /** Raised from the cast of the text to a number, where the store keeps no `<graph>_fail`. */
    const assertCastMessage = (refusal: Refusal, code: string, message: string): void => {
        assertRaised(refusal, code, message);
        if (postgres) {
            expect(refusal.text).toContain(`invalid input syntax for type integer: "${code}|${message}`);
        } else {
            expect(refusal.text).toContain('ORA-01722');
            expect(refusal.text).not.toContain('ORA-20419');
        }
    };
    const dropFail = async (pm: PersistenceManager, graph: string): Promise<void> =>
        sql(pm, postgres ? `DROP FUNCTION IF EXISTS ${graph}_fail(text)` : `DROP FUNCTION ${graph}_fail`);
    /** Ensures `graph` again, on a pool of its own: on Postgres, as a store of the version before. */
    const ensureAgain = async (pm: PersistenceManager, graph: string, suffix: string): Promise<PersistenceManager> => {
        if (postgres) {
            await sql(pm, `COMMENT ON TABLE ${graph}_node IS 'drivine:17'`);
        }
        const again = manager(graph, suffix);
        await cypher(again, 'RETURN 1');
        return again;
    };

    afterAll(async () => {
        const pm = manager(graphFor('drop'), 'drop');
        for (const graph of graphs) {
            if (postgres) {
                await sql(pm, `DROP TABLE IF EXISTS ${graph}_edge, ${graph}_node, ${graph}_schema CASCADE`);
            } else {
                await sql(pm, `DROP PROPERTY GRAPH IF EXISTS ${graph}`);
                for (const table of ['edge', 'node', 'schema']) {
                    await sql(pm, `DROP TABLE IF EXISTS ${graph}_${table} PURGE`);
                }
            }
        }
        await Promise.all(registry.providers.filter((it) => managed.includes(it.name)).map(async (it) => it.end()));
    });

    it('arithmetic of a truth value in a MERGE is refused before anything is written, and over rows that never reach it runs (#400)', async () => {
        // #400's own: a statement that writes tests first each value whose kind only the row tells, and fails with one
        // message for them all before it writes (drivine-cypher-spec#458, #493), alike with the function and without it.
        const pm = manager(graphFor('merge'), 'merge');
        await cypher(pm, 'CREATE (:DivP {i: 3, flag: true})');
        assertRaised(await refused(pm, mergeArithmetic(3)), GUARDED_CODE, GUARDED);
        expect(await cypher(pm, mergeArithmetic(4))).toEqual([]);
        expect((await cypher(pm, 'MATCH ()-[r:DB]->() RETURN count(r)')).map(Number)).toEqual([0]);
    });

    it("keys() of a list read as the statement runs fails with the refusal's message, and over no such row runs (#706)", async () => {
        const pm = manager(graphFor('keys'), 'keys');
        await cypher(pm, 'CREATE (:T {vn: 3})');
        assertOwnMessage(await refused(pm, keysOfList('T')), KEYS_CODE, KEYS);
        expect(await cypher(pm, keysOfList('TNone'))).toEqual([null]);
    });

    it("a read of a node the statement deleted fails with the refusal's message, and the node stays, and over no such row runs", async () => {
        const pm = manager(graphFor('deleted'), 'deleted');
        await cypher(pm, "CREATE (:DN {k: 1, v: 'a'})");
        assertOwnMessage(await refused(pm, deletedRead(1)), DELETED_CODE, DELETED);
        expect((await cypher(pm, 'MATCH (n:DN) RETURN count(n)')).map(Number)).toEqual([1]);
        expect(await cypher(pm, deletedRead(2))).toEqual([]);
        expect((await cypher(pm, 'MATCH (n:DN) RETURN count(n)')).map(Number)).toEqual([1]);
    });

    it('a store without the function fails each refusal as before, runs what never reaches one, and gains it when ensured', async () => {
        // A graph of its own, ensured and then without the function before any statement asks: what a session found is
        // remembered for the process, as a store an earlier version made, or whose user may not make a function, is.
        const bare = graphFor('nf');
        const nf = manager(bare, 'nf');
        await cypher(nf, 'RETURN 1');
        await dropFail(nf, bare);
        await cypher(nf, "CREATE (:DivP {i: 3, flag: true}), (:T {vn: 3}), (:DN {k: 1, v: 'a'})");
        assertRaised(await refused(nf, mergeArithmetic(3)), GUARDED_CODE, GUARDED);
        assertCastMessage(await refused(nf, keysOfList('T')), KEYS_CODE, KEYS);
        assertCastMessage(await refused(nf, deletedRead(1)), DELETED_CODE, DELETED);
        // Rows that never reach a refusal, and statements with none, run alike.
        expect(await cypher(nf, mergeArithmetic(4))).toEqual([]);
        expect(await cypher(nf, keysOfList('TNone'))).toEqual([null]);
        expect(await cypher(nf, deletedRead(2))).toEqual([]);
        expect((await cypher(nf, 'MATCH (n:DN) RETURN count(n) + 2')).map(Number)).toEqual([3]);
        // Ensured again, the store has the function, and the refusal gives its own message, on the first pool too.
        const again = await ensureAgain(nf, bare, 'nf_again');
        assertOwnMessage(await refused(again, keysOfList('T')), KEYS_CODE, KEYS);
        assertOwnMessage(await refused(nf, deletedRead(1)), DELETED_CODE, DELETED);
    });

    (postgres ? it : it.skip)(
        'a function dropped after a session found it fails the next statement that calls it, and the one after casts',
        async () => {
            // Found once, it is remembered: the statement that finds it gone says so, and has the next asked again.
            const gone = graphFor('gone');
            const pm = manager(gone, 'gone');
            await cypher(pm, 'CREATE (:T {vn: 3})');
            assertOwnMessage(await refused(pm, keysOfList('T')), KEYS_CODE, KEYS);
            await dropFail(pm, gone);
            expect((await refused(pm, keysOfList('T'))).text).toContain(`function ${gone}_fail(text) does not exist`);
            assertCastMessage(await refused(pm, keysOfList('T')), KEYS_CODE, KEYS);
            expect(await cypher(pm, keysOfList('TNone'))).toEqual([null]);
        }
    );

    (postgres ? it : it.skip)(
        'a function whose EXECUTE is revoked after a session found it fails the next statement that calls it, and the one after casts',
        async () => {
            // Found once, it is remembered: Postgres checks EXECUTE as a statement starts, so the statement that finds it
            // revoked fails, and has the next asked again, which runs over rows that never reach the refusal.
            const g = graphFor('rv');
            const role = `${g}_r`;
            const owner = manager(g, 'owner');
            const su = admin();
            await cypher(owner, 'CREATE (:T {vn: 3})');
            await sql(su, `CREATE ROLE ${role} LOGIN PASSWORD 'reader'`);
            try {
                await sql(su, `GRANT SELECT ON ${g}_node, ${g}_edge, ${g}_schema TO ${role}`);
                const reader = manager(g, 'reader', { userName: role, password: 'reader' });
                assertOwnMessage(await refused(reader, keysOfList('T')), KEYS_CODE, KEYS);
                await sql(su, `REVOKE EXECUTE ON FUNCTION ${g}_fail(text) FROM PUBLIC`);
                expect((await refused(reader, keysOfList('TNone'))).text).toContain(
                    `permission denied for function ${g}_fail`
                );
                expect(await cypher(reader, keysOfList('TNone'))).toEqual([null]);
                assertCastMessage(await refused(reader, keysOfList('T')), KEYS_CODE, KEYS);
                await ended(`${g}_reader`);
            } finally {
                await sql(su, `GRANT EXECUTE ON FUNCTION ${g}_fail(text) TO PUBLIC`);
                await sql(su, `DROP OWNED BY ${role}`);
                await sql(su, `DROP ROLE ${role}`);
            }
        }
    );

    (postgres ? it : it.skip)(
        'a session that may not execute the function is compiled to cast, and runs what never reaches a refusal',
        async () => {
            // The function is there, its EXECUTE revoked from PUBLIC: called, it would fail every statement as it starts,
            // over rows that never reach the refusal too. The owner, who may, still has the refusal's own message.
            const g = graphFor('nx');
            const role = `${g}_r`;
            const owner = manager(g, 'owner');
            const su = admin();
            await cypher(owner, 'CREATE (:T {vn: 3})');
            await sql(su, `CREATE ROLE ${role} LOGIN PASSWORD 'reader'`);
            try {
                await sql(su, `GRANT SELECT ON ${g}_node, ${g}_edge, ${g}_schema TO ${role}`);
                await sql(su, `REVOKE EXECUTE ON FUNCTION ${g}_fail(text) FROM PUBLIC`);
                const reader = manager(g, 'reader', { userName: role, password: 'reader' });
                expect(await cypher(reader, keysOfList('TNone'))).toEqual([null]);
                assertCastMessage(await refused(reader, keysOfList('T')), KEYS_CODE, KEYS);
                assertOwnMessage(await refused(owner, keysOfList('T')), KEYS_CODE, KEYS);
                await ended(`${g}_reader`);
            } finally {
                await sql(su, `GRANT EXECUTE ON FUNCTION ${g}_fail(text) TO PUBLIC`);
                await sql(su, `DROP OWNED BY ${role}`);
                await sql(su, `DROP ROLE ${role}`);
            }
        }
    );
});
