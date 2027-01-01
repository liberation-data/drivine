import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DrivineError } from '@/DrivineError';
import { DatabaseType } from '@/connection/DatabaseType';
import { SqliteConnectionProvider } from '@/connection/sqlite/SqliteConnectionProvider';
import { openSqlite, SqliteDatabase } from '@/connection/sqlite/SqliteDriver';
import { SqliteFunctions } from '@/connection/sqlite/SqliteFunctions';
import { QuerySpecification } from '@/query/QuerySpecification';
import { cypherCompilerModule, CypherCompilerModule, useCypherCompiler } from '@/cypher/SharedCypherCompiler';

const PACKAGE = '@liberation-data/drivine-cypher-compiler';

/**
 * `drivine_host_version()` is checked once on each connection, as its functions are registered (the spec's host.yaml,
 * `drivine_host_version`): a connection whose functions give another version than the module's `hostVersion()`, or
 * none, is refused, as drivine4j's `SqliteHostFunctionTest` refuses one.
 */
describe('The host version check', () => {
    const module = cypherCompilerModule();
    const version = module.hostVersion();
    let db: SqliteDatabase;

    beforeEach(() => {
        db = openSqlite(':memory:');
    });

    afterEach(() => {
        db.close();
        useCypherCompiler(module);
    });

    /** `db`, but registering `drivine_host_version` as `replaced` gives, or not at all where it gives undefined. */
    const registering = (
        replaced?: SqliteDatabase['function'] extends (n: any, o: any, fn: infer F) => any ? F : never
    ) =>
        new Proxy(db, {
            get: (target, key) => {
                if (key === 'function') {
                    return (name: string, options: any, fn: any) => {
                        if (name !== 'drivine_host_version') {
                            target.function(name, options, fn);
                        } else if (replaced !== undefined) {
                            target.function(name, options, replaced);
                        }
                    };
                }
                const value = Reflect.get(target, key) as unknown;
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });

    /** The module, but giving `hostVersion` as another version. */
    const ofVersion = (other: number): CypherCompilerModule => ({ ...module, hostVersion: () => other });

    it("passes the module's functions, of its version", () => {
        expect(() => SqliteFunctions.register(db)).not.toThrow();
        const statement = db.prepare('SELECT drivine_host_version() AS v');
        expect(Number(statement.get()!.v)).toBe(version);
    });

    it('refuses functions of another version than the compiler needs, naming both', () => {
        useCypherCompiler(ofVersion(version + 1));
        expect(() => SqliteFunctions.register(db)).toThrow(DrivineError);
        expect(() => SqliteFunctions.register(db)).toThrow(
            `SQLite's drivine_ functions are version ${version}, the compiler needs ${version + 1}: they are not the ` +
                "functions the compiler's SQL calls, so the connection is refused"
        );
    });

    it('refuses a connection that has no drivine_host_version()', () => {
        expect(() => SqliteFunctions.register(registering())).toThrow(
            `SQLite has no drivine_host_version(): its drivine_ functions are older than version ${version}, the ` +
                "compiler's, or not registered"
        );
    });

    it('refuses one whose drivine_host_version() gives null', () => {
        expect(() => SqliteFunctions.register(registering(() => null))).toThrow('SQLite has no drivine_host_version()');
    });

    it('refuses one whose drivine_host_version() was registered over by another version', () => {
        expect(() => SqliteFunctions.register(registering(() => BigInt(0)))).toThrow(
            `SQLite's drivine_ functions are version 0, the compiler needs ${version}`
        );
    });

    it('refuses one whose drivine_host_version() fails, with its failure', () => {
        expect(() =>
            SqliteFunctions.register(
                registering(() => {
                    throw new Error('not this host');
                })
            )
        ).toThrow('not this host');
    });

    describe('on a provider', () => {
        let dir: string;

        beforeEach(() => {
            dir = mkdtempSync(path.join(tmpdir(), 'drivine-host-version-'));
        });

        afterEach(() => rmSync(dir, { recursive: true, force: true }));

        it('hands out no connection whose functions are of another version, and does once they match', async () => {
            const provider = new SqliteConnectionProvider('hv', DatabaseType.SQLITE, path.join(dir, 'hv.db'));
            useCypherCompiler(ofVersion(version + 1));
            await expect(provider.connect()).rejects.toThrow(
                `SQLite's drivine_ functions are version ${version}, the compiler needs ${version + 1}`
            );
            useCypherCompiler(module);
            const connection = await provider.connect();
            expect(await connection.query(new QuerySpecification('SELECT 1 AS one'))).toEqual([{ one: 1 }]);
            await connection.release();
            await provider.end();
        });
    });

    it("checks nothing, and registers the functions, in a page that was given no compiler, which can't require one", async () => {
        await jest.isolateModulesAsync(async () => {
            jest.doMock(PACKAGE, () => {
                throw new Error(`Dynamic require of "${PACKAGE}" is not supported`);
            });
            const functions: typeof import('@/connection/sqlite/SqliteFunctions') = await import(
                '@/connection/sqlite/SqliteFunctions'
            );
            const shared: typeof import('@/cypher/SharedCypherCompiler') = await import(
                '@/cypher/SharedCypherCompiler'
            );
            expect(() => functions.SqliteFunctions.register(db)).not.toThrow();
            expect(shared.sharedCompilerLoaded()).toBe(false);
            expect(db.prepare('SELECT 1 + 1 AS two').get()!.two).toBe(2);
            expect(() => db.prepare('SELECT drivine_host_version() AS v').get()).toThrow(/not supported/);
        });
    });
});
