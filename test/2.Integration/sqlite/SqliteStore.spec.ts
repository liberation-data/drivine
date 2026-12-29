import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    above,
    backendFor,
    caseOf,
    count,
    equalTo,
    Connection,
    CursorSpecification,
    DatabaseRegistry,
    DatabaseType,
    FullTextIndex,
    fullTextIndex,
    GraphRelationship,
    GraphView,
    inDrivineContext,
    key,
    max,
    min,
    ModelRegistry,
    NodeFragment,
    NodeId,
    NodeStamp,
    PersistenceManager,
    PersistenceManagerFactory,
    QuerySpecification,
    rangeIndex,
    Root,
    SqliteBackend,
    SqliteGraph,
    StatelessGraphObjectManager,
    TransactionContextHolder,
    uniquenessConstraint,
    VectorIndex,
    vectorIndex
} from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger';
import { LONG_LOCK_MILLIS } from '@/connection/sqlite/SqliteConnection';
import { SharedCypherCompiler } from '@/cypher/SharedCypherCompiler';
import { JSON_ROWS } from '@/backend/sqlite/SqliteGraph';

jest.setTimeout(30_000);

@NodeFragment({ labels: ['SqliteStore', 'Ticket'] })
class Ticket {
    @NodeId() id: string;
    title?: string;
    priority?: number;
    openedAt?: Date;
    @NodeStamp() stamp?: string;
}

@NodeFragment({ labels: ['SqliteStore', 'Café'] })
class Cafe {
    @NodeId() id: string;
    name?: string;
}

@NodeFragment({ labels: ['SqliteStore', 'Doc'] })
class Doc {
    @NodeId() id: string;
    @FullTextIndex() body?: string;
    @VectorIndex({ dimensions: 3 }) embedding?: number[];
}

@NodeFragment({ labels: ['SqliteStore', 'Moment'] })
class Moment {
    @NodeId() id: string;
    at?: Date;
    open?: boolean;
    flags?: boolean[];
    days?: Date[];
    count?: number;
}

@NodeFragment({ labels: ['SqliteStore', 'Seat'] })
class Seat {
    @NodeId() number: number;
    row?: string;
}

@GraphView()
class Regular {
    @Root() ticket: Ticket;
    @GraphRelationship({ type: 'AT', target: () => Cafe }) cafes: Cafe[] = [];
}

const ticket = (id: string, fields: Partial<Ticket> = {}): Ticket => Object.assign(new Ticket(), { id, ...fields });
const cafe = (id: string, name: string): Cafe => Object.assign(new Cafe(), { id, name });

/** A store of its own: a file in a folder of its own, removed after. */
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-sqlite-'));
const file = (name: string): string => path.join(folder, name);

/** Registers a store on the file, named after it, and gives a persistence manager on it. */
function store(name: string, graph?: string, busyTimeoutMillis?: number): PersistenceManager {
    DatabaseRegistry.getInstance()
        .builder()
        .withProperties({
            databaseType: DatabaseType.SQLITE,
            host: '',
            databaseName: file(`${name}.db`),
            defaultGraphPath: graph,
            connectionTimeout: busyTimeoutMillis
        })
        .register(name);
    return new PersistenceManagerFactory(DatabaseRegistry.getInstance(), TransactionContextHolder.getInstance()).get(
        name,
        'NON_TRANSACTIONAL'
    );
}

async function connection(name: string): Promise<Connection> {
    return DatabaseRegistry.getInstance().connectionProvider(name)!.connect();
}

/** The rows of a statement of plain SQL. */
async function rows(pm: PersistenceManager, sql: string, bindings: Record<string, any> = {}): Promise<any[]> {
    return pm.query(new QuerySpecification(sql).bind(bindings));
}

/** The names of the tables and indexes the graph's statements make, in order of name. */
function made(graph: SqliteGraph): string[] {
    return graph.ddl.flatMap((it) => /IF NOT EXISTS (\w+)/.exec(it)?.[1] ?? []).sort();
}

describe('a SQLite store', () => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;

    beforeAll(() => {
        pm = store('main');
        gom = new StatelessGraphObjectManager(pm, backendFor(DatabaseType.SQLITE), new ModelRegistry());
    });

    beforeEach(async () => {
        await pm.execute(new QuerySpecification(`DELETE FROM drivine_node WHERE instr(labels, '"SqliteStore"') > 0`));
    });

    afterAll(async () => {
        await Promise.all(DatabaseRegistry.getInstance().providers.map(async (it) => it.end()));
        DatabaseRegistry.tearDown();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    describe('its file', () => {
        it("should make the graph's tables on the first connection, as the shared module makes them", async () => {
            const tables = await rows(
                pm,
                `SELECT name, sql FROM sqlite_master WHERE name LIKE 'drivine%' ORDER BY name`
            );
            expect(tables.map((it) => it.name)).toEqual(made(new SqliteGraph()));
            expect(tables.find((it) => it.name === 'drivine_node').sql).toEqual(
                new SqliteGraph().ddl[0].replace(' IF NOT EXISTS', '')
            );
        });

        it("should make the tables of another graph at an object manager's first statement", async () => {
            const other = new StatelessGraphObjectManager(
                pm,
                backendFor(DatabaseType.SQLITE, 'tickets'),
                new ModelRegistry()
            );
            expect(await rows(pm, `SELECT name FROM sqlite_master WHERE name = 'tickets_node'`)).toEqual([]);
            expect(await other.count(Ticket)).toBe(0);
            expect((await rows(pm, `SELECT name FROM sqlite_master WHERE name LIKE 'tickets_%'`)).length).toBe(
                made(new SqliteGraph('tickets')).length
            );
        });

        it('should make the tables once when many connections first ask for them together', async () => {
            const racing = store('racing', 'race');
            await Promise.all(
                Array.from({ length: 8 }, async () => racing.query(new QuerySpecification('SELECT 1 AS one')))
            );
            const race = new SqliteGraph('race');
            expect((await rows(racing, race.made))[0].made).toBe(race.ddl.length);
        });

        it('should open each connection writing ahead to a log and keeping foreign keys', async () => {
            expect(await rows(pm, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
            expect(await rows(pm, 'PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }]);
        });

        it('should open every connection of the pool so, with the functions registered, not only the first', async () => {
            const opened = [await connection('main'), await connection('main'), await connection('main')];
            try {
                for (const it of opened) {
                    const [row] = await it.query(
                        new QuerySpecification(
                            `SELECT (SELECT journal_mode FROM pragma_journal_mode) AS journal, ` +
                                `(SELECT foreign_keys FROM pragma_foreign_keys) AS fk, ` +
                                `(SELECT timeout FROM pragma_busy_timeout) AS busy, drivine_lower('ÀB') AS lowered`
                        )
                    );
                    expect(row).toEqual({ journal: 'wal', fk: 1, busy: 0, lowered: 'àb' });
                }
            } finally {
                await Promise.all(opened.map(async (it) => it.release()));
            }
        });

        it('should close a connection given back after the store ended, and open a new one when asked again', async () => {
            store('ending');
            const held = (await connection('ending')) as Connection & { db: { prepare(sql: string): unknown } };
            await DatabaseRegistry.getInstance().connectionProvider('ending')!.end();
            await held.release();
            expect(() => held.db.prepare('SELECT 1')).toThrow(/not open/);
            const again = await connection('ending');
            try {
                expect(await again.query(new QuerySpecification('SELECT 1 AS one'))).toEqual([{ one: 1 }]);
            } finally {
                await again.release();
            }
        });

        it('should refuse a store with no file, as each pooled connection would open a database of its own', () => {
            const builder = DatabaseRegistry.getInstance()
                .builder()
                .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: ':memory:' });
            expect(() => builder.register('memory')).toThrow(/names no file/);
        });

        it('should name the file it could not open', async () => {
            const lost = path.join(folder, 'missing', 'lost.db');
            DatabaseRegistry.getInstance()
                .builder()
                .withProperties({ databaseType: DatabaseType.SQLITE, host: '', databaseName: lost })
                .register('lost');
            await expect(connection('lost')).rejects.toThrow(
                `Could not open the SQLite file '${lost}': unable to open database file.`
            );
        });

        it('should run Cypher, compiled to its SQL over the graph', async () => {
            expect(
                await pm.query(
                    new QuerySpecification({
                        text: 'UNWIND [1, 2, 3] AS x RETURN sum(x) + $y',
                        language: 'CYPHER'
                    }).bind({ y: 4 })
                )
            ).toEqual([10]);
        });

        it('should refuse a cursor over Cypher, which a query compiles', async () => {
            await expect(
                connection('main').then(async (it) => {
                    try {
                        return await it.openCursor(
                            new CursorSpecification({ text: 'MATCH (n) RETURN n', language: 'CYPHER' })
                        );
                    } finally {
                        await it.release();
                    }
                })
            ).rejects.toThrow(/CYPHER is not run on SQLite/);
        });
    });

    describe('its layout', () => {
        it('should write labels sorted and unescaped, and properties and the stamp as drivine4j does', async () => {
            await gom.save(
                Object.assign(new Regular(), { ticket: ticket('t1', { title: 'Crash' }), cafes: [cafe('c1', 'Café')] })
            );
            const [row] = await rows(
                pm,
                `SELECT labels, props, stamp FROM drivine_node WHERE instr(labels, '"Café"') > 0 AND props ->> 'id' = 'c1'`
            );
            expect(row.labels).toEqual('["Café","SqliteStore"]');
            expect(JSON.parse(row.props)).toEqual({ id: 'c1', name: 'Café' });
            expect(row.stamp).toMatch(/^[0-9a-f]{16}:[0-9a-f]{16}$/);
            const [edge] = await rows(pm, `SELECT type, props FROM drivine_edge WHERE type = 'AT'`);
            expect(edge).toEqual({ type: 'AT', props: '{}' });
        });

        it('should keep the text of a number no save writes, and compare numbers by value', async () => {
            await gom.save(ticket('t1', { title: 'Crash' }));
            await pm.execute(
                new QuerySpecification(
                    `UPDATE drivine_node SET props = json_set(props, '$.weight', json('1.50'), '$.big', json('12345678901234567890')) ` +
                        `WHERE props ->> 'id' = 't1'`
                )
            );
            const stamp = (await gom.load(Ticket, 't1'))!.stamp!;
            await gom.save(ticket('t1', { title: 'Crash', priority: 2 }));
            const [row] = await rows(pm, `SELECT props FROM drivine_node WHERE props ->> 'id' = 't1'`);
            expect(row.props).toContain('"weight":1.50');
            expect(row.props).toContain('"big":12345678901234567890');
            expect((await gom.load(Ticket, 't1'))!.stamp).not.toEqual(stamp);
        });

        it('should order groups by a key as Cypher orders it: a text, a boolean, a number, and no value last', async () => {
            for (const props of [
                { title: 'b' },
                { title: true },
                { title: 10 },
                { title: 9 },
                {},
                { title: false },
                { title: 'a' }
            ]) {
                await pm.execute(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore","Ticket"]', $props)`
                    ).bind({ props: JSON.stringify({ id: `g${Object.values(props)[0] ?? ''}`, ...props }) })
                );
            }
            const titles = async (direction: 'asc' | 'desc'): Promise<unknown[]> =>
                (
                    await gom.groups.load(Ticket, {
                        keys: { title: key('title') },
                        aggregates: { n: count() },
                        orderBy: [['title', direction]]
                    })
                ).map((it: any) => it.title);
            // A boolean before a number, false before true, as Cypher orders them (drivine4j's SqliteSelect.groups).
            expect(await titles('asc')).toEqual(['a', 'b', false, true, 9, 10, undefined]);
            expect(await titles('desc')).toEqual([undefined, 10, 9, true, false, 'b', 'a']);
        });

        it('should order groups by a date key by its moment, and give a least and greatest text and date as text', async () => {
            // A date as the tag a save writes, its text first: by its text, `.5Z` would sort before `Z`, and the offset
            // last.
            const tags = [
                ['2024-01-01T00:00:00.5Z', '10000020240101000000500000000064800'],
                ['2024-01-01T00:00:00Z', '10000020240101000000000000000064800'],
                ['2024-01-01T01:00:00+02:00', '10000020231231230000000000000072000']
            ];
            for (const [i, [v, sorted]] of tags.entries()) {
                await pm.execute(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore","Moment"]', $props)`
                    ).bind({ props: JSON.stringify({ id: `m${i}`, at: { $t: 'datetime', v, s: sorted } }) })
                );
            }
            const ids = async (direction: 'asc' | 'desc'): Promise<unknown[]> =>
                (
                    await gom.groups.load(Moment, {
                        keys: { at: key('at') },
                        aggregates: { id: min('id') },
                        orderBy: [['at', direction]]
                    })
                ).map((it: any) => it.id);
            expect(await ids('asc')).toEqual(['m2', 'm1', 'm0']);
            expect(await ids('desc')).toEqual(['m0', 'm1', 'm2']);
            await gom.saveAll([
                ticket('t1', { priority: 1, title: 'pear', openedAt: new Date('2026-03-01T00:00:00.000Z') }),
                ticket('t2', { priority: 1, title: 'apple', openedAt: new Date('2026-01-01T00:00:00.000Z') }),
                ticket('t3', { priority: 1, title: 'quince', openedAt: new Date('2026-02-01T00:00:00.000Z') })
            ]);
            expect(
                await gom.groups.load(Ticket, {
                    keys: { priority: key('priority') },
                    aggregates: {
                        first: min('title'),
                        last: max('title'),
                        earliest: min('openedAt'),
                        latest: max('openedAt')
                    }
                })
            ).toEqual([
                {
                    priority: 1,
                    first: 'apple',
                    last: 'quince',
                    earliest: '2026-01-01T00:00:00Z',
                    latest: '2026-03-01T00:00:00Z'
                }
            ]);
        });

        it('should find a node by a whole number id, which node:sqlite binds as a real', async () => {
            await gom.save(Object.assign(new Seat(), { number: 7, row: 'F' }));
            expect((await gom.load(Seat, 7))?.row).toEqual('F');
            expect(await gom.delete(Seat, 7)).toBe(1);
            expect(await gom.count(Seat)).toBe(0);
        });

        it('should store a moment as its tag, as the module writes it in store layout 2', async () => {
            const openedAt = new Date('2026-11-02T10:30:00.123Z');
            await gom.save(ticket('t1', { openedAt }));
            const [row] = await rows(
                pm,
                `SELECT props -> 'openedAt' AS at FROM drivine_node WHERE props ->> 'id' = 't1'`
            );
            expect(JSON.parse(row.at)).toEqual({
                $t: 'datetime',
                v: '2026-11-02T10:30:00.123Z',
                s: '10000020261102103000123000000064800'
            });
            // Read back as its text, as a save of a moment was before layout 2: TypeScript records no type of the field,
            // so it isn't known to be a Date (#807).
            expect((await gom.load(Ticket, 't1'))!.openedAt).toEqual('2026-11-02T10:30:00.123Z');
        });

        it("should find a name ignoring case by the module's drivine_lower on both sides, not JavaScript's lowering (#991)", async () => {
            // U+A7CE, which JavaScript's Unicode lowers and the module's drivine_lower leaves as it is.
            expect('\uA7CE'.toLowerCase()).not.toEqual('\uA7CE');
            await gom.save(Object.assign(new Cafe(), { id: 'c1', name: '\uA7CEx Café' }));
            const found = async (where: (q: any) => any): Promise<string[]> =>
                (await gom.loadAll(Cafe, (q) => ({ where: where(q) }))).map((it) => it.id);
            expect(await found((q) => q.name.eqIgnoreCase('\uA7CEX CAFÉ'))).toEqual(['c1']);
            expect(await found((q) => q.name.containsIgnoreCase('\uA7CEX'))).toEqual(['c1']);
        });

        // The DSL's filters, seeks and orders are the module's fragments (drivine-cypher-spec#235), which compare a
        // date by the tag layout 2 holds it as (#771).
        it('should compare, seek and patch a boolean and a date as a save stores them', async () => {
            const first = new Date('2026-01-01T00:00:00.000Z');
            const second = new Date('2026-02-01T00:00:00.000Z');
            const moment = (id: string, fields: Partial<Moment>): Moment =>
                Object.assign(new Moment(), { id, ...fields });
            await gom.saveAll([
                moment('m1', { at: first, open: true, flags: [true], days: [first], count: 1 }),
                moment('m2', { at: second, open: false, flags: [false], days: [second], count: 2 })
            ]);
            const found = async (where: (q: any) => any): Promise<string[]> =>
                (await gom.loadAll(Moment, (q) => ({ where: where(q) }))).map((it) => it.id).sort();
            expect(await found((q) => q.at.eq(first))).toEqual(['m1']);
            expect(await found((q) => q.at.gt(first))).toEqual(['m2']);
            expect(await found((q) => q.at.in([second]))).toEqual(['m2']);
            expect(await found((q) => q.open.eq(true))).toEqual(['m1']);
            expect(await found((q) => q.open.in([false]))).toEqual(['m2']);
            expect(await found((q) => q.open.notIn([false]))).toEqual(['m1']);
            expect(await found((q) => q.flags.hasItem(true))).toEqual(['m1']);
            expect(await found((q) => q.days.hasItem(second))).toEqual(['m2']);
            const after = async (seek: (q: any) => any, order: (q: any) => any): Promise<string[]> =>
                (await gom.loadAll(Moment, (q) => ({ orderBy: order(q), seek: seek(q) }))).map((it) => it.id);
            expect(
                await after(
                    (q) => q.at.after(first),
                    (q) => q.at.asc()
                )
            ).toEqual(['m2']);
            expect(
                await after(
                    (q) => q.open.after(false),
                    (q) => q.open.asc()
                )
            ).toEqual(['m1']);
            const ordered = await gom.loadAll(Moment, (q) => ({
                orderBy: caseOf([equalTo(q.open as any, false).then(0), above(q.at, first).then(1)], 2).asc()
            }));
            expect(ordered.map((it) => it.id)).toEqual(['m2', 'm1']);
            // A patch's condition is written into the statement the write function runs, each value as a literal.
            const patched = async (where: any, bindings?: Record<string, any>): Promise<boolean> =>
                (await gom.patch(Moment, 'm1', { set: { count: 3 }, where, bindings })).applied;
            expect(await patched((q: any) => q.at.eq(first))).toBe(true);
            expect(await patched((q: any) => q.open.eq(true))).toBe(true);
            expect(await patched((q: any) => q.open.in([true]))).toBe(true);
            expect(await patched((q: any) => q.days.hasItem(first))).toBe(true);
            expect(await patched((q: any) => q.open.eq(false))).toBe(false);
            expect(await patched('n.open = $open', { open: true })).toBe(true);
        });

        // Held: a raw where is SQL, not the query DSL, so the module's fragments don't write it. `n.at` reads the
        // property's JSON, which layout 2 holds a date as the tag of, and the date is written in as its ISO text, so the
        // two are never equal. The DSL's `q.at.eq(first)` above compares them; a raw where that compares a date needs
        // a way of its own to read the tag.
        it.failing('should compare a date in a raw where, n.at = $when, as a save stores it', async () => {
            const first = new Date('2026-01-01T00:00:00.000Z');
            await gom.save(Object.assign(new Moment(), { id: 'm1', at: first }));
            expect(
                (await gom.patch(Moment, 'm1', { set: { count: 3 }, where: 'n.at = $when', bindings: { when: first } }))
                    .applied
            ).toBe(true);
        });

        it('should mint the store identity once, as a node of the graph', async () => {
            const identity = await gom.storeIdentity();
            const again = await new StatelessGraphObjectManager(
                pm,
                backendFor(DatabaseType.SQLITE),
                new ModelRegistry()
            ).storeIdentity();
            expect(again.id).toEqual(identity.id);
            expect(identity.engine).toEqual(DatabaseType.SQLITE);
            const [row] = await rows(pm, `SELECT labels FROM drivine_node WHERE instr(labels, '"DrivineStore"') > 0`);
            expect(row.labels).toEqual('["DrivineStore"]');
        });

        it('should read a statement Drivine marks as JSON as the values it holds, and one written by hand as it is', async () => {
            const [json] = await rows(pm, `/* drivine:json */ SELECT json_object('a', 1) AS doc, 7 AS n`);
            expect(json).toEqual({ doc: { a: 1 }, n: 7 });
            const [plain] = await rows(pm, `SELECT json_object('a', 1) AS doc`);
            expect(plain).toEqual({ doc: '{"a":1}' });
        });

        it('should read a cursor in batches, each row of a statement marked as JSON as the value it holds', async () => {
            const open = await connection('main');
            try {
                const cursor = await open.openCursor<any>(
                    new CursorSpecification(
                        `/* drivine:json */ WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c ` +
                            `WHERE n < 7) SELECT json_object('n', n) AS doc FROM c ORDER BY n`
                    ).batchSize(3)
                );
                const seen: number[] = [];
                for await (const row of cursor) {
                    seen.push(row.doc.n);
                    // node:sqlite's iterator runs the statement again past its end: a cursor that reads on never ends.
                    if (seen.length > 7) {
                        break;
                    }
                }
                await cursor.close();
                expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
            } finally {
                await open.release();
            }
        });
    });

    describe('its cursors', () => {
        /** A statement of the numbers 1 to 7, a row each, which reads the file, as one over the graph does. */
        const seven = new CursorSpecification<any>(
            `/* drivine:json */ WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 7) ` +
                `SELECT json_object('n', n) AS doc FROM c CROSS JOIN sqlite_master m WHERE m.name = 'drivine_node' ` +
                `ORDER BY n`
        ).batchSize(3);
        const insert = (id: string): QuerySpecification<void> =>
            new QuerySpecification(
                `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', json_object('id', '${id}'))`
            );
        const seen = async (open: Connection, id: string): Promise<any[]> =>
            open.query(new QuerySpecification(`SELECT COUNT(*) AS n FROM drivine_node WHERE props ->> 'id' = '${id}'`));

        it('should read cursors in a transaction, as a stream too, and close one read part way as it ends', async () => {
            const tpm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('main', 'TRANSACTIONAL');
            let partly: AsyncIterable<any>;
            const streamed = await inDrivineContext()
                .withTransaction()
                .run(async () => {
                    const all: number[] = [];
                    const stream = (await tpm.openCursor(seven)).asStream();
                    await new Promise((resolve, reject) =>
                        stream
                            .on('data', (row) => all.push(row.doc.n))
                            .on('end', resolve)
                            .on('error', reject)
                    );
                    partly = await tpm.openCursor(seven);
                    for await (const row of partly) {
                        if (row.doc.n === 2) {
                            break;
                        }
                    }
                    return all;
                });
            expect(streamed).toEqual([1, 2, 3, 4, 5, 6, 7]);
            // Its batch read, it reads no more.
            const rest: number[] = [];
            for await (const row of partly!) {
                rest.push(row.doc.n);
            }
            expect(rest).toEqual([3]);
            // The transaction's connection, given back, reads what another commits after it.
            const reused = await connection('main');
            const other = await connection('main');
            await other.query(insert('after-cursor'));
            await other.release();
            expect(await seen(reused, 'after-cursor')).toEqual([{ n: 1 }]);
            await reused.release();
        });

        it('should close the cursors a connection opened as it is given back, so its next user reads what is committed', async () => {
            const reader = await connection('main');
            const other = await connection('main');
            const rows = (await reader.openCursor(seven))[Symbol.asyncIterator]();
            expect((await rows.next()).value.doc.n).toEqual(1);
            await other.query(insert('while-open'));
            await other.release();
            await reader.release();
            // The pool gives the reader's connection back first.
            const next = await connection('main');
            try {
                expect(await seen(next, 'while-open')).toEqual([{ n: 1 }]);
                // Past its batch, it reads no more.
                expect((await rows.next()).value.doc.n).toEqual(2);
                expect((await rows.next()).value.doc.n).toEqual(3);
                expect((await rows.next()).done).toBe(true);
            } finally {
                await next.release();
            }
        });
    });

    describe('the functions it registers', () => {
        it('should read moments to the nanosecond, at their offsets', async () => {
            const [row] = await rows(
                pm,
                `SELECT drivine_epoch('1970-01-01T00:00:01.000000001Z') AS a, ` +
                    `drivine_epoch('2024-03-15T10:30:00+02:00') = drivine_epoch('2024-03-15T08:30:00') AS same, ` +
                    `drivine_epoch('2024-03-15T08:30:00.000000001') > drivine_epoch('2024-03-15T08:30:00Z') AS later, ` +
                    `drivine_epoch('not a moment') AS d`
            );
            expect(row).toEqual({ a: 1_000_000_001, same: 1, later: 1, d: null });
        });

        it('should read no moment from a day or a time not on the clock, nor one past what an integer holds', async () => {
            const [row] = await rows(
                pm,
                `SELECT drivine_epoch('2023-02-30T00:00:00Z') AS feb30, drivine_epoch('2023-01-01T24:00:00Z') AS h24, ` +
                    `drivine_epoch('2263-01-01T00:00:00Z') AS late, drivine_epoch('12024-01-01T00:00:00Z') AS wide, ` +
                    `drivine_epoch('0050-01-01T00:00:00Z') AS early, ` +
                    `drivine_epoch('2024-03-15t08:30:00z') = drivine_epoch('2024-03-15T08:30:00Z') AS cased`
            );
            expect(row).toEqual({ feb30: null, h24: null, late: null, wide: null, early: null, cased: 1 });
        });

        it("should read a moment wherever Java's parser takes the text, and none wherever it refuses it", async () => {
            const hour = BigInt('1704103200000000000'); // 2024-01-01T10:00:00Z
            const hours = (n: number) => BigInt(n) * BigInt(3_600_000_000_000);
            const cases: [string, bigint | null][] = [
                ['2024-01-01T10:00:00.', hour],
                ['2024-01-01T10:00:00.Z', hour],
                ['2024-01-01T10:00+01', hour - hours(1)],
                ['2024-01-01T10:00:00+01', hour - hours(1)],
                ['2024-01-01T10:00:00-18:00', hour + hours(18)],
                ['2024-01-01T10:00:00-00:00', hour],
                ['2024-01-01T10:00:00+00', hour],
                ['2024-01-01T10:00:00.123456789Z', hour + BigInt(123_456_789)],
                ['2024-01-01T10:00:00.1234567891Z', null],
                ['2024-12-31T23:59:60Z', null],
                ['0000-01-01T00:00:00Z', null],
                ['-0044-03-15T00:00:00Z', null],
                ['1677-09-21T00:12:44Z', BigInt('-9223372036000000000')],
                ['1677-09-21T00:12:43.999999999Z', null],
                ['2262-04-11T23:47:16.854775807Z', BigInt('9223372036854775807')],
                ['2262-04-11T23:47:16.854775808Z', null],
                ['2024-01-01T10:00:00,5Z', null],
                ['2024-01-01T10:00:00+18:30', null],
                ['2024-01-01T10:00:00+25:00', null],
                ['2024-01-01T10:00:00+01:60', null],
                ['2024-01-01T10:00:00+01:00:60', null],
                ['2024-01-01T10:00:00.٥Z', null],
                ['2024-01-01T10:00:00+٠١:00', null],
                ['2024-01-01T10:00:00.0000000001Z', null],
                ['2024-01-01T10:00.', null],
                ['2024-01-01 10:00:00Z', null],
                ['2024-01-01', null]
            ];
            const [row] = await rows(
                pm,
                `SELECT ${cases.map(([text], i) => `CAST(drivine_epoch('${text}') AS TEXT) AS c${i}`).join(', ')}`
            );
            for (const [i, [text, expected]] of cases.entries()) {
                expect([text, row[`c${i}`]]).toEqual([text, expected === null ? null : expected.toString()]);
            }
        });

        it('should lower text as Unicode does, match regular expressions, and count them', async () => {
            const [row] = await rows(
                pm,
                `SELECT drivine_lower('ÀÉÎ') AS lowered, drivine_lower('İSTANBUL ẞ ΟΔΟΣ ΟΔΟΣ.') AS special, ` +
                    `'graph db' REGEXP '^gr' AS matched, ` +
                    `drivine_regexp_count('a graph, a Graph', '(^|[^[:alnum:]_])graph($|[^[:alnum:]_])') AS counted`
            );
            // As Java's lowercase() gives them: a dot kept on the i, ß for ẞ, and a final sigma at a word's end.
            expect(row).toEqual({ lowered: 'àéî', special: 'i\u0307stanbul ß οδος οδος.', matched: 1, counted: 1 });
        });

        it("should read a POSIX class as drivine4j's Java does: a vowel sign is a letter", async () => {
            const [row] = await rows(
                pm,
                `SELECT drivine_regexp_count('हिन्दी', '(^|[^[:alnum:]_])ह($|[^[:alnum:]_])') AS sign, ` +
                    `drivine_regexp_count('ह िन', '(^|[^[:alnum:]_])ह($|[^[:alnum:]_])') AS word`
            );
            expect(row).toEqual({ sign: 0, word: 1 });
        });

        it('should score an embedding against a vector as the graph engines do', async () => {
            const [row] = await rows(
                pm,
                `SELECT drivine_similarity('[1,0]', '[1,0]', 'COSINE') AS same, drivine_similarity('[1,0]', '[0,1]', 'EUCLIDEAN') AS apart, ` +
                    `drivine_similarity('[1,0]', '[1,0,0]', 'COSINE') AS sized, ` +
                    `drivine_similarity('[0,0]', '[1,0]', 'COSINE') AS zero, drivine_similarity('[0,0]', '[0,0]', 'EUCLIDEAN') AS still`
            );
            expect(row).toEqual({ same: 1, apart: 1 / 3, sized: null, zero: null, still: 1 });
        });
    });

    describe('its transactions', () => {
        it('should take the write lock as one begins, so another writer waits for it without holding up the process', async () => {
            const holder = await connection('main');
            await holder.startTransaction();
            await holder.query(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"held"}')`
                )
            );
            let written = false;
            const waiting = pm
                .execute(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"after"}')`
                    )
                )
                .then(() => (written = true));
            // The process goes on while the writer waits: a timer fires.
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(written).toBe(false);
            // A read outside a transaction doesn't wait for the writer, and sees what was committed.
            expect(await rows(pm, `SELECT COUNT(*) AS n FROM drivine_node WHERE props ->> 'id' = 'held'`)).toEqual([
                { n: 0 }
            ]);
            await holder.commitTransaction();
            await holder.release();
            await waiting;
            expect(written).toBe(true);
        });

        it('should roll back what a transaction wrote, and roll back one still open when its connection is given back', async () => {
            const rolled = await connection('main');
            await rolled.startTransaction();
            await rolled.query(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"r1"}')`
                )
            );
            await rolled.rollbackTransaction();
            await rolled.release();
            const open = await connection('main');
            await open.startTransaction();
            await open.query(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"r2"}')`
                )
            );
            await open.release(new Error('the work failed'));
            // One SQLite rolled back itself, as on a full disk, is rolled back without a word, and given back. The
            // trigger that ends it, made in it, goes with it.
            const ended = await connection('main');
            await ended.startTransaction();
            await ended.query(
                new QuerySpecification(
                    `CREATE TEMP TRIGGER drivine_ended BEFORE INSERT ON drivine_node ` +
                        `BEGIN SELECT RAISE(ROLLBACK, 'aborted'); END`
                )
            );
            await expect(
                ended.query(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"r2"}')`
                    )
                )
            ).rejects.toThrow(/aborted/);
            await expect(ended.rollbackTransaction()).resolves.toBeUndefined();
            await ended.release(new Error('the disk is full'));
            expect(
                await rows(pm, `SELECT COUNT(*) AS n FROM drivine_node WHERE props ->> 'id' IN ('r1', 'r2')`)
            ).toEqual([{ n: 0 }]);
            // The lock went with it.
            await pm.execute(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"r3"}')`
                )
            );
        });

        it('should warn of a transaction that held the write lock long, however it ends', async () => {
            const warn = jest.spyOn(DrivineLogger.prototype, 'warn');
            const now = jest.spyOn(Date, 'now');
            try {
                for (const end of ['commit', 'rollback', 'release'] as const) {
                    warn.mockClear();
                    now.mockReturnValue(1_000);
                    const held = await connection('main');
                    await held.startTransaction();
                    now.mockReturnValue(1_000 + LONG_LOCK_MILLIS + 1);
                    if (end === 'commit') {
                        await held.commitTransaction();
                    } else if (end === 'rollback') {
                        await held.rollbackTransaction();
                    }
                    await held.release();
                    const warned = warn.mock.calls
                        .map(([message]) => String(message))
                        .filter((it) => it.includes('write lock'));
                    expect(warned).toEqual([
                        expect.stringContaining(
                            end === 'release' ? 'released' : end === 'commit' ? 'committed' : 'rolled back'
                        )
                    ]);
                }
                warn.mockClear();
                now.mockReturnValue(1_000);
                const short = await connection('main');
                await short.startTransaction();
                await short.commitTransaction();
                await short.release();
                expect(warn.mock.calls.filter(([message]) => String(message).includes('write lock'))).toEqual([]);
            } finally {
                now.mockRestore();
                warn.mockRestore();
            }
        });

        it('should commit a transaction run through a persistence manager, and roll back one marked so or that throws', async () => {
            const tpm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('main', 'TRANSACTIONAL');
            const write = async (id: string): Promise<void> =>
                tpm.execute(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', json_object('id', '${id}'))`
                    )
                );
            await inDrivineContext()
                .withTransaction()
                .run(async () => write('kept'));
            await inDrivineContext()
                .withTransaction({ rollback: true })
                .run(async () => write('marked'));
            await expect(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await write('thrown');
                        throw new Error('Changed our minds');
                    })
            ).rejects.toThrow('Changed our minds');
            const ids = await rows(
                pm,
                `SELECT props ->> 'id' AS id FROM drivine_node WHERE instr(labels, '"SqliteStore"') > 0 ORDER BY 1`
            );
            expect(ids).toEqual([{ id: 'kept' }]);
        });

        it("should keep compiled Cypher's writes in a transaction, undo one that fails alone, and roll back with it", async () => {
            const tpm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('main', 'TRANSACTIONAL');
            const cypher = async (text: string, id: string): Promise<void> =>
                tpm.execute(new QuerySpecification({ text, language: 'CYPHER' }).bind({ id }));
            const create = 'CREATE (:SqliteStore {id: $id})';
            // Deleting a node that still has a relationship fails after the create: drivine_cypher's savepoint undoes both.
            const failing = 'CREATE (a:SqliteStore {id: $id})-[:NEXT]->(:SqliteStore) WITH a DELETE a';
            await inDrivineContext()
                .withTransaction()
                .run(async () => {
                    await cypher(create, 'k1');
                    await expect(cypher(failing, 'undone')).rejects.toThrow(/still has relationships/);
                    await cypher(create, 'k2');
                });
            await inDrivineContext()
                .withTransaction({ rollback: true })
                .run(async () => cypher(create, 'marked'));
            await expect(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await cypher(create, 'thrown');
                        throw new Error('Changed our minds');
                    })
            ).rejects.toThrow('Changed our minds');
            const ids = await rows(
                pm,
                `SELECT props ->> 'id' AS id FROM drivine_node WHERE instr(labels, '"SqliteStore"') > 0 ORDER BY 1`
            );
            expect(ids).toEqual([{ id: 'k1' }, { id: 'k2' }]);
            expect(await rows(pm, `SELECT COUNT(*) AS n FROM drivine_edge WHERE type = 'NEXT'`)).toEqual([{ n: 0 }]);
        });

        it('should give the failure of a commit SQLite refuses, write nothing, and give the lock back', async () => {
            const tpm = new PersistenceManagerFactory(
                DatabaseRegistry.getInstance(),
                TransactionContextHolder.getInstance()
            ).get('main', 'TRANSACTIONAL');
            await expect(
                inDrivineContext()
                    .withTransaction()
                    .run(async () => {
                        await tpm.execute(new QuerySpecification('PRAGMA defer_foreign_keys = ON'));
                        await tpm.execute(
                            new QuerySpecification(
                                `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"c1"}')`
                            )
                        );
                        await tpm.execute(
                            new QuerySpecification(
                                `INSERT INTO drivine_edge (src, dst, type, props) VALUES (-1, -2, 'NOWHERE', '{}')`
                            )
                        );
                    })
            ).rejects.toThrow(/FOREIGN KEY constraint failed/);
            expect(await rows(pm, `SELECT COUNT(*) AS n FROM drivine_node WHERE props ->> 'id' = 'c1'`)).toEqual([
                { n: 0 }
            ]);
            await pm.execute(
                new QuerySpecification(
                    `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore"]', '{"id":"c2"}')`
                )
            );
        });

        it('should turn away a writer that waits past the busy timeout, which the backend reads as contended', async () => {
            const impatient = store('impatient', undefined, 50);
            await impatient.query(new QuerySpecification('SELECT 1 AS one'));
            const holder = await connection('impatient');
            await holder.startTransaction();
            const failure = await impatient
                .execute(new QuerySpecification(`INSERT INTO drivine_node (labels, props) VALUES ('[]', '{}')`))
                .catch((e) => e);
            await holder.rollbackTransaction();
            await holder.release();
            expect(new SqliteBackend().contended(failure)).toBe(true);
        });

        it('should save many at once, each writer waiting its turn', async () => {
            await Promise.all(Array.from({ length: 20 }, async (_, i) => gom.save(ticket(`w${i}`, { priority: i }))));
            expect(await gom.count(Ticket)).toBe(20);
        });

        it('should delete beside writers on other connections, each delete waiting its turn', async () => {
            await gom.saveAll(Array.from({ length: 10 }, (_, i) => ticket(`d${i}`)));
            // A writer holds the lock: each delete is turned away inside the function that deletes, and tries again.
            const holder = await connection('main');
            await holder.startTransaction();
            const deleting = Promise.all(Array.from({ length: 10 }, async (_, i) => gom.delete(Ticket, `d${i}`)));
            const saving = Promise.all(Array.from({ length: 10 }, async (_, i) => gom.save(ticket(`s${i}`))));
            await new Promise((resolve) => setTimeout(resolve, 50));
            await holder.commitTransaction();
            await holder.release();
            const [deleted] = await Promise.all([deleting, saving]);
            expect(deleted).toEqual(Array(10).fill(1));
            expect((await gom.loadAll(Ticket)).map((it) => it.id).sort()).toEqual(
                Array.from({ length: 10 }, (_, i) => `s${i}`).sort()
            );
        });
    });

    describe('its schema', () => {
        const spec = rangeIndex('SqliteStore', 'title');

        afterEach(async () => {
            await gom.indexes.drop(spec);
            await gom.constraints.drop(uniquenessConstraint('Ticket', 'id'));
            await gom.indexes.drop(vectorIndex('Doc', 'embedding', 3));
            await gom.indexes.drop(fullTextIndex('Doc', 'body'));
        });

        it('should make a range index the planner reads a filter on the property and the label through', async () => {
            await gom.indexes.ensure(spec);
            const name = new SqliteGraph().objectName('ix2', ['SqliteStore', 'title']);
            const statement = backendFor(DatabaseType.SQLITE).loadAllFragments(
                new ModelRegistry().fragment(Ticket),
                backendFor(DatabaseType.SQLITE).written("n.title = 'Crash'")
            );
            const plan = await rows(pm, `EXPLAIN QUERY PLAN ${statement.text.replace('/* drivine:json */\n', '')}`);
            expect(plan.map((it) => it.detail).join('\n')).toContain(name);
            expect((await gom.indexes.list()).map((it) => it.properties)).toContainEqual(['title']);
            // Dropped by hand, it is not listed, so it is made again when asked for.
            await pm.execute(new QuerySpecification(`DROP INDEX ${name}`));
            expect((await gom.indexes.list()).map((it) => it.properties)).not.toContainEqual(['title']);
        });

        it('should keep a key unique, refusing a second node that holds it', async () => {
            await gom.constraints.ensure(uniquenessConstraint('Ticket', 'id'));
            await gom.save(ticket('u1'));
            await expect(
                pm.execute(
                    new QuerySpecification(
                        `INSERT INTO drivine_node (labels, props) VALUES ('["SqliteStore","Ticket"]', '{"id":"u1"}')`
                    )
                )
            ).rejects.toThrow(/UNIQUE constraint failed/);
        });

        it("should record a vector index, which a search reads every node for, and make a full-text index's FTS5 table", async () => {
            await gom.indexes.ensure(vectorIndex('Doc', 'embedding', 3));
            await gom.indexes.ensure(fullTextIndex('Doc', 'body'));
            const listed = [...(await gom.indexes.list('VECTOR')), ...(await gom.indexes.list('FULLTEXT'))];
            expect(listed.filter((it) => it.label === 'Doc').map((it) => it.properties)).toEqual(
                expect.arrayContaining([['embedding'], ['body']])
            );
            const doc = (id: string, body: string, embedding: number[]): Doc =>
                Object.assign(new Doc(), { id, body, embedding });
            await gom.saveAll([doc('d1', 'graph databases', [1, 0, 0]), doc('d2', 'relational', [0, 1, 0])]);
            expect((await gom.loadNearest(Doc, [1, 0.1, 0], { topK: 1 })).map((it) => it.value.id)).toEqual(['d1']);
            expect((await gom.loadMatching(Doc, 'graph', { topK: 5 })).map((it) => it.value.id)).toEqual(['d1']);
        });
    });

    describe('its compiled Cypher', () => {
        /**
         * The tables the plan of `cypher`, compiled for this store, reads, in the order it reads them: `node` or `edge`
         * for each, where it scans the whole table, and where it searches it by a key.
         */
        async function reads(cypher: string): Promise<string[]> {
            const sql = new SharedCypherCompiler('sqlite', { name: new SqliteGraph().name }).compile(cypher).sql;
            const tables = new Map(
                [...sql.matchAll(/(\w+)_(node|edge) (\w+)/g)].map(([, , table, alias]) => [alias, table])
            );
            const plan = await rows(pm, `EXPLAIN QUERY PLAN ${sql}`);
            return plan
                .map((it) => /^(SCAN|SEARCH) (\w+)/.exec(it.detail))
                .filter((it): it is RegExpExecArray => it !== null && tables.has(it[2]))
                .map(([, how, alias]) => `${how} ${tables.get(alias)}`);
        }

        beforeAll(async () => {
            await gom.save(ticket('plan'));
        });

        // SQLite keeps the order of a CROSS JOIN as it is written: each pair of nodes was read before an edge (#589).
        it.each([
            ['a directed step', 'MATCH (n)-[r]->(m) RETURN n, r, m'],
            ['a walk of one or two steps', 'MATCH (n)-[*1..2]->(m) RETURN n, m']
        ])('should read %s by its edges, not every pair of nodes first', async (_, cypher) => {
            const read = await reads(cypher);
            const edge = read.findIndex((it) => it.endsWith('edge'));
            expect(edge).toBeGreaterThan(-1);
            expect(read.slice(0, edge).filter((it) => it === 'SCAN node').length).toBeLessThan(2);
        });

        // A source SQLite may now reorder still gives Cypher's rows: after a LEFT JOIN, over its node, and in a lateral.
        it.each([
            [
                'an OPTIONAL MATCH followed by a MATCH',
                'MATCH (a:SqliteStore) OPTIONAL MATCH (a)-[:NEXT]->(b) MATCH (c:SqliteStore) RETURN a.id, b.id, c.id',
                ['a b a', 'a b b', 'a b c', 'b - a', 'b - b', 'b - c', 'c - a', 'c - b', 'c - c']
            ],
            [
                'an UNWIND of a list on a node an OPTIONAL MATCH may not find',
                'MATCH (a:SqliteStore) OPTIONAL MATCH (a)-[:NEXT]->(b) UNWIND b.tags AS t RETURN a.id, t',
                ['a x', 'a y']
            ],
            [
                'a CALL that imports its row',
                'MATCH (a:SqliteStore) CALL { WITH a MATCH (a)-[:NEXT]->(b) RETURN b } RETURN a.id, b.id',
                ['a b']
            ]
        ])('should give the rows of %s', async (_, cypher, expected) => {
            expect(
                new SharedCypherCompiler('sqlite', { name: new SqliteGraph().name }).compile(cypher).sql
            ).not.toContain('CROSS JOIN');
            await pm.execute(
                new QuerySpecification({
                    text: "CREATE (:SqliteStore {id: 'a'})-[:NEXT]->(:SqliteStore {id: 'b', tags: ['x', 'y']}), (:SqliteStore {id: 'c'})",
                    language: 'CYPHER'
                })
            );
            const found = await pm.query<Record<string, unknown>>(
                new QuerySpecification({ text: cypher, language: 'CYPHER' })
            );
            expect(
                found
                    .map((it) =>
                        Object.values(it)
                            .map((value) => value ?? '-')
                            .join(' ')
                    )
                    .sort()
            ).toEqual(expected);
        });

        /**
         * NaN and the infinities a statement works out, as drivine4j's tests of liberation-data/drivine4j#295 have them,
         * given none, as they were written before a NaN or infinite parameter was bound as itself (#344). SQLite writes an
         * infinity as `9e999`, and
         * NaN, which its JSON holds no number for, as `{"$numberDouble": "NaN"}`, which the rows give back as NaN.
         */
        describe('NaN and the infinities', () => {
            const cypher = async (text: string): Promise<any[]> =>
                pm.query(new QuerySpecification({ text, language: 'CYPHER' }));

            it('should read an infinity or NaN a sum works out, where the text it wrote was no JSON', async () => {
                expect(await cypher('RETURN [1e308 + 1e308, -1e308 + -1e308, 1e308 * 10 + -1e308 * 10]')).toEqual([
                    [Infinity, -Infinity, NaN]
                ]);
                expect(await cypher('RETURN 1e308 * 10 + -1e308 * 10')).toEqual([NaN]);
                expect(await cypher("WITH 1e308 * 10 AS i WITH i + -i AS p RETURN [p + 1, 'a' + p, p]")).toEqual([
                    [NaN, 'aNaN', NaN]
                ]);
            });

            it('should give NaN worked out from stored infinities, and round an infinity to itself', async () => {
                await cypher('CREATE (:SqliteStore:Inf {b: 1e308 * 10, c: [-1e308 * 10], k: 2})');
                expect(await cypher('MATCH (n:Inf) RETURN [n.b + n.c[0], round(n.b)]')).toEqual([[NaN, Infinity]]);
                expect(
                    await cypher("WITH 1e308 * 10 AS i RETURN [round(i), round(-i), round(i, 2, 'HALF_DOWN')]")
                ).toEqual([[Infinity, -Infinity, Infinity]]);
            });

            it('should match, compare and sort a stored infinity as Neo4j does', async () => {
                await cypher('CREATE (:SqliteStore:Inf {b: 1e308 * 10, c: -1e308 * 10, k: 2})');
                expect(
                    await cypher('WITH 1e308 * 10 AS i MATCH (n:Inf {b: i}) WHERE n.c = -i AND i IN [n.b] RETURN n.k')
                ).toEqual([2]);
                expect(await cypher('MATCH (n:Inf) UNWIND [n.b, n.c, 1.0] AS x RETURN x ORDER BY x')).toEqual([
                    -Infinity,
                    1,
                    Infinity
                ]);
            });

            it('should sort a list that holds NaN after one that holds any number', async () => {
                expect(
                    await cypher('WITH 1e308 * 10 AS i UNWIND [[1, i + -i], [1, i], [1, 2.0]] AS x RETURN x ORDER BY x')
                ).toEqual([
                    [1, 2],
                    [1, Infinity],
                    [1, NaN]
                ]);
            });

            it('should find NaN equal to nothing and in no list, and null where a list holds a null', async () => {
                const nan = 'WITH 1e308 * 10 AS i WITH i + -i AS p';
                expect(
                    await cypher(`${nan} RETURN [p IN [p], p IN [p, null], 1 IN [p, null], 1 IN [p], p IN [1.0, null]]`)
                ).toEqual([[false, null, null, false, null]]);
                // NaN compared with a number is false, as in Neo4j, not null.
                expect(
                    await cypher(`${nan} RETURN [[p] = [p], [[p]] = [[p]], [p] IN [[p]], p = p, p <> p, p < 1, p > 1]`)
                ).toEqual([[false, false, false, false, true, false, false]]);
            });

            it("should tell a map of a user's own keyed as SQLite writes NaN from NaN, as layout 2 holds its key escaped", async () => {
                // SQLite's JSON holds NaN as {"$numberDouble": "NaN"}; a map a statement makes holds its key escaped, as
                // $$numberDouble, so it is read back as the map it is, beside NaN worked out, as on the other stores.
                expect(
                    await cypher(
                        "RETURN [{`$numberDouble`: 'NaN'}, {`$numberDouble`: 'NaN', b: 1}, {`$numberDouble`: '2.0'}, 0.0 / 0.0]"
                    )
                ).toEqual([[{ $numberDouble: 'NaN' }, { $numberDouble: 'NaN', b: 1 }, { $numberDouble: '2.0' }, NaN]]);
                expect(await cypher("WITH {`$numberDouble`: 'NaN'} AS m RETURN [m = m, [m] = [m], m <> m]")).toEqual([
                    [true, true, false]
                ]);
            });

            it('should read NaN as such in the rows of a statement of JSON rows where its text holds the map', async () => {
                const sql = `${JSON_ROWS}\nSELECT '{"$numberDouble":"NaN"}' AS a, '[1,{"x":{"$numberDouble":"NaN"}}]' AS b, '9e999' AS c, 'null' AS d, json_quote('{"$numberDouble":"NaN"}') AS e`;
                // A text that holds the map's characters holds its quotes escaped, and is the text it is.
                expect(await rows(pm, sql)).toEqual([
                    { a: NaN, b: [1, { x: NaN }], c: Infinity, d: null, e: '{"$numberDouble":"NaN"}' }
                ]);
                // A text of plain SQL, not of JSON rows, is the text it is.
                expect(await rows(pm, `SELECT '{"$numberDouble":"NaN"}' AS a`)).toEqual([
                    { a: '{"$numberDouble":"NaN"}' }
                ]);
            });
        });
    });
});
