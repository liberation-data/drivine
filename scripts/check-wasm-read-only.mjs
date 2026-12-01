// A read-only connection to SQLite's wasm build (src/browser/WasmSqlite.ts) is refused every write, and neither it nor
// the connections that write change what the other has (#892). What is tried of it is tried of node:sqlite's too, on a
// file, and comes out the same, but where a check says. Run in CI with smoke-browser-bundle.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync as NodeDatabase } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import * as compiler from '@liberation-data/drivine-cypher-compiler';

const entry = fileURLToPath(new URL('../src/browser/index.ts', import.meta.url));
const out = fileURLToPath(new URL('../node_modules/.drivine-read-only.mjs', import.meta.url));
await build({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'esm', outfile: out, logLevel: 'silent', tsconfig: 'tsconfig.json' });
const Drivine = await import(out).finally(() => rmSync(out, { force: true }));

// The wasm build says each refusal on the console.
console.error = console.warn = () => undefined;
const sqlite3 = await sqlite3InitModule();
const { DatabaseSync } = Drivine.wasmSqliteDriver(sqlite3);
const dir = mkdtempSync(path.join(tmpdir(), 'drivine-read-only-'));
const drivers = { node: NodeDatabase, wasm: DatabaseSync };
let made = 0;

/** A connection that writes to a database of its own, with a row written, one that only reads, and what it all holds. */
function pair(Database) {
    const file = path.join(dir, `t${++made}.db`);
    const writer = new Database(file);
    writer.exec('PRAGMA busy_timeout = 0; CREATE TABLE t(a); INSERT INTO t VALUES (1); CREATE INDEX t_a ON t(a)');
    const reader = new Database(file, { readOnly: true });
    reader.exec('PRAGMA busy_timeout = 0');
    const held = () => JSON.stringify([
        writer.prepare('SELECT a FROM t').all(),
        writer.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),
        ['query_only', 'foreign_keys', 'writable_schema', 'user_version', 'recursive_triggers'].map((it) => writer.prepare(`PRAGMA ${it}`).get()),
        writer.prepare('SELECT name FROM pragma_database_list').all()
    ]);
    return { file, writer, reader, held };
}
/** What `f` gives, or the message it fails with, as plain JSON. */
const tried = (f) => {
    try {
        return JSON.parse(JSON.stringify(f() ?? 'ran', (_, v) => (typeof v === 'bigint' ? `${v}n` : v)));
    } catch (e) {
        return `refused: ${e.message}`;
    }
};
const tests = {};
/** A check whose outcomes, as `of` gives them for each driver, must be the same, and are then passed to `also`. */
const alike = (name, of, also = () => undefined) => {
    tests[name] = () => {
        const [node, wasm] = [of(drivers.node), of(drivers.wasm)];
        assert.deepEqual(wasm, node);
        also(wasm);
    };
};

const STATEMENTS = [
    'INSERT INTO t VALUES (2)', 'UPDATE t SET a = 2', 'DELETE FROM t', 'REPLACE INTO t VALUES (2)', 'INSERT INTO t VALUES (2) RETURNING a',
    'WITH x AS (SELECT 2 AS a) INSERT INTO t SELECT a FROM x', 'CREATE TABLE u(a)', 'CREATE TABLE IF NOT EXISTS t(a)', 'DROP TABLE t',
    'CREATE INDEX i ON t(a)', 'ALTER TABLE t ADD COLUMN b', 'REINDEX', 'ANALYZE', 'PRAGMA user_version = 3', 'CREATE VIEW v AS SELECT 1',
    'CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END', 'CREATE TEMP TABLE tt(a)', 'INSERT INTO sqlite_master VALUES (1, 2, 3, 4, 5)',
    'PRAGMA query_only = OFF', 'PRAGMA foreign_keys = ON', 'PRAGMA foreign_keys = OFF', 'PRAGMA writable_schema = ON', 'PRAGMA recursive_triggers = ON',
    'DETACH main', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT s', 'RELEASE s', 'SELECT a FROM t',
    'PRAGMA table_info(t)', 'PRAGMA integrity_check', 'SELECT name FROM pragma_table_info(\'t\')', 'EXPLAIN INSERT INTO t VALUES (2)'
];
const SEVERAL = [
    'PRAGMA query_only = OFF; INSERT INTO t VALUES (2)', 'pragma QUERY_ONLY(0); INSERT INTO t VALUES (2)', 'SELECT 1; INSERT INTO t VALUES (2)',
    'PRAGMA writable_schema = ON; DELETE FROM sqlite_master', 'BEGIN; INSERT INTO t VALUES (2)', 'SAVEPOINT s; DELETE FROM t'
];
alike('refuses what node:sqlite refuses, by exec and by each way a statement runs, and changes nothing', (Database) =>
    [...STATEMENTS, ...SEVERAL].flatMap((sql) =>
        ['exec', 'run', 'all', 'get', 'iterate'].filter((way) => way === 'exec' || STATEMENTS.includes(sql)).map((way) => {
            const { writer, reader, held } = pair(Database);
            const before = held();
            const outcome = tried(() => (way === 'exec' ? reader.exec(sql) : way === 'iterate' ? [...reader.prepare(sql).iterate()] : reader.prepare(sql)[way]()));
            const after = held();
            tried(() => reader.exec('ROLLBACK'));
            // Node's own guard of the schema (its defensive mode) words one refusal otherwise.
            const said = /writable_schema.*DELETE/.test(sql) ? String(outcome).slice(0, 7) : outcome;
            return [way, sql, way === 'run' ? typeof said === 'string' ? said : 'ran' : said, after === before, tried(() => writer.exec('INSERT INTO t VALUES (3)'))];
        })
    ), (outcomes) => outcomes.forEach(([way, sql, , unchanged, writes]) => assert.ok(unchanged && writes === 'ran', `${way} ${sql}`)));
alike('opens nothing that is not there', (Database) => {
    const file = path.join(dir, 'nowhere.db');
    const first = tried(() => new Database(file, { readOnly: true }) && 'opened');
    new Database(file).exec('CREATE TABLE IF NOT EXISTS made(a)');
    return [first, tried(() => new Database(file, { readOnly: true }) && 'opened')];
}, (it) => assert.deepEqual(it, ['refused: unable to open database file', 'opened']));
alike("a function is its own connection's", (Database) => {
    const { writer, reader, held } = pair(Database);
    const before = held();
    const put = (db) => db.function('put', {}, () => (db.exec('INSERT INTO t VALUES (9)'), 1));
    put(writer);
    const outcomes = [tried(() => reader.prepare('SELECT put() AS p').get())];
    put(reader);
    outcomes.push(tried(() => reader.prepare('SELECT put() AS p').get()), held() === before, tried(() => writer.prepare('SELECT put() AS p').get()));
    return [...outcomes, writer.prepare('SELECT count(*) AS n FROM t').get().n];
}, (it) => assert.deepEqual(it.slice(2), [true, { p: 1 }, 2]));
alike("a function replaced, and one of another arity, is the one called", (Database) => {
    const { writer } = pair(Database);
    const said = [];
    for (const f of [() => 'one', () => 'two', (a) => `arg ${a}`]) writer.function('f', {}, f);
    said.push(writer.prepare("SELECT f() AS a, f('x') AS b").get());
    return tried(() => said);
});
alike('what was committed outlives every connection', (Database) => {
    const { file, writer, reader } = pair(Database);
    reader.close();
    writer.close();
    const read = () => new Database(file, { readOnly: true }).prepare('SELECT a FROM t').all();
    return tried(read);
}, (it) => assert.deepEqual(it, [{ a: 1 }]));
tests['one driver does not see another\'s, nor a path one named like it'] = () => {
    const other = Drivine.wasmSqliteDriver(sqlite3).DatabaseSync;
    for (const name of ['a b', 'a%20b', 'a?vfs=x', 'a#b', 'é', "a'b", '/a', 'a&mode=ro', ':memory:', 'a', 'a\0b', 'a\0c', '%00', '\ud800', '\ud801', `${'p'.repeat(2000)}1`, `${'p'.repeat(2000)}2`]) {
        const db = new DatabaseSync(name);
        db.exec('CREATE TABLE only(a)');
        assert.equal(new DatabaseSync(name, { readOnly: true }).prepare('SELECT count(*) AS n FROM only').get().n, 0);
        assert.throws(() => new other(name, { readOnly: true }), /unable to open/);
        assert.throws(() => new other(name).exec('SELECT * FROM only'), /no such table/);
    }
};
tests['gives back each function a closed connection installed'] = () => {
    const { wasm } = sqlite3;
    const [install, uninstall] = [wasm.installFunction, wasm.uninstallFunction];
    const pointers = new Set();
    // The authorizer's is installed another way, and only given back by this one.
    wasm.installFunction = (...a) => {
        const pointer = install.apply(wasm, a);
        pointers.add(pointer);
        return pointer;
    };
    wasm.uninstallFunction = (pointer) => (pointers.delete(pointer), uninstall.call(wasm, pointer));
    const driver = Drivine.wasmSqliteDriver(sqlite3);
    Drivine.SqliteFunctions.register(new driver.DatabaseSync('f.db'));
    const shared = pointers.size;
    Drivine.SqliteFunctions.register(new driver.DatabaseSync('f.db'));
    assert.equal(pointers.size, shared);
    for (let i = 0; i < 3; i++) {
        const db = new driver.DatabaseSync('f.db', { readOnly: true });
        Drivine.SqliteFunctions.register(db);
        Drivine.SqliteFunctions.register(db);
        assert.equal(pointers.size, 2 * shared);
        db.close();
        assert.equal(pointers.size, shared);
    }
    [wasm.installFunction, wasm.uninstallFunction] = [install, uninstall];
    const open = () => new driver.DatabaseSync('f.db', { readOnly: true }).close();
    open();
    const table = wasm.functionTable().length;
    for (let i = 0; i < 50; i++) open();
    assert.equal(wasm.functionTable().length, table);
};
tests['refuses each write Drivine itself makes, and compiled Cypher that writes, and reads the rest'] = async () => {
    Drivine.useSqliteDriver({ DatabaseSync });
    Drivine.useCypherCompiler(compiler);
    const provider = new Drivine.SqliteConnectionProvider('p', Drivine.DatabaseType.SQLITE, 'cypher.db', { graph: 'g' });
    const manager = new Drivine.NonTransactionalPersistenceManager(provider, 'p', Drivine.DatabaseType.SQLITE);
    const run = (text) => manager.query(new Drivine.QuerySpecification(Drivine.cypherStatement(text)));
    await run("CREATE (:Person {name: 'Ann'})-[:KNOWS]->(:Person {name: 'Bo'})");
    const reader = new DatabaseSync('cypher.db', { readOnly: true });
    Drivine.SqliteFunctions.register(reader);
    const compile = new Drivine.SharedCypherCompiler('sqlite', { name: 'g' });
    const held = async () => JSON.stringify(await run('MATCH (n) OPTIONAL MATCH (n)-[r]->(m) RETURN n, type(r), m ORDER BY n.name'));
    const before = await held();
    for (const text of [
        'CREATE (:Person)', "MERGE (:Person {name: 'Cy'})", "MATCH (n) SET n.name = 'x'", 'MATCH (n) REMOVE n.name', 'MATCH (n) DETACH DELETE n',
        'FOREACH (i IN [1, 2] | CREATE (:Person))', 'CALL { CREATE (x:Person) RETURN x } RETURN x', 'MATCH (a), (b) CREATE (a)-[:R]->(b)', 'MATCH ()-[r]->() DELETE r'
    ]) {
        assert.throws(() => reader.prepare(compile.compile(text).sql).all(), /readonly/, `ran ${text}`);
        assert.equal(await held(), before, `${text} changed the graph`);
    }
    assert.throws(() => reader.prepare("SELECT drivine_delete('g', '[1]') AS d").get(), /readonly/);
    assert.equal(await held(), before);
    for (const text of ['MATCH (n) RETURN n.name ORDER BY n.name', 'RETURN date() IS NOT NULL AS d', "RETURN 'a' =~ 'a.*' AS m", 'CALL db.labels() YIELD label RETURN label']) {
        assert.ok(reader.prepare(compile.compile(text).sql).all().length, text);
    }
    await run("CREATE (:Person {name: 'Di'})");
    assert.deepEqual(await run('MATCH (n) RETURN count(n) AS n'), [3]);
    await Promise.all(Array.from({ length: 30 }, (_, i) => run(i % 2 ? `CREATE (:Many {i: ${i}})` : 'MATCH (n:Many) RETURN count(n)')));
    assert.deepEqual(await run('MATCH (n:Many) RETURN count(n) AS n'), [15]);
};

// Where it is stricter than a file: there, one may be attached, and a URI that names its mode twice attaches it to write.
tests['attaches nothing, by any name, and makes no copy of itself'] = () => {
    for (const [at, ...names] of [
        ['/twice.db', '/twice.db', 'file:/twice.db', 'file:/twice.db?mode=memory&mode=rwc', 'file:/twice.db?mode=memory&mode=rw', 'file:/twice.db?mode=%6demory&mode=rwc', 'file:/made.db?mode=memory&mode=rwc'],
        ['file:/twice?vfs=memdb', 'file:/twice?vfs=memdb', 'file:/twice?vfs=memdb&mode=memory&mode=rwc', ':memory:', '']
    ]) for (const name of names) for (const way of ['literal', 'bound', 'computed', 'into']) {
        const { writer, reader, held } = pair(DatabaseSync);
        writer.exec(`ATTACH '${at}' AS o; DROP TABLE IF EXISTS o.u; CREATE TABLE o.u(a); INSERT INTO o.u VALUES (1)`);
        const before = held();
        assert.throws(() => {
            if (way === 'bound') reader.prepare('ATTACH ? AS z').run(name);
            else reader.exec(way === 'into' ? `VACUUM INTO '${name || '/into.db'}'` : way === 'literal' ? `ATTACH '${name}' AS z` : `ATTACH '${name}' || '' AS z`);
        }, undefined, `${way} ${name}`);
        tried(() => reader.exec('DELETE FROM z.u'));
        assert.equal(writer.prepare('SELECT count(*) AS n FROM o.u').get().n, 1, `${way} ${name}`);
        assert.equal(held(), before);
        writer.exec('DETACH o');
    }
};
// And there, a read-only connection may take the lock a write waits for.
tests['starts no transaction that writes'] = () => {
    const { reader } = pair(DatabaseSync);
    for (const begin of ['BEGIN IMMEDIATE', 'BEGIN EXCLUSIVE']) assert.throws(() => reader.exec(begin), /readonly/);
};
alike('is not closed by a function it is calling', (Database) => {
    const { reader } = pair(Database);
    let closed;
    reader.function('f', {}, () => ((closed = tried(() => reader.close())), 1));
    return [tried(() => reader.prepare('SELECT f() AS v FROM t').all()), closed, tried(() => reader.close())];
}, (it) => assert.deepEqual(it, [[{ v: 1 }], 'refused: database cannot be closed while in a callback', 'ran']));
alike('pragmas are its own', (Database) => {
    const { writer, reader } = pair(Database);
    const of = (db) => ['foreign_keys', 'query_only', 'recursive_triggers'].map((it) => db.prepare(`PRAGMA ${it}`).get());
    writer.exec('PRAGMA foreign_keys = OFF; PRAGMA recursive_triggers = ON');
    reader.exec('PRAGMA query_only = ON; PRAGMA foreign_keys = ON');
    return tried(() => [of(writer), of(reader)]);
});
tests['is a copy: what is written after it opened is not in it, and it keeps no write waiting'] = () => {
    const { file, writer, reader, held } = pair(DatabaseSync);
    const rows = reader.prepare('SELECT a FROM t').iterate();
    rows.next();
    tried(() => reader.exec('BEGIN'));
    writer.exec('INSERT INTO t VALUES (2); CREATE TABLE u(a)');
    writer.exec('BEGIN IMMEDIATE; INSERT INTO t VALUES (3); SAVEPOINT s');
    for (const sql of ['ROLLBACK', 'COMMIT', 'ROLLBACK TO s', 'RELEASE s']) tried(() => reader.exec(sql));
    writer.exec('COMMIT');
    assert.deepEqual(reader.prepare('SELECT a FROM t').all(), [{ a: 1 }]);
    assert.deepEqual(new DatabaseSync(file, { readOnly: true }).prepare('SELECT a FROM t ORDER BY a').all(), [{ a: 1 }, { a: 2 }, { a: 3 }]);
    const before = held();
    reader.close();
    assert.equal(held(), before);
};
tests['does not open while a transaction is being written, as its writes are not committed, and is waited for'] = () => {
    const { file, writer } = pair(DatabaseSync);
    const open = () => new DatabaseSync(file, { readOnly: true });
    for (const begin of ['BEGIN', 'BEGIN IMMEDIATE', 'SAVEPOINT s']) {
        writer.exec(`${begin}; INSERT INTO t VALUES (2)`);
        assert.throws(open, { message: 'database is locked' });
        writer.exec('ROLLBACK');
        assert.deepEqual(open().prepare('SELECT a FROM t').all(), [{ a: 1 }]);
    }
};
tests['does not open while a statement is writing, its rows half read or in its own function'] = () => {
    const { file, writer } = pair(DatabaseSync);
    const open = () => new DatabaseSync(file, { readOnly: true });
    const rows = writer.prepare('INSERT INTO t VALUES (2), (3) RETURNING a').iterate();
    rows.next();
    assert.throws(open, { message: 'database is locked' });
    assert.equal([...rows].length, 1);
    assert.equal(open().prepare('SELECT count(*) AS n FROM t').get().n, 3);
    let said;
    writer.function('during', {}, () => ((said = tried(open)), 1));
    writer.prepare('UPDATE t SET a = a + during()').run();
    assert.equal(said, 'refused: database is locked');
    // A transaction that has written nothing hides nothing.
    writer.exec('BEGIN');
    assert.equal(open().prepare('SELECT count(*) AS n FROM t').get().n, 3);
    writer.exec('COMMIT');
};
tests['opens while another connection is reading, and an empty database'] = () => {
    const { file, writer } = pair(DatabaseSync);
    writer.exec('INSERT INTO t VALUES (2)');
    const rows = writer.prepare('SELECT a FROM t').iterate();
    rows.next();
    assert.equal(new DatabaseSync(file, { readOnly: true }).prepare('SELECT count(*) AS n FROM t').get().n, 2);
    assert.equal([...rows].length, 1);
    new DatabaseSync('empty.db');
    assert.equal(new DatabaseSync('empty.db', { readOnly: true }).prepare('SELECT count(*) AS n FROM sqlite_master').get().n, 0);
};
tests['leaves an empty database as it was, in any state, and refuses the write there too'] = () => {
    for (const [i, state] of ['SELECT 1', 'BEGIN', 'SAVEPOINT s', 'PRAGMA query_only = ON'].entries()) {
        const writer = new DatabaseSync(`void${i}`);
        writer.exec(state);
        const reader = new DatabaseSync(`void${i}`, { readOnly: true });
        assert.equal(reader.prepare('SELECT count(*) AS n FROM sqlite_master').get().n, 0);
        for (const sql of ['CREATE TABLE t(a)', 'PRAGMA user_version = 3']) assert.throws(() => reader.exec(sql), /readonly/, sql);
        tried(() => writer.exec('ROLLBACK'));
        writer.exec('PRAGMA query_only = OFF; PRAGMA page_size = 4096; PRAGMA auto_vacuum = 1; CREATE TABLE t(a)');
        assert.deepEqual([writer.prepare('PRAGMA page_size').get(), writer.prepare('PRAGMA auto_vacuum').get()], [{ page_size: 4096 }, { auto_vacuum: 1 }], state);
    }
};
tests["changes no setting that is the whole build's"] = () => {
    const { writer, reader } = pair(DatabaseSync);
    for (const it of ['hard_heap_limit', 'soft_heap_limit', 'temp_store_directory']) {
        const of = () => writer.prepare(`PRAGMA ${it}`).get();
        const before = of();
        const set = it === 'temp_store_directory' ? "'/'" : '100000000';
        for (const sql of [`PRAGMA ${it} = ${set}`, `PRAGMA main.${it.toUpperCase()}(${set})`, `SELECT * FROM pragma_${it}(${set})`]) {
            tried(() => reader.exec(sql));
            assert.deepEqual(of(), before, sql);
        }
        assert.deepEqual(reader.prepare(`PRAGMA ${it}`).get(), before);
    }
};
tests['gives back the memory of each copy'] = () => {
    const { file, writer } = pair(DatabaseSync);
    writer.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO t SELECT hex(randomblob(50)) FROM n");
    const size = () => sqlite3.wasm.heap8u().length;
    for (let i = 0; i < 20; i++) new DatabaseSync(file, { readOnly: true }).close();
    const before = size();
    for (let i = 0; i < 200; i++) new DatabaseSync(file, { readOnly: true }).close();
    assert.equal(size(), before);
};
tests['a page reads by a session of its own, on a read-only connection, as Studio does on Node'] = async () => {
    Drivine.useSqliteDriver({ DatabaseSync });
    Drivine.useCypherCompiler(compiler);
    const provider = new Drivine.SqliteConnectionProvider('p', Drivine.DatabaseType.SQLITE, 'session.db', { graph: 'g' });
    const manager = new Drivine.NonTransactionalPersistenceManager(provider, 'p', Drivine.DatabaseType.SQLITE);
    const cypher = (text) => new Drivine.QuerySpecification(Drivine.cypherStatement(text));
    await manager.execute(cypher("CREATE (:Person {name: 'Ann', n: 9007199254740993})-[:KNOWS]->(:Person)"));
    assert.equal(Drivine.DEFAULT_BUSY_TIMEOUT_MILLIS, 30_000);
    const db = new DatabaseSync('session.db', { readOnly: true });
    Drivine.SqliteFunctions.register(db);
    const session = new Drivine.SqliteConnection(
        db, new Drivine.PostgresResultMapper(), Drivine.DEFAULT_BUSY_TIMEOUT_MILLIS, (it) => it.close(), 'g'
    );
    assert.deepEqual(await session.query(cypher('MATCH (n)-[:KNOWS]->() RETURN n.name, n.n')), [['Ann', 9007199254740993n]]);
    const { edges } = new Drivine.SqliteGraph('g');
    assert.deepEqual(await session.query(new Drivine.QuerySpecification(`SELECT src, dst FROM ${edges}`)), [{ src: 1, dst: 2 }]);
    await assert.rejects(session.query(cypher('CREATE (:Person)')), /readonly/);
    await session.release();
    assert.throws(() => db.prepare('SELECT 1').get());
};

let failures = 0;
for (const [name, test] of Object.entries(tests)) {
    try {
        await test();
    } catch (e) {
        failures++;
        console.log(`FAILED: ${name}\n  ${e.message}`);
    }
}
rmSync(dir, { recursive: true, force: true });
console.log(`${Object.keys(tests).length - failures} of ${Object.keys(tests).length} checks of a read-only wasm connection passed.`);
process.exit(failures ? 1 : 0);
