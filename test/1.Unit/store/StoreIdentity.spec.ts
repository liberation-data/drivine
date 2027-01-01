import {
    backendFor,
    Connection,
    ConnectionProvider,
    ConstraintManager,
    DatabaseType,
    DrivineError,
    GraphBackend,
    PersistenceManager,
    QuerySpecification,
    SchemaExecutor,
    StoreIdentity,
    StoreIdentityResolver
} from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger';
import { planningOn } from '../schema/Planning';
import { Neo4jError } from 'neo4j-driver';

interface Resolved {
    resolver: StoreIdentityResolver;
    executed: unknown[];
}

/** A store whose key constraint `ensure` answers with `outcome`, and which holds one stamp once written. */
const resolverFor = (outcome: unknown): Resolved => {
    const executed: unknown[] = [];
    const persistenceManager = {
        database: 'neo4j',
        type: 'NEO4J',
        execute: async (spec: unknown) => {
            executed.push(spec);
            return Promise.resolve();
        },
        query: async () => Promise.resolve([{ id: 'abc', assignedAt: '2026-01-01T00:00:00Z' }])
    } as unknown as PersistenceManager;
    const backend = {
        storeStamps: () => ({ spec: () => ({}) }),
        assignStoreStamp: () => ({ spec: () => ({}) })
    } as unknown as GraphBackend;
    const constraints = { ensure: async () => Promise.resolve(outcome) } as unknown as ConstraintManager;
    return { resolver: new StoreIdentityResolver(persistenceManager, backend, constraints), executed };
};

describe("The store key's constraint", () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    const warned = () => warn.mock.calls.map(([message]) => String(message)).join('\n');

    it('should be warned of, naming the index and the database, with an index in the way of it, and identity still resolve', async () => {
        const { resolver, executed }: Resolved = resolverFor({
            status: 'BLOCKED_BY_INDEX',
            index: { label: 'DrivineStore', properties: ['key'], name: 'hand_made' }
        });

        const identity: StoreIdentity = await resolver.resolve();

        // As drivine4j: best-effort until the index is dropped, so the stamp is still written and read.
        expect(identity.id).toBe('abc');
        expect(executed).toHaveLength(1);
        expect(warned()).toContain('hand_made');
        expect(warned()).toContain('in the way');
        expect(warned()).toContain('neo4j');
    });

    it('should be warned of in words, not "undefined", when the index in the way has no name', async () => {
        const { resolver }: Resolved = resolverFor({ status: 'BLOCKED_BY_INDEX' });

        await resolver.resolve();

        expect(warned()).toContain('in the way');
        expect(warned()).not.toContain('undefined');
    });

    it('should not be warned of when it is in force', async () => {
        const { resolver }: Resolved = resolverFor({ status: 'CREATED' });

        await resolver.resolve();

        expect(warn).not.toHaveBeenCalled();
    });
});

interface Neo4jStore {
    resolver: StoreIdentityResolver;
    creates: () => number;
    merges: () => number;
    /** The pauses the resolver took between looks for the winner's constraint, given a sleep that doesn't wait. */
    pauses: number[];
}

/**
 * A Neo4j store whose schema statements run through the real ConstraintManager and SchemaExecutor, so a deadlock making
 * the constraint is run again as it would be, and whose stamp MERGE fails with the next of `mergeFailures`, if any. The
 * first `createFailures` CREATE CONSTRAINTs deadlock, or, given `madeMeanwhile`, are refused with it, another session
 * having made the constraint, unless `foundAfter` is false: then nothing made it, and the refusal is for something else.
 * Given a list, the nth CREATE is refused with its nth, and deadlocks past its end. The stamp is written as on
 * `stampedOn`, so a SQL store's refusal of it is judged by its code. Given `listedBy`, another manager's constraint is
 * listed from the first SHOW CONSTRAINTS for which it answers true, told how many CREATEs and SHOWs there have been.
 */
const neo4jStore = (
    createFailures: number,
    mergeFailures: Error[],
    madeMeanwhile?: Error | Error[],
    foundAfter: boolean = true,
    stampedOn: DatabaseType = DatabaseType.NEO4J,
    listedBy?: (creates: number, shows: number) => boolean
): Neo4jStore => {
    let created = false;
    let creates = 0;
    let shows = 0;
    let merges = 0;
    const pauses: number[] = [];
    const connection = {
        query: async (spec: QuerySpecification<unknown>) => {
            const statement = spec.statement.text;
            if (statement.startsWith('CREATE CONSTRAINT')) {
                if (++creates <= createFailures) {
                    const refusal = Array.isArray(madeMeanwhile) ? madeMeanwhile[creates - 1] : madeMeanwhile;
                    created = refusal != null && foundAfter;
                    return Promise.reject(
                        refusal ??
                            new Neo4jError(
                                "ForsetiClient can't acquire EXCLUSIVE LABEL because holders of that lock are waiting for " +
                                    'ForsetiClient. Deadlock wait cycle.',
                                'Neo.TransientError.Transaction.DeadlockDetected',
                                '50N42',
                                'error: general processing exception - unexpected error'
                            )
                    );
                }
                created = true;
            }
            if (statement.startsWith('SHOW CONSTRAINTS')) {
                created = created || (listedBy?.(creates, ++shows) ?? false);
            }
            return Promise.resolve(
                statement.startsWith('SHOW CONSTRAINTS') && created
                    ? [
                          {
                              name: 'DrivineStore_key_unique',
                              type: 'UNIQUENESS',
                              entityType: 'NODE',
                              labelsOrTypes: ['DrivineStore'],
                              properties: ['key']
                          }
                      ]
                    : []
            );
        },
        release: async () => Promise.resolve()
    } as unknown as Connection;
    const provider = {
        name: 'neo4j',
        type: DatabaseType.NEO4J,
        connect: async () => Promise.resolve(connection)
    } as unknown as ConnectionProvider;
    const persistenceManager = {
        database: 'neo4j',
        type: stampedOn,
        execute: async () => {
            merges++;
            const failure = mergeFailures.shift();
            return failure ? Promise.reject(DrivineError.withRootCause(failure)) : Promise.resolve();
        },
        query: async () => Promise.resolve([{ id: 'store-8', assignedAt: '2026-01-01T00:00:00Z' }])
    } as unknown as PersistenceManager;
    const constraints = new ConstraintManager(planningOn('neo4j', new SchemaExecutor(provider)));
    return {
        resolver: new StoreIdentityResolver(
            persistenceManager,
            backendFor(DatabaseType.NEO4J),
            constraints,
            async (millis) => {
                pauses.push(millis);
                return Promise.resolve();
            }
        ),
        creates: () => creates,
        merges: () => merges,
        pauses
    };
};

// #479, as drivine4j#473: managers making the key's constraint at once on Neo4j deadlock on the label's lock.
describe('Managers making the store key constraint at once', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        warn = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    const warned = () => warn.mock.calls.map(([message]) => String(message)).join('\n');

    it('should write again a stamp the constraint refuses, though its making deadlocked, for the refusal proves it is in force', async () => {
        const refused = new Neo4jError(
            "Node(0) already exists with label `DrivineStore` and property `key` = 'singleton'",
            'Neo.ClientError.Schema.ConstraintValidationFailed',
            '50N42',
            'error: general processing exception - unexpected error'
        );
        const { resolver, creates, merges }: Neo4jStore = neo4jStore(Number.MAX_SAFE_INTEGER, [refused]);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toBeGreaterThan(1);
        expect(merges()).toEqual(2);
    });

    it('should make again a constraint whose making deadlocked once, so the stamp is written under it', async () => {
        // Only under a constraint confirmed is a conflict taken for a lost race, and the stamp written again.
        const conflict = new Error('Cannot resolve conflicting transactions. You can retry this transaction.');
        const { resolver, creates, merges }: Neo4jStore = neo4jStore(1, [conflict]);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(2);
        expect(merges()).toEqual(2);
    });

    it('should ensure the constraint again when its making was refused for what another manager made meanwhile', async () => {
        // As FalkorDB refuses a second CREATE CONSTRAINT, and Postgres an index whose name another session took in pg_class.
        const { resolver, creates, merges }: Neo4jStore = neo4jStore(
            1,
            [new Error('Cannot resolve conflicting transactions. You can retry this transaction.')],
            new Error('Constraint already exists.')
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        // The second ensure finds the other's constraint, so it isn't made again, and the stamp is written under it.
        expect(creates()).toEqual(1);
        expect(merges()).toEqual(2);
        expect(warned()).not.toContain('best-effort');
    });

    it('should not write again a stamp refused for another reason after the deadlock', async () => {
        const refused = new Neo4jError('Invalid input', 'Neo.ClientError.Statement.SyntaxError', '50N42', 'error: general processing exception - unexpected error');
        const { resolver, merges }: Neo4jStore = neo4jStore(Number.MAX_SAFE_INTEGER, [refused]);

        await expect(resolver.resolve()).rejects.toMatchObject({ rootCause: refused });
        expect(merges()).toEqual(1);
    });

    it('should warn that identity is best-effort when its making is refused as made meanwhile each time, though nothing made it', async () => {
        // A real misconfiguration: Neo4j's index in the way that ensure couldn't find, so the constraint is never there.
        const { resolver, creates, merges }: Neo4jStore = neo4jStore(
            Number.MAX_SAFE_INTEGER,
            [],
            new Error('There already exists an index (:DrivineStore {key}).'),
            false
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(3);
        expect(merges()).toEqual(1);
        expect(warned()).toContain('best-effort');
        expect(warned()).toContain('There already exists an index');
    });

    it('should ensure the constraint again when Postgres refused its index for a name another session took in pg_class', async () => {
        // As node-postgres gives it, racing CREATE UNIQUE INDEX IF NOT EXISTS on a real server.
        const raced = Object.assign(
            new Error('duplicate key value violates unique constraint "pg_class_relname_nsp_index"'),
            { code: '23505', schema: 'pg_catalog', table: 'pg_class', constraint: 'pg_class_relname_nsp_index' }
        );
        const { resolver, creates }: Neo4jStore = neo4jStore(1, [], DrivineError.withRootCause(raced));

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(1);
        expect(warned()).not.toContain('best-effort');
    });

    it('should not ensure the constraint again for a unique violation outside the catalog, which nothing made meanwhile', async () => {
        const violated = Object.assign(new Error('duplicate key value violates unique constraint "orders_pkey"'), {
            code: '23505',
            constraint: 'orders_pkey'
        });
        const { resolver, creates }: Neo4jStore = neo4jStore(1, [], DrivineError.withRootCause(violated), false);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(1);
        expect(warned()).toContain('best-effort');
    });

    it('should not ensure the constraint again for a unique violation in the rows of a graph whose name starts pg_', async () => {
        // A graph named pg_store has unique indexes named pg_store_uq_...: the row's table is in public, not the catalog.
        const violated = Object.assign(
            new Error('duplicate key value violates unique constraint "pg_store_uq_drivinestore_key"'),
            { code: '23505', schema: 'public', table: 'pg_store_nodes', constraint: 'pg_store_uq_drivinestore_key' }
        );
        const { resolver, creates }: Neo4jStore = neo4jStore(1, [], DrivineError.withRootCause(violated), false);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(1);
        expect(warned()).toContain('best-effort');
    });

    it('should not ensure the constraint again at once for a deadlock whose words say already exists', async () => {
        // Turned away, not made meanwhile: the winner's constraint is looked for, and, finding none, it is ensured once
        // more, each run once by the schema executor (#830).
        const deadlock = new Neo4jError(
            "ForsetiClient can't acquire EXCLUSIVE LABEL: the lock its index already exists under is held. Deadlock wait cycle.",
            'Neo.TransientError.Transaction.DeadlockDetected',
            '50N42',
            'error: general processing exception - unexpected error'
        );
        const { resolver, creates }: Neo4jStore = neo4jStore(Number.MAX_SAFE_INTEGER, [], deadlock, false);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(2);
        expect(warned()).toContain('best-effort');
    });

    it("should find the winner's constraint when its own making deadlocked", async () => {
        // CI's 16 managers (run 41260212023): this one lost every round of the label's lock, while another made it.
        const { resolver, creates, merges }: Neo4jStore = neo4jStore(
            Number.MAX_SAFE_INTEGER,
            [new Error('Cannot resolve conflicting transactions. You can retry this transaction.')],
            undefined,
            true,
            DatabaseType.NEO4J,
            (made) => made >= 1
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        // Run once by the schema executor (#830), and not again: the winner's is found.
        expect(creates()).toEqual(1);
        // Under the constraint found, a conflict is a lost race, and the stamp is written again.
        expect(merges()).toEqual(2);
        expect(warned()).not.toContain('best-effort');
    });

    it("should look again for the winner's constraint, after a pause, while the winner is still making it", async () => {
        const { resolver, creates }: Neo4jStore = neo4jStore(
            Number.MAX_SAFE_INTEGER,
            [],
            undefined,
            true,
            DatabaseType.NEO4J,
            // The ensure's first look, then the first two looks after the deadlock, find nothing.
            (_, shows) => shows > 3
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(1);
        expect(warned()).not.toContain('best-effort');
    });

    it("should look for the winner's constraint only so long after the deadlocks, and then warn", async () => {
        let looks = 0;
        const { resolver, pauses }: Neo4jStore = neo4jStore(
            Number.MAX_SAFE_INTEGER,
            [],
            undefined,
            true,
            DatabaseType.NEO4J,
            (_, shows) => (looks = shows) < 0
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        // The ensure's own look, the resolver's eight (LOOKS_FOR_THE_WINNER) after it gave up, then the last ensure's.
        expect(looks).toEqual(1 + 8 + 1);
        // Before each look but the first, as many 50 ms as looks so far, and by chance up to as much again.
        expect(pauses).toHaveLength(7);
        pauses.forEach((pause, i) => {
            expect(pause).toBeGreaterThanOrEqual((i + 1) * 50);
            expect(pause).toBeLessThan((i + 1) * 100);
        });
        expect(warned()).toContain('best-effort');
    });

    it("should ensure the constraint once more when the looks for the winner's find none, and write the stamp under it", async () => {
        // The other managers have stopped making it, or given up: the last ensure makes it, so no stamp goes unguarded.
        const conflict = new Error('Cannot resolve conflicting transactions. You can retry this transaction.');
        const { resolver, creates, merges, pauses }: Neo4jStore = neo4jStore(1, [conflict]);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(2);
        expect(pauses).toHaveLength(7);
        // Under the constraint made, a conflict is a lost race, and the stamp is written again.
        expect(merges()).toEqual(2);
        expect(warned()).not.toContain('best-effort');
    });

    it.each([
        [DatabaseType.ORACLE, 'ORA-04020: deadlock detected while trying to lock object DRIVINE.DRIVINE_NODES'],
        [DatabaseType.ORACLE, 'ORA-00060: deadlock detected while waiting for resource'],
        [DatabaseType.FALKORDB, 'another write is in progress'],
        [DatabaseType.MEMGRAPH, 'Cannot resolve conflicting transactions. You can retry this transaction.']
    ] as const)(
        "should ensure the %s constraint once more when its making was turned away by another session's: %s",
        async (type, message) => {
            // Run once by the schema executor (#830), it comes back here: on Oracle, a deadlock the data writes don't take
            // for contention; on FalkorDB and Memgraph, what the backend takes for it.
            const turnedAway =
                type === DatabaseType.MEMGRAPH
                    ? new Neo4jError(message, 'Memgraph.TransientError.MemgraphError', '50N42', 'error: general processing exception - unexpected error')
                    : new Error(message);
            let ensures = 0;
            const constraints = {
                ensure: async () => {
                    if (++ensures === 1) {
                        return Promise.reject(DrivineError.withRootCause(turnedAway));
                    }
                    return Promise.resolve({ status: 'CREATED' });
                },
                inForce: async () => Promise.resolve(false)
            } as unknown as ConstraintManager;
            const persistenceManager = {
                database: 'store',
                type,
                execute: async () => Promise.resolve(),
                query: async () => Promise.resolve([{ id: 'store-8', assignedAt: '2026-01-01T00:00:00Z' }])
            } as unknown as PersistenceManager;
            // The store's own judgement of contention, as its data writes take it.
            const backend = Object.assign(backendFor(type), {
                storeStamps: () => ({ spec: () => ({}) }),
                assignStoreStamp: () => ({ spec: () => ({}) })
            }) as unknown as GraphBackend;
            const resolver = new StoreIdentityResolver(persistenceManager, backend, constraints, async () =>
                Promise.resolve()
            );

            expect((await resolver.resolve()).id).toEqual('store-8');
            expect(ensures).toEqual(2);
            expect(warned()).not.toContain('best-effort');
        }
    );

    it('should not ensure the Oracle constraint again for a busy lock, which its block has waited out already', async () => {
        // ORA-00054 comes after the block's own wait for the lock: ensuring again would hold the start that long again,
        // so it isn't contention here, as drivine4j's DdlContention.contended leaves it out (#830).
        let ensures = 0;
        const constraints = {
            ensure: async () => {
                ensures++;
                return Promise.reject(
                    DrivineError.withRootCause(
                        new Error('ORA-00054: resource busy and acquire with NOWAIT specified or timeout expired')
                    )
                );
            },
            inForce: async () => Promise.resolve(false)
        } as unknown as ConstraintManager;
        const persistenceManager = {
            database: 'store',
            type: DatabaseType.ORACLE,
            execute: async () => Promise.resolve(),
            query: async () => Promise.resolve([{ id: 'store-8', assignedAt: '2026-01-01T00:00:00Z' }])
        } as unknown as PersistenceManager;
        const backend = Object.assign(backendFor(DatabaseType.ORACLE), {
            storeStamps: () => ({ spec: () => ({}) }),
            assignStoreStamp: () => ({ spec: () => ({}) })
        }) as unknown as GraphBackend;
        const resolver = new StoreIdentityResolver(persistenceManager, backend, constraints, async () =>
            Promise.resolve()
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(ensures).toEqual(1);
        expect(warned()).toContain('best-effort');
    });

    it("should look for the winner's constraint once, without a pause, after a refusal that isn't contention", async () => {
        // No permission to make it: no winner is still making it, so the warning doesn't wait out the looks.
        let looks = 0;
        const { resolver, creates, pauses }: Neo4jStore = neo4jStore(
            Number.MAX_SAFE_INTEGER,
            [],
            new Neo4jError('Schema operation denied', 'Neo.ClientError.Security.Forbidden', '50N42', 'error: general processing exception - unexpected error'),
            false,
            DatabaseType.NEO4J,
            (_, shows) => (looks = shows) < 0
        );

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(1);
        // The ensure's own look, then the resolver's one.
        expect(looks).toEqual(1 + 1);
        expect(pauses).toEqual([]);
        expect(warned()).toContain('best-effort');
    });

    it('should run the constraint at most twice refused at once, then once deadlocked, and once more', async () => {
        // The worst case: ensured again for each refusal made meanwhile, until the last ensure, whose deadlock the
        // executor runs once (#830), and once more after the looks for the winner's constraint find none.
        const refusal = new Error('There already exists an index (:DrivineStore {key}).');
        const { resolver, creates }: Neo4jStore = neo4jStore(Number.MAX_SAFE_INTEGER, [], [refusal, refusal], false);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(creates()).toEqual(2 + 1 + 1);
        expect(warned()).toContain('best-effort');
    });

    it.each([
        [
            'Postgres',
            DatabaseType.POSTGRES,
            Object.assign(new Error('relation "drivine_nodes" already exists'), { code: '42P07' })
        ],
        [
            'Oracle',
            DatabaseType.ORACLE,
            Object.assign(new Error('ORA-02261: such unique or primary key already exists in the table'), {
                errorNum: 2261
            })
        ]
    ])(
        'should not write again a stamp %s refused for something else that already exists',
        async (_, store, refused) => {
            // Judged by its code, not its words: a SQL store's other "already exists" fails the same way each time.
            const { resolver, merges }: Neo4jStore = neo4jStore(0, [refused], undefined, true, store);

            await expect(resolver.resolve()).rejects.toMatchObject({ rootCause: refused });
            expect(merges()).toEqual(1);
        }
    );

    it.each([
        [
            'Postgres',
            DatabaseType.POSTGRES,
            Object.assign(new Error('duplicate key value violates unique constraint "drivine_uq_drivinestore_key"'), {
                code: '23505'
            })
        ],
        [
            'Oracle',
            DatabaseType.ORACLE,
            Object.assign(new Error('ORA-00001: unique constraint (DRIVINE.DRIVINE_UQ_DRIVINESTORE_KEY) violated'), {
                errorNum: 1
            })
        ]
    ])('should write again a stamp %s refused as a unique violation', async (_, store, refused) => {
        const { resolver, merges }: Neo4jStore = neo4jStore(0, [refused], undefined, true, store);

        expect((await resolver.resolve()).id).toEqual('store-8');
        expect(merges()).toEqual(2);
    });

    it('should not write again a stamp refused by a constraint that is not a uniqueness one', async () => {
        // Only a uniqueness violation proves the key's constraint in force; a not-null one fails the same way each time.
        const refused = new Error('null value in column "props" of relation "nodes" violates not-null constraint');
        const { resolver, merges }: Neo4jStore = neo4jStore(Number.MAX_SAFE_INTEGER, [refused]);

        await expect(resolver.resolve()).rejects.toMatchObject({ rootCause: refused });
        expect(merges()).toEqual(1);
    });

    it('should not write again a stamp a store without schema management refused, for no constraint of its can have', async () => {
        const refused = new Error("Node(0) already exists with label `DrivineStore` and property `key` = 'singleton'");
        let merges = 0;
        const persistenceManager = {
            database: 'neptune',
            type: DatabaseType.NEPTUNE,
            execute: async () => {
                merges++;
                return Promise.reject(refused);
            }
        } as unknown as PersistenceManager;
        const resolver = new StoreIdentityResolver(persistenceManager, backendFor(DatabaseType.NEO4J));

        await expect(resolver.resolve()).rejects.toBe(refused);
        expect(merges).toEqual(1);
    });
});
