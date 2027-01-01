// Runs Drivine's browser entry (src/browser), bundled for a page, as a page would: with Node's own globals (process,
// require, Buffer and the rest) hidden from it. (Not in a separate vm context: SQLite's wasm build refuses a function
// made in another realm, which a page's never is.) It stores a small graph on SQLite's wasm build and reads
// it back by compiled Cypher. Run in CI after check-browser-bundle.mjs.
import { build } from 'esbuild';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import * as compiler from '@liberation-data/drivine-cypher-compiler';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const bundle = await build({
    entryPoints: ['src/browser/index.ts'],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'Drivine',
    write: false,
    logLevel: 'silent',
    tsconfig: 'tsconfig.json'
});

// Node's globals, each shadowed by an undefined parameter, so the bundle sees none of them, as in a page.
const NODE_GLOBALS = [
    'process',
    'require',
    'module',
    'exports',
    'Buffer',
    'global',
    '__filename',
    '__dirname',
    'setImmediate'
];
const Drivine = new Function(...NODE_GLOBALS, `${bundle.outputFiles[0].text}\nreturn Drivine;`)();

Drivine.useSqliteDriver(Drivine.wasmSqliteDriver(await sqlite3InitModule()));
Drivine.useCypherCompiler(compiler);

const provider = new Drivine.SqliteConnectionProvider('page', Drivine.DatabaseType.SQLITE, 'page.db', {
    graph: 'movies'
});
const manager = new Drivine.NonTransactionalPersistenceManager(provider, 'page', Drivine.DatabaseType.SQLITE);
const cypher = (text, parameters = {}) =>
    new Drivine.QuerySpecification(Drivine.cypherStatement(text)).bind(parameters);

await manager.execute(
    cypher(`CREATE (k:Person {name: 'Keanu', born: 1964}), (c:Person {name: 'Carrie', born: 1967}),
        (m:Movie {title: 'The Matrix', released: 1999}),
        (k)-[:ACTED_IN {roles: ['Neo']}]->(m), (c)-[:ACTED_IN {roles: ['Trinity']}]->(m)`)
);
const rows = await manager.query(
    cypher(
        `MATCH (p:Person)-[r:ACTED_IN]->(m:Movie) WHERE p.born > $before
         RETURN {name: p.name, roles: r.roles, title: toUpper(m.title), id: randomUUID() IS NOT NULL} AS row
         ORDER BY row.name`,
        { before: 1960 }
    )
);
const expected = [
    { name: 'Carrie', roles: ['Trinity'], title: 'THE MATRIX', id: true },
    { name: 'Keanu', roles: ['Neo'], title: 'THE MATRIX', id: true }
];
if (JSON.stringify(rows) !== JSON.stringify(expected)) {
    console.error(`The browser bundle read back ${JSON.stringify(rows)}, not ${JSON.stringify(expected)}.`);
    process.exit(1);
}
// A float a SQLite function gives back stays a float, and bytes are bound with no Buffer, and read back as the list of
// their signed values, as the store layout holds them (compiler 0.50.0).
const kinds = await manager.query(
    cypher('RETURN toString(sqrt(4.0)) AS root, $bytes AS bytes', { bytes: new Uint8Array([1, 2]) })
);
if (JSON.stringify(kinds) !== JSON.stringify([['2.0', [1, 2]]])) {
    console.error(`The browser bundle read back ${JSON.stringify(kinds)}, not [["2.0",[1,2]]].`);
    process.exit(1);
}
// The shared compiler's own host functions, which SQL compiled on SQLite calls, run in the page through its hostCall.
const host = await manager.query(
    cypher("RETURN [1, 2] = [1, 2.0] AS same, 'Neo' =~ 'N.*' AS matched, toString(date('2024-02-28') + duration('P2D')) AS day")
);
if (JSON.stringify(host) !== JSON.stringify([[true, true, '2024-03-01']])) {
    console.error(`The browser bundle read back ${JSON.stringify(host)}, not [[true,true,"2024-03-01"]].`);
    process.exit(1);
}
// =~ reads its pattern as Java does, by the module's matcher, not the page's RegExp: \w is Unicode's, and && in a class
// intersects (#560, #568).
const java = await manager.query(cypher("RETURN 'café' =~ '\\\\w+' AS word, 'c' =~ '[a-z&&b]' AS intersected"));
if (JSON.stringify(java) !== JSON.stringify([[true, false]])) {
    console.error(`The browser bundle read back ${JSON.stringify(java)}, not [[true,false]].`);
    process.exit(1);
}
// A duration of more hours than 32 bits of seconds hold, worked out by the module's functions (#896).
const hours = await manager.query(cypher("RETURN duration('PT87659999H59M59S').hours AS h"));
if (JSON.stringify(hours) !== JSON.stringify([87659999])) {
    console.error(`The browser bundle read back ${JSON.stringify(hours)}, not [87659999].`);
    process.exit(1);
}
// A moment in a time zone by name raises the store's write floor first (compiler 0.72.0, drivine-cypher-spec#255): its
// table and triggers are made, and an update after it still runs, the page registering drivine_writes_1.
await manager.execute(cypher("CREATE (:Zoned {d: datetime('2020-06-01T12:00[Europe/Stockholm]')})"));
const zoned = await manager.query(cypher('MATCH (z:Zoned) SET z.seen = true RETURN toString(z.d), z.d.timezone'));
const floor = await manager.query(new Drivine.QuerySpecification('SELECT writes FROM movies_floor'));
if (
    JSON.stringify(zoned) !== JSON.stringify([['2020-06-01T12:00:00+02:00[Europe/Stockholm]', 'Europe/Stockholm']]) ||
    JSON.stringify(floor) !== JSON.stringify([{ writes: 1 }])
) {
    console.error(`The browser bundle read back ${JSON.stringify(zoned)} and floor ${JSON.stringify(floor)}.`);
    process.exit(1);
}
// The fail channel (liberation-data/drivine-cypher-spec#1019): a compiled statement that fails as it runs fails with
// Neo4j's GQL status, read from the code drivine_fail's text carries, from a host function's of the module's, and from
// the result code of a compiled write's store error, thrown inside Drivine's function: a uniqueness constraint broken
// is 22N79>22N80 by its result code, as on node:sqlite, never by its words.
const gql = async (statement, parameters) =>
    manager.query(cypher(statement, parameters)).then(
        () => 'ran',
        (e) => [e.gqlStatus, e.gqlCauses, e.neo4jCode, e.message]
    );
await manager.execute(
    new Drivine.QuerySpecification("CREATE UNIQUE INDEX movies_fail_k ON movies_node (json_extract(props, '$.k'))")
);
await manager.execute(cypher("CREATE (:Unique {k: 'a'})"));
const channel = [
    await gql('RETURN 1 / $z AS n', { z: 0 }),
    await gql("RETURN 'a' =~ $p AS m", { p: '[' }),
    await gql("CREATE (:Unique {k: 'a'})")
];
const carried = [
    ['22012', ['22N28'], 'Neo.ClientError.Statement.ArithmeticError', '/ by zero'],
    ['22000', ['22N11'], 'Neo.ClientError.Statement.SemanticError'],
    ['22N79', ['22N80'], 'Neo.ClientError.Schema.ConstraintValidationFailed']
];
if (
    channel.some(
        (it, i) =>
            !Array.isArray(it) ||
            JSON.stringify(it.slice(0, carried[i].length)) !== JSON.stringify(carried[i])
    )
) {
    console.error(`The browser bundle's failures carried ${JSON.stringify(channel)}, not ${JSON.stringify(carried)}.`);
    process.exit(1);
}

// A failed statement closes its connection, the only one open, and the provider ends: the graph outlives them, as a
// file does.
const failed = await manager.query(cypher('THIS IS NOT CYPHER')).then(
    () => false,
    () => true
);
await provider.end();
const kept = await manager.query(cypher('MATCH (p:Person) RETURN count(p) AS n'));
if (!failed || JSON.stringify(kept) !== JSON.stringify([2])) {
    console.error(`The browser bundle kept ${JSON.stringify(kept)} people once its connections closed, not [2].`);
    process.exit(1);
}

/** What `Database`, node:sqlite's DatabaseSync or the wasm adapter's, gives for each use Drivine makes of it. */
function uses(Database, path) {
    const db = new Database(path);
    const tried = (f) => {
        try {
            return f();
        } catch (e) {
            // Node's message exactly, as a page shows it: SQLite's, with nothing of the wasm build's before it.
            return `refused: ${e.message}`;
        }
    };
    db.function('whole', {}, () => 2);
    db.function('kind', {}, (a) => typeof a);
    db.function('exact', { useBigIntArguments: true }, (a) => typeof a);
    db.function('count', { varargs: true }, (...a) => a.length);
    // Each kind of value SQLite holds, as a function is given it, and each kind of value a function gives back.
    const kindOf = (x) => (x === null ? 'null' : x instanceof Uint8Array ? `bytes ${[...x]}` : `${typeof x} ${x}`);
    db.function('kinds', { varargs: true, useBigIntArguments: true }, (...a) => a.map(kindOf).join(', '));
    db.function('give', {}, (k) => ({ null: null, none: undefined, big: 5n, bytes: new Uint8Array([7]) })[k]);
    db.function('same', { deterministic: true }, (a) => a);
    db.function('chars', {}, (a) => [...a].map((c) => c.codePointAt(0)).join(' '));
    const WHOLE = [0n, -1n, 2147483647n, 2147483648n, -2147483648n, -2147483649n, 9007199254740993n, -315575999999n,
        2n ** 63n - 1n, -(2n ** 63n), 2n ** 63n, -(2n ** 63n) - 1n, 2n ** 64n, 2n ** 64n + 5n, -(2n ** 70n)];
    db.function('wholeOf', {}, (i) => WHOLE[i]);
    const thrown = Object.assign(new Error('22N38>22N03|a [SQLITE_CONSTRAINT_UNIQUE] x'), { mine: true });
    db.function('throws', {}, () => {
        throw thrown;
    });
    db.function('inserts', {}, () => (insert.run(2), 1));
    const failure = (f) => {
        try {
            f();
            return 'ran';
        } catch (e) {
            return { errcode: e.errcode ?? null, message: e.message, thrown: e === thrown };
        }
    };
    db.exec('CREATE TABLE t(a, b); INSERT INTO t VALUES (1, 2), (3, 4)');
    db.exec('CREATE TABLE huge(n); INSERT INTO huge VALUES (9007199254740993)');
    db.exec('CREATE TABLE once(k UNIQUE)');
    const insert = db.prepare('INSERT INTO once VALUES (?)');
    const big = db.prepare('SELECT 9007199254740993 AS n, 1 AS n');
    big.setReadBigInts(true);
    big.setReturnArrays(true);
    const out = {
        whole: db.prepare('SELECT typeof(whole()) AS t, json_quote(whole()) AS q').get(),
        bound: db.prepare('SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c, ? AS d').get(1960, 1.5, 5n, 'x'),
        named: db.prepare('SELECT typeof($a) AS a, $b AS b').get({ a: 1960, b: 'y' }),
        // A name may be given with its prefix, as SqlitePlanWriter gives `$1`.
        prefixed: db.prepare('SELECT $1 AS a, :b AS b').get({ $1: 'x', ':b': 'y' }),
        args: db.prepare('SELECT kind(1) AS a, exact(1) AS b, count(1, 2, 3) AS c, count() AS d').get(),
        kinds: db.prepare("SELECT kinds(NULL, 1, 1.5, 'x', x'', x'0102') AS k").get(),
        given: ['null', 'none', 'big', 'bytes'].map((k) => db.prepare(`SELECT quote(give('${k}')) AS q`).get()),
        // A whole number keeps its kind and digits to 64 bits, and past them is refused, not wrapped (#896).
        wholes: WHOLE.map((_, i) =>
            tried(() => db.prepare(`SELECT typeof(wholeOf(${i})) AS t, CAST(wholeOf(${i}) AS TEXT) AS v, CAST(wholeOf(${i}) / 7 AS TEXT) AS d`).get())
        ).map((it) => (typeof it === 'string' ? 'refused' : it)),
        // A deterministic function may index a table, which SQLite refuses another.
        deterministic: [
            tried(() => (db.exec('CREATE INDEX t_same ON t(same(a))'), 'ok')),
            tried(() => (db.exec('CREATE INDEX t_whole ON t(kind(a))'), 'ok'))
        ],
        bigArg: tried(() => db.prepare('SELECT kind(9007199254740993) AS a').get()),
        bigRow: tried(() => db.prepare('SELECT 9007199254740993 AS n').get()),
        // A statement refused mid-read is reset, as node:sqlite's is, so it holds no table it read.
        bigRows: tried(() => db.prepare('SELECT n FROM huge').all()),
        droppedAfter: tried(() => (db.exec('DROP TABLE huge'), 'ok')),
        // A statement kept and run again after it failed, as SqliteStatements keeps one, runs.
        reused: [1, 1, 2].map((k) => tried(() => insert.run(k).changes)),
        failed: [
            tried(() => db.prepare('SELECT * FROM nowhere')),
            tried(() => db.exec('ROLLBACK')),
            tried(() => db.prepare('SELECT ?').get(1, 2))
        ],
        // Whether a transaction is open, as SqliteConnection asks after a failure: one SQLite rolled back itself, as on a
        // trigger's RAISE(ROLLBACK), is not (#1019).
        transaction: [
            db.isTransaction,
            tried(() => (db.exec('BEGIN'), db.isTransaction)),
            tried(() => (db.exec("CREATE TEMP TRIGGER ended BEFORE INSERT ON t BEGIN SELECT RAISE(ROLLBACK, 'aborted'); END"), 'ok')),
            tried(() => db.prepare('INSERT INTO t VALUES (5, 6)').run()),
            db.isTransaction
        ],
        bigInts: big.get(),
        blobs: db.prepare("SELECT x'' AS e, x'0102' AS b").get(),
        // A text is read whole: a byte-order mark it begins with, and a NUL inside it, are its characters, and bytes
        // that aren't UTF-8 are read as node:sqlite reads them (#901).
        texts: db.prepare("SELECT char(65279) || 'x' AS bom, 'a' || char(0) || 'b' AS nul, char(65279) AS alone, ? AS bound, CAST(x'ff41efbbbf' AS TEXT) AS bad").get('\uFEFFy'),
        // A column's name too: a row is an object by its columns' names.
        names: Object.keys(db.prepare('SELECT 1 AS "\uFEFFk", 2 AS "a\uFEFF"').get()).map((k) => [...k].map((c) => c.codePointAt(0))),
        textArgs: db.prepare("SELECT chars(char(65279) || 'x') AS bom, chars('a' || char(0) || 'b') AS nul, chars(?) AS bound").get('\uFEFF\u0000z'),
        arity: tried(() => db.prepare('SELECT kind(1, 2)').get()),
        // A statement's error as node:sqlite throws it: the store's own with its extended result code (UNIQUE's 2067), and
        // a function's as the function threw it, the same error, a store error of a statement inside it among them, with
        // its result code: never a code read from the words (the fail channel, #1019).
        errors: [
            failure(() => insert.run(1)),
            failure(() => db.prepare('SELECT inserts()').get()),
            failure(() => db.prepare('SELECT throws()').get()),
            failure(() => db.exec('SELECT throws()'))
        ],
        all: db.prepare('SELECT a FROM t ORDER BY a').all(),
        run: db.prepare('UPDATE t SET b = b + 1').run().changes,
        iterated: [...db.prepare('SELECT b FROM t ORDER BY b').iterate()]
    };
    // A second connection registers its functions while the first's statement is running, as a cursor's is.
    const running = db.prepare('SELECT a FROM t').iterate();
    running.next();
    const other = new Database(path);
    out.reRegistered = tried(() => (other.function('whole', {}, () => 3), 'ok'));
    running.return();
    other.close();
    db.close();
    out.closedTwice = tried(() => (db.close(), 'ok'));
    return JSON.parse(
        JSON.stringify(out, (_, v) =>
            typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? `bytes ${[...v]}` : v
        )
    );
}
const dir = mkdtempSync(path.join(tmpdir(), 'drivine-smoke-'));
let node;
try {
    node = JSON.stringify(uses(DatabaseSync, path.join(dir, 'uses.db')));
} finally {
    rmSync(dir, { recursive: true, force: true });
}
const wasm = JSON.stringify(uses(Drivine.wasmSqliteDriver(await sqlite3InitModule()).DatabaseSync, 'uses.db'));
if (node !== wasm) {
    console.error(`The wasm adapter differs from node:sqlite:\n  node:sqlite ${node}\n  wasm        ${wasm}`);
    process.exit(1);
}

// A statement no longer reachable is finalized, as node:sqlite's is when collected: the wasm build's database would
// otherwise hold each one it prepared until it closes. (Needs --expose-gc.)
{
    const sqlite3 = await sqlite3InitModule();
    const DB = sqlite3.oo1.DB;
    let opened;
    sqlite3.oo1.DB = function (...args) {
        return (opened = new DB(...args));
    };
    const db = new (Drivine.wasmSqliteDriver(sqlite3).DatabaseSync)('statements.db');
    for (let i = 0; i < 100; i++) db.prepare('SELECT 1 AS n').get();
    for (let i = 0; i < 10 && opened.openStatementCount() > 0; i++) {
        globalThis.gc();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (opened.openStatementCount() > 0) {
        console.error(`The wasm adapter holds ${opened.openStatementCount()} statements no longer reachable.`);
        process.exit(1);
    }
    db.close();
}

// A connection whose host functions are not of the compiler's version is refused as it opens, and not handed out: here
// a compiler that needs another version than the functions registered give.
{
    const needed = compiler.hostVersion() + 1;
    Drivine.useCypherCompiler({ ...compiler, hostVersion: () => needed });
    const other = new Drivine.SqliteConnectionProvider('page', Drivine.DatabaseType.SQLITE, 'versions.db');
    const refused = await other.connect().then(
        () => 'handed out',
        (e) => e.message
    );
    Drivine.useCypherCompiler(compiler);
    const expected = `SQLite's drivine_ functions are version ${needed - 1}, the compiler needs ${needed}:`;
    if (!refused.startsWith(expected)) {
        console.error(`The browser bundle's connection of other host functions was ${refused}, not refused.`);
        process.exit(1);
    }
    const connection = await other.connect();
    await connection.release();
    await other.end();
}
console.log('The browser bundle runs compiled Cypher on SQLite wasm, with no Node globals.');
