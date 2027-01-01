import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    backendFor,
    cypherStatement,
    DatabaseRegistry,
    DatabaseType,
    DrivineError,
    ModelRegistry,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    StatelessGraphObjectManager,
    TransactionContextHolder,
    uniquenessConstraint
} from '@liberation-data/drivine';
import { NOT_HELD } from '@/connection/FailChannel';

jest.setTimeout(30_000);

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-fail-'));

const cypher = (text: string, parameters: Record<string, any> = {}): QuerySpecification<unknown> =>
    new QuerySpecification(cypherStatement(text)).bind(parameters);

/**
 * The fail channel on SQLite (the Cypher spec's host.yaml `failures`, liberation-data/drivine-cypher-spec#1019): a
 * statement compiled from Cypher that fails as it runs fails with the GQL status Neo4j gives the same failure, read from
 * the code its failure's text carries, through drivine_fail, the module's host functions and a write program's raise, or
 * from the result code of the store's own error, a uniqueness constraint broken inside Drivine's function, never from
 * words. A statement of SQL that fails alike is the store's, as it was.
 */
describe('the fail channel on SQLite', () => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;

    beforeAll(() => {
        DatabaseRegistry.getInstance()
            .builder()
            .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: path.join(folder, 'fail.db') })
            .register('fail');
        pm = new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance()).get(
            'fail',
            'NON_TRANSACTIONAL'
        );
        gom = new StatelessGraphObjectManager(pm, backendFor(DatabaseType.SQLITE), new ModelRegistry());
    });

    afterAll(async () => {
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    /** What `spec` fails with, as the persistence manager throws it: its GQL status and its message. */
    const failure = async (spec: QuerySpecification<unknown>): Promise<unknown[]> => {
        const thrown = await pm.query(spec).then(
            () => undefined,
            (e) => e
        );
        expect(thrown).toBeInstanceOf(DrivineError);
        return [thrown.gqlStatus, thrown.gqlCauses, thrown.neo4jCode, thrown.message];
    };

    it("fails a read with drivine_fail's code, and a host function's, with Neo4j's error code it carries", async () => {
        expect(await failure(cypher('RETURN 1 / $z AS n', { z: 0 }))).toEqual([
            '22012',
            ['22N28'],
            'Neo.ClientError.Statement.ArithmeticError',
            '/ by zero'
        ]);
        expect((await failure(cypher("RETURN 'a' =~ $p AS m", { p: '[' }))).slice(0, 3)).toEqual([
            '22000',
            ['22N11'],
            'Neo.ClientError.Statement.SemanticError'
        ]);
    });

    it("fails with the compiler's code where the value a function fails on holds another", async () => {
        const value = 'x 25N13|a node deleted';
        const failures = [
            await failure(cypher('UNWIND [$s] AS s RETURN datetime.fromepoch(s, 0) AS d', { s: value })),
            await failure(cypher('UNWIND [$s] AS s RETURN date({year: s}) AS d', { s: value })),
            await failure(cypher("RETURN 'a' =~ $p AS m", { p: `[${value}` }))
        ];
        expect(failures.map((it) => it.slice(0, 2))).toEqual([
            ['22G03', ['22N37']],
            ['22G06', ['22N40']],
            ['22000', ['22N11']]
        ]);
    });

    it("fails a write program's raise with its code, and Drivine's own code as Drivine's error", async () => {
        expect(await failure(cypher('MERGE (:FailMerge {k: $k})', { k: null }))).toEqual([
            '22G03',
            ['22N31'],
            'Neo.ClientError.Statement.SemanticError',
            expect.stringContaining('null property value')
        ]);
        const held = await failure(cypher('CREATE (:FailNaN {v: 0.0 / 0.0})'));
        expect(held.slice(0, 3)).toEqual(['DRIVINE_NOT_HELD', [], null]);
        expect(held[3]).toEqual(expect.stringMatching(new RegExp(`^${NOT_HELD}`)));
    });

    it("fails a compiled write that breaks a uniqueness constraint with Neo4j's, by the store error's result code", async () => {
        await gom.constraints.ensure(uniquenessConstraint('FailUnique', 'k'));
        await pm.execute(cypher("CREATE (:FailUnique {k: 'a'})"));
        const [gqlStatus, gqlCauses, neo4jCode] = await failure(cypher("CREATE (:FailUnique {k: 'a'})"));
        expect([gqlStatus, gqlCauses, neo4jCode]).toEqual([
            '22N79',
            ['22N80'],
            'Neo.ClientError.Schema.ConstraintValidationFailed'
        ]);
        // The store's error is still beneath it, with its result code, as the store's own tests of a key broken read it.
        const thrown = await pm.execute(cypher("CREATE (:FailUnique {k: 'a'})")).catch((e) => e);
        let store: any = thrown;
        while (store?.rootCause ?? store?.cause) {
            store = store.rootCause ?? store.cause;
        }
        expect(store.errcode).toEqual(2067);
    });

    it('leaves a statement of SQL that fails alike as the store failed it, with no GQL status', async () => {
        expect(await failure(new QuerySpecification("SELECT drivine_fail('22012>22N28|/ by zero') AS n"))).toEqual([
            null,
            [],
            null,
            '22012>22N28|/ by zero'
        ]);
    });
});
