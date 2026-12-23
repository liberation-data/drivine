import {
    agreement,
    barFor,
    barOf,
    checkCase,
    checkHolds,
    corpusRows,
    HELD,
    Hold,
    loadSearchSpec,
    named,
    NOT_HELD,
    rankingOf,
    readSearchSpec,
    searchSpecOf,
    runsOn,
    SearchCase,
    SearchStep,
    stepOf,
    StoreFailed,
    STORES,
    writeStepOf,
    writesOf,
    written
} from '../../cypher/SearchSpec';

/**
 * The search spec's runner (test/cypher/SearchSpec.ts), with no store: a held step must still fail, by hits or a
 * message not as the file says or as the store fails, and the runner's own crash is not taken for it; a hold must name a
 * case, steps and stores the file has, and HELD with NOT_HELD be just what `today` says; a key, store or bar the runner
 * doesn't know fails at once; `ids` is a set and `ranked` an order; and the ranking's measure and bars. drivine-python's
 * test_search_spec and drivine4j's SearchSpecTest, ported.
 */
describe('The search spec runner', () => {
    const spec = loadSearchSpec();
    const search = { label: 'Doc', properties: ['body'], query: 'kiwi', topK: 50 };
    const step: SearchStep = { search, ids: ['a', 'b'] };
    const heldOnSql: Record<string, Hold[]> = {
        'a case': [{ issue: 'liberation-data/drivine4j#1', on: ['sql'], steps: [1] }]
    };

    /** Runs a case of `it` alone on `store`, its search giving `hits`. */
    const run = (it: SearchStep, store: string, hits: () => string[], held: Record<string, Hold[]> = {}): void =>
        checkCase({ name: 'a case', steps: [it] }, store, () => hits(), held);

    const failing =
        (message: string): (() => string[]) =>
        () => {
            throw new StoreFailed(new Error(message));
        };

    const notRun = (): string[] => {
        throw new Error('not run');
    };

    it('should compare ids as a set and ranked as an order', () => {
        run(step, 'neo4j', () => ['b', 'a']);
        expect(() => run(step, 'neo4j', () => ['a'])).toThrow();
        const ranked: SearchStep = { search, ranked: ['a', 'b'] };
        run(ranked, 'neo4j', () => ['a', 'b']);
        expect(() => run(ranked, 'neo4j', () => ['b', 'a'])).toThrow();
    });

    it('should hold an error step to fail with its message', () => {
        const refused: SearchStep = { search, error: 'Refused' };
        run(refused, 'neo4j', failing('Refused'));
        expect(() => run(refused, 'neo4j', failing('Other'))).toThrow(/Expected: Refused/);
        expect(() => run(refused, 'neo4j', () => [])).toThrow(/Expected a failure/);
    });

    it('should fail a case whose held step passes, naming the step and its issue', () => {
        expect(() => run(step, 'oracle-text', () => ['a', 'b'], heldOnSql)).toThrow(
            /a case: step 1 \(liberation-data\/drivine4j#1\) held on oracle-text/
        );
    });

    it('should hold a step that gives other hits, or that the store fails', () => {
        run(step, 'postgres', () => ['a'], heldOnSql);
        run(step, 'oracle', failing('ORA-29902'), heldOnSql);
        run({ search, error: 'Refused' }, 'sqlite', () => ['a'], heldOnSql);
    });

    it("should not let a hold hide the runner's own crash", () => {
        const crash = (): string[] => {
            throw new TypeError('no such column');
        };
        expect(() => run(step, 'postgres', crash, heldOnSql)).toThrow(TypeError);
        expect(() => run({ search, error: 'Refused' }, 'postgres', crash, heldOnSql)).toThrow(TypeError);
    });

    it('should hold a step only on the stores its hold names, and run it only where only and except leave', () => {
        expect(() => run(step, 'neo4j', () => ['a'], heldOnSql)).toThrow();
        run({ ...step, except: ['graph'] }, 'memgraph', notRun);
        run({ ...step, only: ['oracle-text'] }, 'oracle', notRun);
        expect(runsOn({ ...step, only: ['sql'] }, 'oracle-text')).toBe(true);
        expect(named(['graph'], 'neptune')).toBe(false);
    });

    it('should fail at once on a store the file has not', () => {
        expect(() => run(step, 'oracletext', notRun)).toThrow(/no store oracletext/);
    });

    it('should fail at once on a hold naming a step, a case or a store the file has not', () => {
        const one = { ...spec, cases: [{ name: 'a case', steps: [step] }] };
        expect(() => checkHolds(one, { 'a case': [{ issue: '#1', on: ['sql'], steps: [2] }] })).toThrow(
            /a case has no step \[2\] to hold: it has 1/
        );
        expect(() => checkHolds(one, { 'another case': [{ issue: '#1', on: ['sql'], steps: 'all' }] })).toThrow(
            /no case "another case" to hold/
        );
        expect(() => checkHolds(one, { 'a case': [{ issue: '#1', on: ['oracletext'], steps: 'all' }] })).toThrow(
            /\["oracletext"\]/
        );
    });

    it('should hold only cases, steps and stores the spec has', () => {
        checkHolds(spec);
        checkHolds(spec, NOT_HELD);
    });

    const stepEntries = (entries: Record<string, any>): Record<string, any> => ({ search: { ...search }, ...entries });

    it('should read a step that gives one of ids, ranked and error', () => {
        expect(() => stepOf(stepEntries({}))).toThrow(/one of ids, ranked and error/);
        expect(() => stepOf(stepEntries({ ids: [], error: 'Refused' }))).toThrow(/one of ids, ranked and error/);
    });

    it("should fail at once on a key the runner doesn't know, or a store or group no step can run on", () => {
        expect(() => stepOf(stepEntries({ ids: [], unordered: true }))).toThrow(/unordered/);
        expect(() => stepOf(stepEntries({ ids: [], only: ['oracletext'] }))).toThrow(/oracletext/);
        expect(() => stepOf(stepEntries({ ids: [], except: ['neptune'] }))).toThrow(/neptune/);
    });

    it('should give each store a search runs on one bar, and the corpus a node for each id the ranking names', () => {
        for (const store of STORES) {
            expect([store, barFor(spec.ranking, store)]).toEqual([store, expect.anything()]);
        }
        const ids = new Set(corpusRows(spec.ranking).map((it) => it.id));
        expect(spec.ranking.queries.flatMap((it) => it.neo4j).filter((it) => !ids.has(it))).toEqual([]);
    });

    it("should hold Neo4j to its recording, and fail at once on a bar naming no store, or a store's second bar", () => {
        const ranking = spec.ranking;
        // Neo4j is held to full agreement with its own recording, so an image that has drifted from it fails.
        const neo4j = barFor(ranking, 'neo4j')!;
        expect(neo4j.stores).toEqual(['neo4j']);
        expect(neo4j.sameTop).toEqual(ranking.queries.filter((it) => it.neo4j.length > 0).length);
        const recorded = agreement(ranking, new Map(ranking.queries.map((it) => [it.query, it.neo4j])));
        expect(recorded.sameTop).toEqual(neo4j.sameTop);
        expect(recorded.overlap).toBeGreaterThanOrEqual(neo4j.overlap);
        const entries = readSearchSpec().ranking;
        for (const bar of [
            { stores: ['neo4j'], sameTop: 1, overlap: 1.0 },
            { stores: ['sql'], sameTop: 1, overlap: 1.0 }
        ]) {
            expect(() => rankingOf({ ...entries, bars: [...entries.bars, bar] })).toThrow(/more than one bar/);
        }
        expect(() => barOf({ stores: ['neptune'], sameTop: 1, overlap: 1.0 })).toThrow(/neptune/);
    });

    it('should count the same top hit and the mean overlap over the queries Neo4j gives hits for', () => {
        const ranking = spec.ranking;
        const neo4j = new Map(ranking.queries.map((it) => [it.query, it.neo4j]));
        const hits = ranking.queries.map((it) => it.neo4j).filter((it) => it.length > 0);
        const asked = hits.length;
        // Neo4j's own ranking agrees with itself: every top hit, and each query's every hit, of five or fewer.
        expect(agreement(ranking, neo4j)).toEqual({
            sameTop: asked,
            overlap: hits.reduce((sum, it) => sum + it.length, 0) / asked,
            asked
        });
        const reversed = new Map([...neo4j].map(([query, it]) => [query, [...it].reverse()]));
        expect(agreement(ranking, reversed).sameTop).toEqual(0);
        expect(agreement(ranking, new Map([...neo4j.keys()].map((it) => [it, []])))).toEqual({
            sameTop: 0,
            overlap: 0,
            asked
        });
    });

    /** Each store of `stores` the step at `index` runs on, by case and step, and the issue, as `owner/repo#n`. */
    const held = (searchCase: SearchCase, index: number, stores: string[], issue: string): string[] => {
        const found = /[\w-]+\/[\w-]+#\d+/.exec(issue);
        return [...STORES]
            .sort()
            .filter((store) => named(stores, store) && runsOn(searchCase.steps[index], store))
            .map((store) => JSON.stringify([searchCase.name, index + 1, store, found ? found[0] : issue]));
    };

    it('should name in today only stores and groups the runner runs', () => {
        // The check below passes over a name that is no store, so a `today` on a store the runner never configures
        // (a typo, or one a spec tag adds) would hold nothing and go unnoticed.
        const names: string[] = readSearchSpec().cases.flatMap((it: any) =>
            it.steps.flatMap((step: any) => (step.today ?? []).flatMap((each: any) => each.stores))
        );
        expect(names.length).toBeGreaterThan(0);
        expect([...new Set(names.filter((it) => !STORES.some((store) => named([it], store))))]).toEqual([]);
    });

    it('should hold each step on each store its today names, for the same issue, and no other', () => {
        // HELD, with the steps Drivine for TypeScript passes (NOT_HELD), is every step `today` names, store by store.
        const cases = new Map(spec.cases.map((it) => [it.name, it]));
        const entries = new Map<string, any>(readSearchSpec().cases.map((it: any) => [it.name, it]));
        const today = [...cases].flatMap(([name, searchCase]) =>
            entries
                .get(name)
                .steps.flatMap((it: any, index: number) =>
                    (it.today ?? []).flatMap((each: any) =>
                        held(searchCase, index, each.stores, each.issue ?? 'unfiled')
                    )
                )
        );
        const holds = [...Object.entries(HELD), ...Object.entries(NOT_HELD)].flatMap(([name, caseHolds]) =>
            caseHolds.flatMap((hold) =>
                (hold.steps === 'all' ? cases.get(name)!.steps.map((_, index) => index + 1) : hold.steps).flatMap(
                    (it) => held(cases.get(name)!, it - 1, hold.on, hold.issue)
                )
            )
        );
        expect(holds.sort()).toEqual(today.sort());
    });

    describe("search.yaml's writes (liberation-data/drivine-cypher-spec#834)", () => {
        const plain = { sqlite: 'DELETE FROM {nodes} WHERE 1 = 0', cypher: 'MATCH (n:Note) DELETE n' };

        it('should read the file’s writes: a graph, a full-text index, and writes, plain writes and searches in turn', () => {
            const writes = spec.writes!;
            expect(writes).toBeDefined();
            expect(writes.index).toEqual({ label: 'Note', properties: ['body'] });
            expect(writes.graph).toContain(':Note');
            const kinds = new Set(writes.steps.map((it) => Object.keys(it).sort().join(',')));
            expect(kinds).toEqual(new Set(['write', 'plain', 'ids,search']));
            // The first step searches the graph as written, before any write.
            expect(writes.steps[0].search).toBeDefined();
            expect(writes.steps.filter((it) => it.search).every((it) => Array.isArray(it.ids))).toBe(true);
        });

        it('should read a file without writes, as a tag before them is', () => {
            const before: Record<string, any> = { ...readSearchSpec() };
            delete before.writes;
            expect(searchSpecOf(before).writes).toBeUndefined();
        });

        it('should refuse a key of writes, of its steps or of a plain write that the runner doesn’t read', () => {
            const entries = readSearchSpec().writes;
            expect(() => writesOf({ ...entries, extra: 1 })).toThrow(
                /writes has keys the runner doesn't read: \["extra"\]/
            );
            expect(() => writeStepOf({ write: 'CREATE (:Note)', at: 1 })).toThrow(
                /A step of search.yaml's writes has keys the runner doesn't read: \["at"\]/
            );
            expect(() => writeStepOf({ plain: { ...plain, oracle: 'x' } })).toThrow(
                /A plain write of search.yaml's writes has keys the runner doesn't read: \["oracle"\]/
            );
            expect(() => writesOf({ ...entries, index: { ...entries.index, kind: 'RANGE_INDEX' } })).toThrow(
                /full-text indexes alone/
            );
        });

        it('should refuse a step that is not just one of a write, a plain write and a search', () => {
            expect(() => writeStepOf({})).toThrow(/is a write, a plain write or a search/);
            expect(() => writeStepOf({ write: 'CREATE (:Note)', plain })).toThrow(
                /is a write, a plain write or a search/
            );
            expect(() => writeStepOf({ write: 'CREATE (:Note)', search, ids: [] })).toThrow(
                /is a write, a plain write or a search/
            );
        });

        it('should refuse a search without its ids, ids without a search, and a plain write without both statements', () => {
            expect(() => writeStepOf({ search })).toThrow(/gives its ids, and only a search does/);
            expect(() => writeStepOf({ write: 'CREATE (:Note)', ids: [] })).toThrow(/only a search does/);
            expect(() => writeStepOf({ search, ids: 'a' })).toThrow(/ids as a list/);
            expect(() => writeStepOf({ plain: { sqlite: plain.sqlite } })).toThrow(/gives its sqlite and its cypher/);
            expect(() => writeStepOf({ write: 3 })).toThrow(/is a Cypher statement/);
            expect(() => writeStepOf({ search: { ...search, limit: 1 }, ids: [] })).toThrow(
                /doesn't read: \["limit"\]/
            );
            expect(writeStepOf({ search, ids: ['b', 'a'], note: 'not read' })).toEqual({ search, ids: ['b', 'a'] });
        });

        it("should run a plain write as SQLite's SQL over the graph's node table there, and as Cypher elsewhere", () => {
            const step = writeStepOf({
                plain: { ...plain, sqlite: 'UPDATE {nodes} SET props = props; DELETE FROM {nodes}' }
            });
            expect(written(step, 'sqlite', 'search_node')).toEqual({
                statement: 'UPDATE search_node SET props = props; DELETE FROM search_node',
                sql: true
            });
            for (const store of STORES.filter((it) => it !== 'sqlite')) {
                expect(written(step, store, 'search_node')).toEqual({ statement: plain.cypher, sql: false });
            }
            expect(written(writeStepOf({ write: 'CREATE (:Note)' }), 'sqlite', 'search_node')).toEqual({
                statement: 'CREATE (:Note)',
                sql: false
            });
            expect(() => written(writeStepOf({ search, ids: [] }), 'sqlite', 'search_node')).toThrow(/writes nothing/);
        });
    });
});
