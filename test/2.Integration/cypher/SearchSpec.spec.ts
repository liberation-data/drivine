import {
    backendFor,
    DatabaseType,
    fullTextIndex,
    FullTextIndex,
    ModelRegistry,
    NodeFragment,
    NodeId,
    PersistenceManager,
    QuerySpecification,
    StatelessGraphObjectManager
} from '@liberation-data/drivine';
import {
    agreement,
    agreementText,
    barFor,
    checkCase,
    checkHolds,
    corpusRows,
    Index,
    loadSearchSpec,
    runsOn,
    Search,
    SearchCase,
    StoreFailed,
    Writes,
    written
} from '../../cypher/SearchSpec';
import { closeGraphEngines, persistenceManagerFor } from '../support/GraphEngines';
import { sqlPersistenceManager, SqlStore, sqlStores } from '../support/SqlStores';

/**
 * The spec's search.yaml on each store, through `loadMatching`: each case's searches find the nodes it says, and each
 * store ranks the corpus as closely to Neo4j's recorded ranking as its bar says. The steps search.yaml's `today` says a
 * store fails are held in test/cypher/SearchSpec.ts's HELD, and must still fail. drivine-python's test_search_spec and
 * drivine4j's SearchSpecCrossEngineTest, ported: Postgres runs with the full-text indexes made and without them, as the
 * index only narrows the nodes read, and Oracle without them (`oracle`, scored by BM25) and with them (`oracle-text`,
 * Oracle Text).
 */

// Schema DDL on Neo4j waits on schema locks other suites hold, and Oracle Text builds an index slowly.
jest.setTimeout(300_000);

const SPEC = loadSearchSpec();

/** The graph the spec writes on a SQL store: tables of its own, so no other suite's nodes are among its rows. */
const GRAPH = 'search';

@NodeFragment({ labels: ['Doc'] })
class SpecDoc {
    @NodeId() id: string;
    @FullTextIndex() body?: string;
}

/** Searched over two properties, either of which a node may lack. */
@NodeFragment({ labels: ['Paper'] })
@FullTextIndex({ properties: ['title', 'body'] })
class SpecPaper {
    @NodeId() id: string;
    title?: string;
    body?: string;
}

@NodeFragment({ labels: ['Article'] })
class SpecArticle {
    @NodeId() id: string;
    title?: string;
    @FullTextIndex() body?: string;
}

/** A label with a quote and a backslash in it, which each engine is given escaped (drivine4j#767). */
@NodeFragment({ labels: ["It's \\label"] })
class SpecEscapedLabel {
    @NodeId() id: string;
    @FullTextIndex() body?: string;
}

/** A node of search.yaml's writes, which may have no body until a write gives it one. */
@NodeFragment({ labels: ['Note'] })
class SpecNote {
    @NodeId() id: string;
    @FullTextIndex() body?: string;
}

/** The model class each search of search.yaml loads, by its label and the properties of its full-text index. */
const MODELS = new Map<string, new () => { id: string }>([
    [key('Doc', ['body']), SpecDoc],
    [key('Paper', ['title', 'body']), SpecPaper],
    [key('Article', ['body']), SpecArticle],
    [key("It's \\label", ['body']), SpecEscapedLabel],
    [key('Note', ['body']), SpecNote]
]);

function key(label: string, properties: string[]): string {
    return JSON.stringify([label, properties]);
}

function model(label: string, properties: string[]): new () => { id: string } {
    const found = MODELS.get(key(label, properties));
    if (!found) {
        throw new Error(`No model class for a search of ${label} on ${JSON.stringify(properties)}`);
    }
    return found;
}

/**
 * Every label the file writes, so a graph engine's nodes of them are cleared, and no other suite's: the indexes' labels,
 * and each label the writes' graph makes (its `:Other` nodes, which a write gives the label `Note`).
 */
const LABELS = [
    ...new Set([
        ...[...SPEC.indexes, SPEC.ranking.index, ...(SPEC.writes ? [SPEC.writes.index] : [])].map((it) => it.label),
        ...[...(SPEC.writes?.graph ?? '').matchAll(/\(:(\w+)/g)].map((it) => it[1])
    ])
];

/**
 * A store as search.yaml names it, the connection it runs on (a graph engine's, or a SQL store's, on {@link GRAPH}), and
 * whether its full-text indexes are made.
 */
interface Store {
    name: string;
    id: string;
    type: DatabaseType;
    indexed: boolean;
    /** A graph engine's connection name, as support/GraphEngines names it. */
    engine?: string;
    sql?: SqlStore;
}

/**
 * The stores the environment has: Neo4j (the default connection), Memgraph, FalkorDB, Postgres with its full-text
 * indexes made and without, Oracle (with ORACLE_TESTS=true) without and with, and SQLite.
 */
function stores(): Store[] {
    const graph = (name: string, type: DatabaseType, engine: string, prefix: string): Store[] =>
        process.env[`${prefix}DATABASE_TYPE`] === type ? [{ name, id: name, type, indexed: true, engine }] : [];
    const sql = (name: SqlStore['name']): SqlStore[] => sqlStores().filter((it) => it.name === name);
    return [
        ...graph('neo4j', DatabaseType.NEO4J, 'default', ''),
        ...graph('memgraph', DatabaseType.MEMGRAPH, 'MEMGRAPH', 'MEMGRAPH_'),
        ...graph('falkordb', DatabaseType.FALKORDB, 'FALKORDB', 'FALKORDB_'),
        ...sql('POSTGRES').flatMap((it) => [
            { name: 'postgres', id: 'postgres', type: it.type, indexed: true, sql: it },
            { name: 'postgres', id: 'postgres-unindexed', type: it.type, indexed: false, sql: it }
        ]),
        ...sql('ORACLE').flatMap((it) => [
            { name: 'oracle', id: 'oracle', type: it.type, indexed: false, sql: it },
            { name: 'oracle-text', id: 'oracle-text', type: it.type, indexed: true, sql: it }
        ]),
        ...sql('SQLITE').map((it) => ({
            name: 'sqlite',
            id: 'sqlite',
            type: it.type,
            indexed: true,
            sql: it
        }))
    ];
}

/** search.yaml's searches on one store, through its object manager. */
class Runner {
    readonly gom: StatelessGraphObjectManager;

    constructor(
        readonly store: Store,
        readonly pm: PersistenceManager
    ) {
        this.gom = new StatelessGraphObjectManager(
            pm,
            backendFor(store.type, store.sql ? GRAPH : undefined),
            new ModelRegistry()
        );
    }

    /**
     * Empties the graph of the file's labels: a SQL store's graph is the suite's own, every node of it; a graph engine's
     * is shared with the suites that run beside this one, so only the nodes of the labels the file writes go.
     */
    async clear(): Promise<void> {
        if (this.store.sql) {
            await this.pm.execute(new QuerySpecification(`DELETE FROM ${GRAPH}_node`));
        } else {
            await this.pm.execute(
                new QuerySpecification(
                    'MATCH (n) WHERE any(label IN labels(n) WHERE label IN $labels) DETACH DELETE n'
                ).bind({ labels: LABELS })
            );
        }
    }

    /** Writes `cypher`, bound with `parameters`: through compiled Cypher on a SQL store. */
    async write(cypher: string, parameters: Record<string, any> = {}): Promise<void> {
        await this.pm.execute(new QuerySpecification({ text: cypher.trim(), language: 'CYPHER' }).bind(parameters));
    }

    /**
     * Waits for the spec's full-text indexes to hold what was written, where they fill after the write: each by its name,
     * as `db.awaitIndexes` waits for every index of the database, and fails on one another suite left failed.
     */
    async settle(): Promise<void> {
        if (this.store.type === DatabaseType.NEO4J) {
            const names = (await this.gom.indexes.list('FULLTEXT'))
                .filter((it) => LABELS.includes(it.label) && it.name !== undefined)
                .map((it) => it.name!);
            for (const name of names) {
                await this.pm.execute(new QuerySpecification('CALL db.awaitIndex($name, 60)').bind({ name }));
            }
        }
    }

    /** The full-text indexes the store holds on `labels`, each by its label and properties. */
    async heldFullTexts(labels: string[]): Promise<Set<string>> {
        return new Set(
            (await this.gom.indexes.list('FULLTEXT'))
                .filter((it) => labels.includes(it.label))
                .map((it) => key(it.label, it.properties))
        );
    }

    /**
     * Empties the graph, makes `indexes` where the store makes them, writes, and waits for the indexes to hold it. A
     * full-text index on one of their labels that another test left is dropped first: on a shared Memgraph, another index
     * on `Paper(body)` changed what a search of `Paper(title, body)` found. Where the store makes none, every full-text
     * index on their labels is dropped: `oracle` and unindexed `postgres` share a graph with `oracle-text` and indexed
     * `postgres`, whose indexes would otherwise answer their searches (drivine4j gives each a graph of its own).
     */
    async ready(indexes: Index[], graph: string, parameters: Record<string, any> = {}): Promise<void> {
        await this.clear();
        const wanted = new Set(this.store.indexed ? indexes.map((it) => key(it.label, it.properties)) : []);
        for (const held of await this.heldFullTexts(indexes.map((it) => it.label))) {
            if (!wanted.has(held)) {
                const [label, properties] = JSON.parse(held);
                await this.gom.indexes.drop(fullTextIndex(label, properties));
            }
        }
        if (this.store.indexed) {
            for (const it of indexes) {
                await this.gom.indexes.ensure(fullTextIndex(it.label, it.properties));
            }
        }
        await this.write(graph, parameters);
        if (this.store.indexed) {
            await this.settle();
        }
        if (this.store.name === 'sqlite') {
            await this.searchesTheFts5Table(indexes);
        }
    }

    /** Runs a write step of `writes`: a plain write as SQL on SQLite, over the graph's node table; otherwise Cypher. */
    async written(step: Writes['steps'][number]): Promise<void> {
        const plan = written(step, this.store.name, `${GRAPH}_node`);
        if (plan.sql) {
            await this.pm.execute(new QuerySpecification(plan.statement));
        } else {
            await this.write(plan.statement);
        }
        await this.settle();
    }

    /** A search's hits, by id and score, best first, with no threshold. */
    async scored(search: Search, gom: StatelessGraphObjectManager = this.gom): Promise<[string, number][]> {
        return (
            await gom.loadMatching(model(search.label, search.properties), search.query, { topK: search.topK })
        ).map((it) => [it.value.id, it.score]);
    }

    /**
     * `search`'s hits, by id and score, on a graph of this SQLite file's made afresh: the graph's nodes as they stand,
     * each under its own id, and the index made over them after, so its FTS5 table is a rebuild's.
     */
    async rebuilt(writes: Writes, search: Search): Promise<[string, number][]> {
        const fresh = `${GRAPH}_rebuilt`;
        const gom = new StatelessGraphObjectManager(this.pm, backendFor(this.store.type, fresh), new ModelRegistry());
        const spec = fullTextIndex(writes.index.label, writes.index.properties);
        // Its first statement makes the graph's tables.
        await gom.indexes.drop(spec);
        await this.pm.execute(new QuerySpecification(`DELETE FROM ${fresh}_node`));
        await this.pm.execute(
            new QuerySpecification(
                `INSERT INTO ${fresh}_node (nid, labels, props, stamp) SELECT nid, labels, props, stamp FROM ${GRAPH}_node`
            )
        );
        await gom.indexes.ensure(spec);
        return this.scored(search, gom);
    }

    /**
     * A search's hits, by id, best first, with no threshold. Its model class is found outside the `try`, so that one the
     * file names and MODELS lacks fails the run, and isn't taken, in a held step, for the store's failure.
     */
    async search(search: Search): Promise<string[]> {
        const found = model(search.label, search.properties);
        try {
            return (await this.gom.loadMatching(found, search.query, { topK: search.topK })).map((it) => it.value.id);
        } catch (e) {
            // The store's or Drivine's refusal, as the step's `error` names it.
            throw new StoreFailed(e);
        }
    }

    /**
     * Runs each step of `searchCase` that runs on the store, then checks them (checkCase). A search that crashes the
     * runner, not the store, throws here, before any hold is looked at, so a hold doesn't hide it.
     */
    async run(searchCase: SearchCase): Promise<void> {
        const found = new Map<number, string[] | StoreFailed>();
        for (const [index, step] of searchCase.steps.entries()) {
            if (runsOn(step, this.store.name)) {
                try {
                    found.set(index, await this.search(step.search));
                } catch (e) {
                    if (!(e instanceof StoreFailed)) {
                        throw e;
                    }
                    found.set(index, e);
                }
            }
        }
        checkCase(searchCase, this.store.name, (index) => {
            const result = found.get(index)!;
            if (result instanceof StoreFailed) {
                throw result;
            }
            return result;
        });
    }

    /**
     * Fails unless each of `indexes` is an FTS5 table SQLite's searches read, as the catalog's lookup finds it
     * (liberation-data/drivine-cypher-spec#834): a search of the label alone, or of more, is then planned over it.
     */
    private async searchesTheFts5Table(indexes: Index[]): Promise<void> {
        const backend = backendFor(this.store.type, GRAPH);
        for (const it of indexes) {
            const lookup = backend.fullTextIndex!(it.label, it.properties);
            const found = lookup.found(await this.pm.query<any>(lookup.statement.spec()));
            if (!found.fts5) {
                throw new Error(`SQLite made no FTS5 table for the full-text index on ${key(it.label, it.properties)}`);
            }
        }
    }
}

describe('The search spec', () => {
    it('should hold only cases, steps and stores the file has, and have a model class for each search', () => {
        checkHolds(SPEC);
        for (const searchCase of SPEC.cases) {
            for (const step of searchCase.steps) {
                model(step.search.label, step.search.properties);
            }
        }
        for (const step of SPEC.writes?.steps ?? []) {
            if (step.search) {
                model(step.search.label, step.search.properties);
            }
        }
    });
});

const STORES = stores().map((it) => [it.id, it] as const);

(STORES.length ? describe.each(STORES) : describe.skip.each([['no store', undefined as unknown as Store] as const]))(
    'The search spec on %s',
    (_, store) => {
        let runner: Runner;

        beforeAll(() => {
            const pm = store.sql
                ? sqlPersistenceManager(store.sql, GRAPH)
                : persistenceManagerFor({ name: store.engine!, type: store.type });
            runner = new Runner(store, pm);
        });

        afterAll(async () => {
            await runner.clear();
            await closeGraphEngines();
        });

        it.each(SPEC.cases.map((it) => [it.name, it] as const))('%s', async (__, searchCase) => {
            await runner.ready(SPEC.indexes, SPEC.graph);
            await runner.run(searchCase);
        });

        it('should search only the indexes a case makes, not one another test left on its label', async () => {
            // A full-text index of another shape on a label search.yaml searches, left by another test, is gone once a case
            // is ready. The file's own indexes are dropped first: on FalkorDB, whose full-text index covers a whole label, one
            // a case made earlier would take in the one left, and nothing would be left to drop.
            if (!store.indexed) {
                return;
            }
            const several = SPEC.indexes.filter((it) => it.properties.length > 1);
            expect(several.length).toBeGreaterThan(0);
            const labels = SPEC.indexes.map((it) => it.label);
            for (const it of SPEC.indexes) {
                await runner.gom.indexes.drop(fullTextIndex(it.label, it.properties));
            }
            const left = several.map((it) => ({ label: it.label, properties: it.properties.slice(1) }));
            for (const it of left) {
                await runner.gom.indexes.ensure(fullTextIndex(it.label, it.properties));
            }
            const before = await runner.heldFullTexts(labels);
            expect(left.map((it) => key(it.label, it.properties)).filter((it) => !before.has(it))).toEqual([]);
            await runner.ready(SPEC.indexes, 'RETURN 1');
            expect([...(await runner.heldFullTexts(labels))].sort()).toEqual(
                SPEC.indexes.map((it) => key(it.label, it.properties)).sort()
            );
        });

        it('should keep a full-text index as its nodes are written', async () => {
            // search.yaml's writes (liberation-data/drivine-cypher-spec#834): the index made over the nodes its graph
            // writes, then each write and search in order, each search giving the nodes Neo4j's index gives once it has
            // caught up. On SQLite each search's scores are also those of the same search of a graph made afresh, of the
            // nodes as they then stand, with the index made over them, to the last bit: the FTS5 table its triggers
            // queue writes for, and each search's plan catches up, is the table a rebuild makes.
            const writes = SPEC.writes;
            if (!writes) {
                return;
            }
            await runner.ready([writes.index], writes.graph);
            for (const [index, step] of writes.steps.entries()) {
                if (!step.search) {
                    await runner.written(step);
                    continue;
                }
                const where = `search.yaml's writes, step ${index + 1}, on ${store.id}: ${JSON.stringify(step.search)}`;
                const hits = await runner.scored(step.search);
                expect({ where, ids: hits.map((it) => it[0]).sort() }).toEqual({ where, ids: [...step.ids!].sort() });
                if (store.name === 'sqlite') {
                    expect({ where, hits }).toEqual({ where, hits: await runner.rebuilt(writes, step.search) });
                }
            }
            if (store.name === 'sqlite') {
                await runner.pm.execute(new QuerySpecification(`DELETE FROM ${GRAPH}_rebuilt_node`));
            }
        });

        it("should rank the corpus as closely to Neo4j's as its bar says", async () => {
            const ranking = SPEC.ranking;
            await runner.ready([ranking.index], ranking.write, { rows: corpusRows(ranking) });
            const searched = model(ranking.label, ranking.properties);
            const ranked = new Map<string, string[]>();
            for (const { query } of ranking.queries) {
                const hits = await runner.gom.loadMatching(searched, query, { topK: ranking.top });
                ranked.set(
                    query,
                    hits.map((it) => it.value.id)
                );
            }
            const agreed = agreement(ranking, ranked);
            // eslint-disable-next-line no-console
            console.log(`search.yaml's ranking, on ${store.id}: ${agreementText(agreed)}`);
            const bar = barFor(ranking, store.name);
            if (!bar) {
                throw new Error(`search.yaml holds ${store.name}'s ranking to no bar`);
            }
            if (agreed.sameTop < bar.sameTop || agreed.overlap < bar.overlap) {
                throw new Error(
                    `On ${store.id}, ${agreementText(agreed)}; its bar is ${bar.sameTop} and ${bar.overlap}`
                );
            }
        });
    }
);
