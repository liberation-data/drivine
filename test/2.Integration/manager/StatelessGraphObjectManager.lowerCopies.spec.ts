import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import {
    backendFor,
    CaseInsensitive,
    DatabaseType,
    LowerCopies,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    QuerySpecification,
    rangeIndex,
    schemaGrammarFor,
    StatelessGraphObjectManager
} from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger/DrivineLogger';
import { LOWERING } from '@/schema/LowerCopyCatalog';
import { closeGraphEngines } from '../support/GraphEngines';
import { SqlSeed, sqlPersistenceManager, SqlStore, sqlStores } from '../support/SqlStores';

// Each test makes and fills in indexes, which wait on the schema locks other suites hold as they run in parallel.
jest.setTimeout(120_000);

/** store.yaml's `lowerCopies` (test/cypher): each value, what it lowers to, and the texts a lookup finds it by and misses it by. */
interface LoweredValue {
    value: string;
    lowered: string;
    finds: string[];
    misses: string[];
}

const section: { stores: string[]; label: string; property: string; values: LoweredValue[] } = parse(
    fs.readFileSync(path.join(__dirname, '../../cypher/store.yaml'), 'utf8')
).lowerCopies;

/** Labels of this run's own: the record of copies filled in outlives a run, and a later run starts without copies. */
const run = Math.random().toString(36).slice(2, 8);
const PLACE = `${section.label}${run}`;
const HEALED = `CiHealed${run}`;

/** The spec's `lowerCopies` node: a place whose name is kept ignoring case (liberation-data/drivine-cypher-spec#953). */
@NodeFragment({ labels: [PLACE] })
class CiPlace {
    @NodeId() id: string;
    @CaseInsensitive() name?: string;
}

/** Its copies written by an earlier lowering, and recorded without the lowering, then healed by an `ensure` (#960). */
@NodeFragment({ labels: [HEALED] })
class CiHealed {
    @NodeId() id: string;
    @CaseInsensitive() name?: string;
}

/** A text's code points, as a failure names them. */
const codePoints = (text: string): string =>
    [...text].map((it) => `U+${it.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ');

/** The one value of a row of one column, as a store gives it: the value, or a map of one key. */
function valueOf(row: any): any {
    const keys = row !== null && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : [];
    return keys.length === 1 ? row[keys[0]] : row;
}

/**
 * The lowercased copies on each SQL store, lowered by the module's lowering as compiled `toLower()` lowers a lookup's
 * value, and the record of them stamped with that lowering: drivine4j's CaseInsensitiveCrossEngineTest of drivine4j#1027
 * (liberation-data/drivine-cypher-spec#953, #960).
 */
describe.each(sqlStores())('The lowercased copies on $type', (store: SqlStore) => {
    let pm: PersistenceManager;
    let gom: StatelessGraphObjectManager;
    const graph = (): any => (gom.backend as any).graph;
    const copies = (): any => schemaGrammarFor(store.type, graph()).lowerCopies!;

    beforeAll(async () => {
        pm = sqlPersistenceManager(store);
        gom = new StatelessGraphObjectManager(pm, backendFor(store.type), new ModelRegistry());
        await new SqlSeed(pm, store, PLACE).prepare();
    });

    afterAll(async () => {
        await gom.indexes.drop(rangeIndex(PLACE, 'name', { ignoreCase: true }));
        await gom.indexes.drop(rangeIndex(HEALED, 'name', { ignoreCase: true }));
        await new SqlSeed(pm, store, PLACE).clear();
        await new SqlSeed(pm, store, HEALED).clear();
        await pm.execute(
            new QuerySpecification(`DELETE FROM drivine_schema WHERE kind = 'LOWER_COPY' AND label LIKE '%${run}'`)
        );
        await closeGraphEngines();
    });

    /** A node of `label` written by a statement of the test's own: no copy, unless `props` holds one. */
    const bypassing = async (label: string, props: Record<string, any>): Promise<void> =>
        new SqlSeed(pm, store, label).node([], props);

    /** The copy of the name the node of `label` with the id holds, as the store holds it. */
    const copyOf = async (label: string, id: string): Promise<string | undefined> => {
        const read =
            store.type === DatabaseType.ORACLE
                ? `SELECT JSON_VALUE(n.props, '$."${LowerCopies.of(
                      'name'
                  )}"' RETURNING CLOB) AS "copy" FROM drivine_node n ` +
                  `WHERE JSON_EXISTS(n.labels, '$?(@ == "${label}")') AND JSON_VALUE(n.props, '$.id') = $id`
                : store.type === DatabaseType.SQLITE
                ? `SELECT n.props ->> '$."${LowerCopies.of('name')}"' AS "copy" FROM drivine_node n ` +
                  `WHERE instr(n.labels, '"${label}"') > 0 AND n.props ->> 'id' = $id`
                : `SELECT n.props ->> '${LowerCopies.of('name')}' AS "copy" FROM drivine_node n ` +
                  `WHERE n.labels @> '["${label}"]' AND n.props ->> 'id' = CAST($id AS text)`;
        const rows = await pm.query<any>(new QuerySpecification(read).bind({ id }));
        return valueOf(rows[0]) ?? undefined;
    };

    /** The ids of the nodes of `type` a lookup that ignores case finds by `name`. */
    const named = async (type: typeof CiPlace | typeof CiHealed, name: string): Promise<string[]> =>
        (await gom.loadAll(type, (q: any) => ({ where: q.name.eqIgnoreCase(name) }))).map((it) => it.id);

    /** Whether a lookup of `label`'s name reads the copy: whether every node is known to have it. */
    const readsCopy = async (type: typeof CiPlace | typeof CiHealed): Promise<boolean> =>
        ((await (gom as any).filledCopies(new ModelRegistry().fragment(type))) as Set<string>).has('name');

    /** The store's `<graph>_lower` of the text (Postgres, Oracle); undefined on SQLite, whose lowering is drivine_lower. */
    const storeLower = async (text: string): Promise<string | undefined> => {
        if (store.type === DatabaseType.SQLITE) {
            return undefined;
        }
        const read =
            store.type === DatabaseType.ORACLE
                ? `SELECT TO_CHAR(${graph().name}_lower(TO_CLOB($p))) AS "lowered" FROM dual`
                : `SELECT ${graph().name}_lower(CAST($p AS text)) AS "lowered"`;
        return valueOf((await pm.query<any>(new QuerySpecification(read).bind({ p: text })))[0]);
    };

    /** Compiled `toLower($p)` of the text, as a lookup lowers what it is given. */
    const compiledLower = async (text: string): Promise<string> =>
        valueOf(
            (
                await pm.query<any>(
                    new QuerySpecification({ text: 'RETURN toLower($p) AS lowered', language: 'CYPHER' }).bind({
                        p: text
                    })
                )
            )[0]
        );

    /** The nodes the fill of the copies of `label`'s name writes in one statement, as the schema plan runs it. */
    const filled = async (label: string): Promise<number> =>
        Number(valueOf((await pm.query<any>(new QuerySpecification(copies().fill(label, 'name', 10_000))))[0]));

    /** What the catalog says it filled in while `block` runs: the number of nodes each fill wrote, by label. */
    const fillsDuring = async (block: () => Promise<unknown>): Promise<[string, number][]> => {
        const said: string[] = [];
        const log = jest.spyOn(DrivineLogger.prototype, 'log').mockImplementation((it: any) => said.push(String(it)));
        const verbose = jest
            .spyOn(DrivineLogger.prototype, 'verbose')
            .mockImplementation((it: any) => said.push(String(it)));
        try {
            await block();
        } finally {
            log.mockRestore();
            verbose.mockRestore();
        }
        return said.flatMap((it) => {
            const fill = /^Filled in the lowercased copy of (\S+)\.name on (\d+) node\(s\)/.exec(it);
            return fill ? [[fill[1], Number(fill[2])] as [string, number]] : [];
        });
    };

    /** The record the store holds of the copies, as the schema planner reads it: `[label, property, lowering]` each. */
    const recorded = async (): Promise<[string, string, string | null][]> =>
        (gom as any).lowerCopies().storedCopies() as Promise<[string, string, string | null][]>;

    /**
     * store.yaml's `lowerCopies`, on each SQL store it names: for each value, a save writes `lowered` as the copy; a node
     * written with none is filled in to `lowered` by an `ensure`, and a second fill writes none; the store's
     * `<graph>_lower` and compiled `toLower($p)` give `lowered`; and `eqIgnoreCase` finds the node by each of `finds` and
     * misses it by each of `misses`, before the copies are filled in (the DSL lowers the property) and after (the copy).
     */
    it("lowers each value of store.yaml's lowerCopies alike by a save, the fill, the store's lower and compiled toLower, and finds and misses it as it says", async () => {
        expect(section.stores).toContain(store.type.toLowerCase());
        expect(section.property).toEqual('name');
        expect(section.values.length).toBeGreaterThanOrEqual(5);
        const index = rangeIndex(PLACE, 'name', { ignoreCase: true });
        await gom.indexes.drop(index);
        for (const [i, v] of section.values.entries()) {
            await gom.save(Object.assign(new CiPlace(), { id: `s${i}`, name: v.value }));
            await bypassing(PLACE, { id: `f${i}`, name: v.value });
            expect(await copyOf(PLACE, `f${i}`)).toBeUndefined();
        }
        const lookups = async (stage: string): Promise<void> => {
            for (const [i, v] of section.values.entries()) {
                for (const f of v.finds) {
                    expect([stage, v.value, f, codePoints(f), (await named(CiPlace, f)).sort()]).toEqual(
                        expect.arrayContaining([expect.arrayContaining([`s${i}`, `f${i}`])])
                    );
                }
                for (const m of v.misses) {
                    const found = await named(CiPlace, m);
                    expect([
                        stage,
                        v.value,
                        m,
                        codePoints(m),
                        found.filter((it) => it === `s${i}` || it === `f${i}`)
                    ]).toEqual([stage, v.value, m, codePoints(m), []]);
                }
            }
        };
        expect(await readsCopy(CiPlace)).toBe(false);
        await lookups('before the fill');

        const fills = await fillsDuring(async () =>
            expect((await gom.indexes.ensure(index)).status).toEqual('CREATED')
        );
        // The ensure fills in the nodes written with no copy, and only those.
        expect(fills).toEqual([[PLACE, section.values.length]]);
        expect(await filled(PLACE)).toEqual(0);
        expect(
            await fillsDuring(async () => expect((await gom.indexes.ensure(index)).status).toEqual('ALREADY_MATCHING'))
        ).toEqual([]);
        expect(await readsCopy(CiPlace)).toBe(true);
        await lookups('after the fill');

        for (const [i, v] of section.values.entries()) {
            const where = `${store.type}: ${v.value} (${codePoints(v.value)})`;
            expect([where, 'save', await copyOf(PLACE, `s${i}`)]).toEqual([where, 'save', v.lowered]);
            expect([where, 'fill', await copyOf(PLACE, `f${i}`)]).toEqual([where, 'fill', v.lowered]);
            const lowered = await storeLower(v.value);
            if (lowered !== undefined) {
                expect([where, '<graph>_lower', lowered]).toEqual([where, '<graph>_lower', v.lowered]);
            }
            expect([where, 'toLower', await compiledLower(v.value)]).toEqual([where, 'toLower', v.lowered]);
        }
        // The record holds the lowering the copies were filled in by.
        expect(await recorded()).toContainEqual([PLACE, 'name', LOWERING]);
    });

    /**
     * A store whose copies an earlier lowering wrote, the store's own `lower()` before #953 or JavaScript's on SQLite
     * before #916, with its record written before the stamp, `{}`: a lookup reads the record as not filled in and lowers
     * the property itself, so it finds every node; the next `ensure` fills in exactly the nodes whose copy is stale, and
     * stamps the record; a lookup then reads the copy and finds every node; and a second `ensure` fills in none
     * (liberation-data/drivine-cypher-spec#960).
     */
    it('finds copies an earlier lowering wrote, recorded without the lowering, before the next ensure and after it, which fills in exactly the stale ones', async () => {
        const index = rangeIndex(HEALED, 'name', { ignoreCase: true });
        await gom.indexes.drop(index);
        // Made, filled in and recorded by another manager: this one has recorded nothing.
        const other = new StatelessGraphObjectManager(pm, backendFor(store.type), new ModelRegistry());
        expect((await other.indexes.ensure(index)).status).toEqual('CREATED');
        const values = [...section.values, { value: 'Ann', lowered: 'ann', finds: ['ANN', 'ann'], misses: ['anne'] }];
        for (const [i, v] of values.entries()) {
            // On SQLite the copy is written as an earlier lowering wrote it before #916: U+A7CB left as it is.
            const old =
                store.type === DatabaseType.SQLITE
                    ? { [LowerCopies.of('name')]: v.value.startsWith('Ɤ') ? v.value : v.lowered }
                    : {};
            await bypassing(HEALED, { id: `h${i}`, name: v.value, ...old });
        }
        // On Postgres and Oracle by the store's own lower(), as before #953.
        if (store.type === DatabaseType.POSTGRES) {
            await pm.execute(
                new QuerySpecification(
                    `UPDATE drivine_node n SET props = n.props || jsonb_build_object('${LowerCopies.of('name')}', ` +
                        `lower(n.props ->> 'name')) WHERE n.labels @> '["${HEALED}"]'`
                )
            );
        }
        if (store.type === DatabaseType.ORACLE) {
            await pm.execute(
                new QuerySpecification(
                    `UPDATE drivine_node n SET n.props = JSON_TRANSFORM(n.props, SET '$."${LowerCopies.of(
                        'name'
                    )}"' = ` +
                        `LOWER(JSON_VALUE(n.props, '$.name' RETURNING CLOB)) REMOVE ON NULL) ` +
                        `WHERE JSON_EXISTS(n.labels, '$?(@ == "${HEALED}")')`
                )
            );
        }
        await pm.execute(
            new QuerySpecification(
                `UPDATE drivine_schema SET details = '{}' WHERE kind = 'LOWER_COPY' AND label = '${HEALED}'`
            )
        );
        const copies = await Promise.all(values.map(async (_, i) => copyOf(HEALED, `h${i}`)));
        const stale = values.flatMap((v, i) => (copies[i] !== v.lowered ? [i] : []));
        // An earlier lowering left some copy unlike the module's, and some as the module's.
        expect(stale.length).toBeGreaterThan(0);
        expect(stale.length).toBeLessThan(values.length);
        expect((await recorded()).filter(([label]) => label === HEALED)).toEqual([]);

        const lookups = async (stage: string): Promise<void> => {
            for (const [i, v] of values.entries()) {
                for (const f of v.finds) {
                    expect([stage, v.value, f, (await named(CiHealed, f)).includes(`h${i}`)]).toEqual([
                        stage,
                        v.value,
                        f,
                        true
                    ]);
                }
                for (const m of v.misses) {
                    expect([stage, v.value, m, (await named(CiHealed, m)).includes(`h${i}`)]).toEqual([
                        stage,
                        v.value,
                        m,
                        false
                    ]);
                }
            }
        };
        // A record without the lowering is not filled in.
        expect(await readsCopy(CiHealed)).toBe(false);
        await lookups('before the ensure');

        const fills = await fillsDuring(async () =>
            expect((await gom.indexes.ensure(index)).status).toEqual('ALREADY_MATCHING')
        );
        // The ensure fills in exactly the stale copies, and stamps the record.
        expect(fills).toEqual([[HEALED, stale.length]]);
        for (const [i, v] of values.entries()) {
            expect(await copyOf(HEALED, `h${i}`)).toEqual(v.lowered);
        }
        expect(await recorded()).toContainEqual([HEALED, 'name', LOWERING]);
        expect(await readsCopy(CiHealed)).toBe(true);
        await lookups('after the ensure');

        // A second ensure fills in nothing.
        expect(
            await fillsDuring(async () => expect((await gom.indexes.ensure(index)).status).toEqual('ALREADY_MATCHING'))
        ).toEqual([]);
        expect(await filled(HEALED)).toEqual(0);
    });
});
