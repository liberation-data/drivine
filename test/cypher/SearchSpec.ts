import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';

/**
 * The Cypher spec's `search.yaml`, in `test/cypher`: the nodes a full-text search (`loadMatching`) finds on each store,
 * and how closely each store ranks a corpus's nodes as Neo4j's full-text index does. The three Drivine libraries run the
 * same file; README.md there describes it ("Full-text search"). A step's `today` and `note`, and a bar's `target`,
 * `measured` and `note`, are not read: what `today` records is held here, in {@link HELD}, or listed in
 * {@link NOT_HELD} where Drivine for TypeScript passes it. drivine4j's SearchSpec and drivine-python's search_spec,
 * ported.
 */
export interface SearchSpec {
    /** The Cypher that writes the graph each case searches. */
    graph: string;
    /** The full-text indexes made before the graph is written, on every store but `oracle` and unindexed Postgres. */
    indexes: Index[];
    cases: SearchCase[];
    /** A full-text index kept as its nodes are written, where the file's tag has it (liberation-data/drivine-cypher-spec#834). */
    writes?: Writes;
    ranking: Ranking;
}

/**
 * A step of `writes`: a `write`, Cypher; a `plain` write, SQL on SQLite (`{nodes}` the graph's node table), as a tool other
 * than Drivine writes the store, and Cypher on every other store; or a `search`, which gives `ids`, in any order.
 */
export interface WriteStep {
    write?: string;
    plain?: { sqlite: string; cypher: string };
    search?: Search;
    ids?: string[];
}

/** A full-text index kept as its nodes are written: `index` made over the nodes `graph` writes, then each step in order. */
export interface Writes {
    graph: string;
    index: Index;
    steps: WriteStep[];
}

/** The stores a search runs on: `oracle` is Oracle with no full-text index made, `oracle-text` with it made. */
export const STORES = ['neo4j', 'memgraph', 'falkordb', 'postgres', 'oracle', 'oracle-text', 'sqlite'];

/** The groups a step may name for its stores: the graph engines (Neptune has no full-text search) and the SQL stores. */
const GROUPS: Record<string, string[]> = {
    graph: ['neo4j', 'memgraph', 'falkordb'],
    sql: ['postgres', 'oracle', 'oracle-text', 'sqlite']
};

/** A full-text index the file makes: search.yaml makes full-text indexes alone. */
export interface Index {
    label: string;
    properties: string[];
}

/** A search: a label, the properties of its full-text index, a query as a user writes it, and the most hits. */
export interface Search {
    label: string;
    properties: string[];
    query: string;
    topK: number;
}

export interface SearchStep {
    search: Search;
    /** The hits, by `id`, in any order. */
    ids?: string[];
    /** The hits, by `id`, best first. */
    ranked?: string[];
    /** The message the search is refused with. */
    error?: string;
    /** The stores or groups the step is run on, or that it is not. */
    only?: string[];
    except?: string[];
}

export interface SearchCase {
    name: string;
    steps: SearchStep[];
}

/**
 * Over the queries Neo4j gives any hit for, at least `sameTop` of them have Neo4j's top hit first, and the mean of how
 * many of the top five are in Neo4j's top five, as sets, is at least `overlap`.
 */
export interface Bar {
    stores: string[];
    sameTop: number;
    overlap: number;
}

export interface Agreement {
    sameTop: number;
    overlap: number;
    asked: number;
}

/** Neo4j's own ranking of a corpus, and the bar each store's must reach, Neo4j's own included. */
export interface Ranking {
    /** The corpus, beside search.yaml: a node each, `{id, title, body}`. */
    corpus: string;
    /** The Cypher that writes the corpus, bound as `$rows`. */
    write: string;
    index: Index;
    label: string;
    properties: string[];
    /** The hits each query asks for. */
    top: number;
    bars: Bar[];
    /** Each query, and Neo4j's hits for it, best first. */
    queries: { query: string; neo4j: string[] }[];
}

/**
 * Steps held for `issue` on the stores or groups `on`: `steps` (from 1), or every step of the case. Each is run, and
 * must fail as the store fails today; one that passes fails its case, so that the hold is taken out when the issue's
 * fix lands.
 */
export interface Hold {
    issue: string;
    on: string[];
    steps: number[] | 'all';
}

/** Whether `names`, stores or groups, take in `store`. */
export function named(names: string[], store: string): boolean {
    return names.some((it) => it === store || GROUPS[it]?.includes(store));
}

/** Fails where `names` has one that is no store or group, so that a typo or a new store is not passed over. */
function known(names: string[], where: string): void {
    const unknown = names.filter((it) => !STORES.includes(it) && !(it in GROUPS));
    if (unknown.length > 0) {
        throw new Error(`${where} names ${JSON.stringify(unknown)}, no store or group`);
    }
}

/** Fails on a key the runner doesn't know, so that a spec tag's new key is read, not passed over. */
function only(entries: Record<string, any>, keys: string[], where: string): void {
    const unknown = Object.keys(entries).filter((it) => !keys.includes(it));
    if (unknown.length > 0) {
        throw new Error(`${where} has keys the runner doesn't read: ${JSON.stringify(unknown.sort())}`);
    }
}

/** Reads a full-text index of the file, refusing any other kind: the runner makes full-text indexes alone. */
export function indexOf(entries: Record<string, any>): Index {
    only(entries, ['kind', 'label', 'properties'], 'An index of search.yaml');
    if (entries.kind !== 'FULLTEXT_INDEX') {
        throw new Error(`search.yaml makes full-text indexes alone, not ${entries.kind}`);
    }
    return { label: entries.label, properties: [...entries.properties] };
}

function searchOf(entries: Record<string, any>): Search {
    only(entries, ['label', 'properties', 'query', 'topK'], 'A search of search.yaml');
    return { label: entries.label, properties: [...entries.properties], query: entries.query, topK: entries.topK };
}

/**
 * Reads a step, refusing a key, store or group the runner doesn't know, or a step that gives not just one of `ids`, `ranked`
 * and `error`: what it expects must be one thing to compare. Exported for the unit tests.
 */
export function stepOf(entries: Record<string, any>): SearchStep {
    only(entries, ['search', 'ids', 'ranked', 'error', 'only', 'except', 'today', 'note'], 'A step of search.yaml');
    const step: SearchStep = { search: searchOf(entries.search) };
    for (const key of ['ids', 'ranked', 'only', 'except'] as const) {
        if (entries[key] !== undefined) {
            step[key] = [...entries[key]];
        }
    }
    if (entries.error !== undefined) {
        step.error = entries.error;
    }
    if ([step.ids, step.ranked, step.error].filter((it) => it !== undefined).length !== 1) {
        throw new Error(`A step of search.yaml gives one of ids, ranked and error: ${JSON.stringify(step.search)}`);
    }
    known([...(step.only ?? []), ...(step.except ?? [])], `A step of search.yaml, ${JSON.stringify(step.search)},`);
    return step;
}

/**
 * Reads a step of `writes`, refusing a key the runner doesn't know, a step that is not just one of a write, a plain write
 * and a search, a plain write without both its statements, and ids given to anything but a search, or a search
 * without them. Exported for the unit tests.
 */
export function writeStepOf(entries: Record<string, any>): WriteStep {
    only(entries, ['write', 'plain', 'search', 'ids', 'note'], "A step of search.yaml's writes");
    const where = JSON.stringify(entries);
    if (['write', 'plain', 'search'].filter((it) => entries[it] !== undefined).length !== 1) {
        throw new Error(`A step of search.yaml's writes is a write, a plain write or a search: ${where}`);
    }
    if ((entries.search !== undefined) !== (entries.ids !== undefined)) {
        throw new Error(`A search of search.yaml's writes gives its ids, and only a search does: ${where}`);
    }
    if (entries.write !== undefined) {
        if (typeof entries.write !== 'string') {
            throw new Error(`A write of search.yaml's writes is a Cypher statement: ${where}`);
        }
        return { write: entries.write };
    }
    if (entries.plain !== undefined) {
        only(entries.plain, ['sqlite', 'cypher'], "A plain write of search.yaml's writes");
        if (typeof entries.plain.sqlite !== 'string' || typeof entries.plain.cypher !== 'string') {
            throw new Error(`A plain write of search.yaml's writes gives its sqlite and its cypher: ${where}`);
        }
        return { plain: { sqlite: entries.plain.sqlite, cypher: entries.plain.cypher } };
    }
    if (!Array.isArray(entries.ids)) {
        throw new Error(`A search of search.yaml's writes gives its ids as a list: ${where}`);
    }
    return { search: searchOf(entries.search), ids: [...entries.ids] };
}

/** Reads `writes`, refusing a key the runner doesn't know. Exported for the unit tests. */
export function writesOf(entries: Record<string, any>): Writes {
    only(entries, ['recorded', 'graph', 'index', 'steps'], "search.yaml's writes");
    if (typeof entries.graph !== 'string' || !Array.isArray(entries.steps)) {
        throw new Error("search.yaml's writes gives its graph and its steps");
    }
    return { graph: entries.graph, index: indexOf(entries.index), steps: entries.steps.map(writeStepOf) };
}

/**
 * What a write step runs on `store`, and whether it is SQL: a plain write is SQLite's own, over `nodes`, the graph's node
 * table, and Cypher on every other store.
 */
export function written(step: WriteStep, store: string, nodes: string): { statement: string; sql: boolean } {
    if (step.write !== undefined) {
        return { statement: step.write, sql: false };
    }
    if (step.plain === undefined) {
        throw new Error('A search writes nothing');
    }
    return store === 'sqlite'
        ? { statement: step.plain.sqlite.split('{nodes}').join(nodes), sql: true }
        : { statement: step.plain.cypher, sql: false };
}

/** Whether `step` runs on `store`, by its name or a group it is in. */
export function runsOn(step: SearchStep, store: string): boolean {
    return (step.only === undefined || named(step.only, store)) && !named(step.except ?? [], store);
}

function caseOf(entries: Record<string, any>): SearchCase {
    only(entries, ['name', 'description', 'note', 'steps'], `Case ${JSON.stringify(entries.name)} of search.yaml`);
    return { name: entries.name, steps: entries.steps.map(stepOf) };
}

/** Reads a bar, refusing a store or group the runner doesn't know, so that no store is held to a bar it never meets. */
export function barOf(entries: Record<string, any>): Bar {
    only(entries, ['stores', 'sameTop', 'overlap', 'target', 'measured', 'note'], 'A bar of search.yaml');
    known(entries.stores, 'A bar of search.yaml');
    return { stores: [...entries.stores], sameTop: entries.sameTop, overlap: Number(entries.overlap) };
}

/** Reads the ranking, refusing a key the runner doesn't know, or a store held to more than one bar. */
export function rankingOf(entries: Record<string, any>): Ranking {
    only(
        entries,
        ['corpus', 'write', 'index', 'search', 'top', 'recorded', 'bars', 'queries'],
        "search.yaml's ranking"
    );
    only(entries.search, ['label', 'properties'], "search.yaml's ranking's search");
    for (const query of entries.queries) {
        only(query, ['query', 'neo4j'], "A query of search.yaml's ranking");
    }
    const ranking: Ranking = {
        corpus: entries.corpus,
        write: entries.write,
        index: indexOf(entries.index),
        label: entries.search.label,
        properties: [...entries.search.properties],
        top: entries.top,
        bars: entries.bars.map(barOf),
        queries: entries.queries.map((it: any) => ({ query: it.query, neo4j: [...it.neo4j] }))
    };
    for (const store of STORES) {
        if (ranking.bars.filter((it) => named(it.stores, store)).length > 1) {
            throw new Error(`search.yaml holds ${store}'s ranking to more than one bar`);
        }
    }
    return ranking;
}

/** The bar `store` is held to, if one is: the file gives every store one, `neo4j` too, against its recording. */
export function barFor(ranking: Ranking, store: string): Bar | undefined {
    return ranking.bars.find((it) => named(it.stores, store));
}

/** How closely `ranked`, each query's best `top` hits on a store, agrees with Neo4j's. */
export function agreement(ranking: Ranking, ranked: Map<string, string[]>): Agreement {
    const asked = ranking.queries.filter((it) => it.neo4j.length > 0);
    const sameTop = asked.filter(
        (it) => ranked.get(it.query)!.length > 0 && ranked.get(it.query)![0] === it.neo4j[0]
    ).length;
    const overlap =
        asked
            .map(
                (it) =>
                    new Set(
                        ranked
                            .get(it.query)!
                            .slice(0, ranking.top)
                            .filter((id) => it.neo4j.includes(id))
                    ).size
            )
            .reduce((a, b) => a + b, 0) / asked.length;
    return { sameTop, overlap, asked: asked.length };
}

/** An agreement as a failure, and the suite's log, say it. */
export function agreementText(it: Agreement): string {
    return (
        `the same top hit as Neo4j for ${it.sameTop} of ${it.asked} queries, and a mean of ` +
        `${it.overlap.toFixed(3)} of the top five in common`
    );
}

/** The corpus: a section of Drivine's docs to a node, `{id, title, body}`. */
export function corpusRows(ranking: Ranking): { id: string; title: string; body: string }[] {
    return JSON.parse(fs.readFileSync(path.join(__dirname, ranking.corpus), 'utf8'));
}

/** test/cypher/search.yaml as it is written. */
export function readSearchSpec(): Record<string, any> {
    return parse(fs.readFileSync(path.join(__dirname, 'search.yaml'), 'utf8'));
}

/** test/cypher/search.yaml, every key of it known to the runner. */
export function loadSearchSpec(): SearchSpec {
    const content = readSearchSpec();
    return searchSpecOf(content);
}

/** search.yaml's content, every key of it known to the runner: `writes` where the file's tag has it. */
export function searchSpecOf(content: Record<string, any>): SearchSpec {
    only(content, ['graph', 'indexes', 'cases', 'writes', 'ranking'], 'search.yaml');
    return {
        graph: content.graph,
        indexes: content.indexes.map(indexOf),
        cases: content.cases.map(caseOf),
        ...(content.writes !== undefined ? { writes: writesOf(content.writes) } : {}),
        ranking: rankingOf(content.ranking)
    };
}

const MEMGRAPH = 'liberation-data/drivine4j#762';
const ORACLE_TEXT = 'liberation-data/drivine4j#763';
const GRAPH_ENGINES = 'liberation-data/drivine-cypher-spec#100: the graph engines are given the query as it is';

/**
 * The steps search.yaml's `today` says a store fails, by case, as drivine4j's SearchSpec.HELD holds them, but for those
 * in {@link NOT_HELD}: the steps (from 1), the stores or groups they are held on, and the issue that makes them pass.
 * The runner doesn't read `today`: a unit test checks these, with NOT_HELD, are every step it names.
 */
export const HELD: Record<string, Hold[]> = {
    'A required word': [{ issue: MEMGRAPH, on: ['memgraph'], steps: [1] }],
    NOT: [{ issue: MEMGRAPH, on: ['memgraph'], steps: [2] }],
    AND: [
        { issue: 'liberation-data/drivine4j#760', on: ['sql', 'falkordb'], steps: [1, 2, 3] },
        { issue: MEMGRAPH, on: ['memgraph'], steps: [3] }
    ],
    'A prefix': [{ issue: MEMGRAPH, on: ['memgraph'], steps: [1, 2] }],
    'A word inside a longer word': [
        { issue: MEMGRAPH, on: ['memgraph'], steps: [2] },
        { issue: ORACLE_TEXT, on: ['oracle-text'], steps: [2] }
    ],
    'Unicode letters and digits': [{ issue: ORACLE_TEXT, on: ['oracle-text'], steps: [2] }],
    'A field': [
        { issue: MEMGRAPH, on: ['memgraph'], steps: [1, 2, 3, 4] },
        { issue: 'liberation-data/drivine4j#761', on: ['sql', 'falkordb'], steps: [2, 3, 4] }
    ],
    Escapes: [{ issue: 'liberation-data/drivine4j#765', on: ['sql', 'memgraph', 'falkordb'], steps: [6] }],
    'No word to look for': [{ issue: GRAPH_ENGINES, on: ['neo4j', 'memgraph'], steps: 'all' }],
    'An empty query': [{ issue: GRAPH_ENGINES, on: ['neo4j', 'memgraph'], steps: 'all' }]
};

/**
 * The steps search.yaml's `today` says a store fails that Drivine for TypeScript passes, and why: they are checked as any
 * other step is. With {@link HELD}, they are every step `today` names. None at this tag: the spec took out the `today`
 * of "Several properties" on Memgraph, which Drivine for TypeScript passed (liberation-data/drivine4j#762).
 */
export const NOT_HELD: Record<string, Hold[]> = {};

/** Each hold names a case and steps the file has, and stores or groups it runs on. */
export function checkHolds(spec: SearchSpec, held: Record<string, Hold[]> = HELD): void {
    for (const [name, holds] of Object.entries(held)) {
        const found = spec.cases.find((it) => it.name === name);
        if (!found) {
            throw new Error(`search.yaml has no case "${name}" to hold`);
        }
        const missing = holds
            .flatMap((it) => (it.steps === 'all' ? [] : it.steps))
            .filter((it) => it < 1 || it > found.steps.length);
        if (missing.length > 0) {
            throw new Error(
                `search.yaml, ${name} has no step ${JSON.stringify(missing)} to hold: it has ${found.steps.length}`
            );
        }
        for (const hold of holds) {
            known(hold.on, `search.yaml, ${name}: a hold`);
        }
    }
}

/** The hold of the step at `index` (from 0) of `searchCase` on `store`, if it is held there. */
export function heldFor(
    searchCase: SearchCase,
    index: number,
    store: string,
    held: Record<string, Hold[]> = HELD
): Hold | undefined {
    return (held[searchCase.name] ?? []).find(
        (it) => named(it.on, store) && (it.steps === 'all' || it.steps.includes(index + 1))
    );
}

/** A search the store failed, kept apart from the runner's own crash, which a hold does not hide. */
export class StoreFailed extends Error {
    constructor(readonly failure: unknown) {
        super(failure instanceof Error ? failure.message : String(failure));
    }
}

/** A step that gives hits, or fails with a message, not as the file says. */
export class Mismatch extends Error {}

/**
 * Checks the step at `index` (from 0) of `searchCase` on `store`: `hits` gives its search's hits, by id, best first, or
 * throws StoreFailed as the store fails it.
 */
function checked(searchCase: SearchCase, index: number, store: string, hits: () => string[]): void {
    const step = searchCase.steps[index];
    const where = `${searchCase.name}, step ${index + 1}, on ${store}: ${JSON.stringify(step.search)}`;
    if (step.error !== undefined) {
        let found: string[];
        try {
            found = hits();
        } catch (e) {
            if (!(e instanceof StoreFailed)) {
                throw e;
            }
            if (e.message !== step.error) {
                throw new Mismatch(`${where}\nExpected: ${step.error}\nReceived: ${e.message}`);
            }
            return;
        }
        throw new Mismatch(`Expected a failure, but gave ${JSON.stringify(found)}: ${where}`);
    }
    const found = hits();
    const [expected, actual] =
        step.ranked !== undefined ? [step.ranked, found] : [[...step.ids!].sort(), [...found].sort()];
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        throw new Mismatch(`${where}\nExpected: ${JSON.stringify(expected)}\nReceived: ${JSON.stringify(found)}`);
    }
}

/**
 * Checks each step of `searchCase` that runs on `store`: `hits` gives the hits of the step at an index (from 0), by id,
 * best first, or throws StoreFailed as the store fails it. A held step must still fail, by a {@link Mismatch} (hits or
 * a message not as the file says) or as the store fails; anything else thrown is thrown on, so a hold doesn't hide the
 * runner's own crash. A held step that passes fails the case, naming it and its issue, so that its hold is taken out.
 */
export function checkCase(
    searchCase: SearchCase,
    store: string,
    hits: (index: number) => string[],
    held: Record<string, Hold[]> = HELD
): void {
    if (!STORES.includes(store)) {
        throw new Error(`search.yaml has no store ${store}: it has ${JSON.stringify([...STORES].sort())}`);
    }
    const passing: string[] = [];
    searchCase.steps.forEach((step, index) => {
        if (!runsOn(step, store)) {
            return;
        }
        const hold = heldFor(searchCase, index, store, held);
        if (!hold) {
            checked(searchCase, index, store, () => hits(index));
            return;
        }
        try {
            checked(searchCase, index, store, () => hits(index));
        } catch (e) {
            if (e instanceof Mismatch || e instanceof StoreFailed) {
                return;
            }
            throw e;
        }
        passing.push(`step ${index + 1} (${hold.issue})`);
    });
    if (passing.length > 0) {
        throw new Error(
            `search.yaml, ${searchCase.name}: ${passing.join(
                ', '
            )} held on ${store}, and passing: take them out of HELD.`
        );
    }
}
