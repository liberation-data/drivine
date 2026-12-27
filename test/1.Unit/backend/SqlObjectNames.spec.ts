import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import { OracleGraph } from '@/backend/oracle';
import { PostgresGraph } from '@/backend/postgres';
import { SqliteGraph } from '@/backend/sqlite';
import { SqlGraph } from '@/backend/sql/SqlGraph';
import { storeStatements } from '@/backend/StoreStatements';
import { cypherCompilerModule, useCypherCompiler } from '@/cypher/SharedCypherCompiler';

/**
 * The names this library gives what it makes beside a SQL store's tables, held to the spec's `store.yaml` `names`, which
 * drivine4j, drivine-python and the shared module give too: `<graph>_<kind><layout>_<readable>_<hash>`, in layout 2
 * (#1014). And the graphs each store takes, held to its `refusals`, word for word: the module's refusal, which drivine4j
 * gives too, as a graph is short enough that each name fits.
 */
const STORE = parse(fs.readFileSync(path.join(__dirname, '../../cypher/store.yaml'), 'utf8'));

interface Named {
    store: string;
    graph: string;
    kind: string;
    parts: string[];
    name: string;
}

interface Refusal {
    store: string;
    graph: string;
    refusal: string | null;
}

const GRAPHS: Record<string, (name: string) => SqlGraph> = {
    postgres: (name) => new PostgresGraph(name),
    oracle: (name) => new OracleGraph(name),
    sqlite: (name) => new SqliteGraph(name)
};

const NAMES: Named[] = STORE.names;
const REFUSALS: Refusal[] = STORE.refusals;

describe("A SQL store's object names, as store.yaml pins them", () => {
    it('should cover every name store.yaml pins, on each SQL store', () => {
        expect(NAMES).toHaveLength(72);
        expect(new Set(NAMES.map((it) => it.store))).toEqual(new Set(Object.keys(GRAPHS)));
    });

    it.each(NAMES.map((it, at) => [at, it.store, it.kind, it.name, it] as const))(
        'should give name %i on %s, of kind %s, as %s',
        (_at, store, kind, name, it) => {
            expect(GRAPHS[store](it.graph).objectName(kind, it.parts)).toEqual(name);
        }
    );

    it('should cover every refusal store.yaml pins, on each SQL store', () => {
        expect(REFUSALS.length).toBeGreaterThan(10);
        expect(new Set(REFUSALS.map((it) => it.store))).toEqual(new Set(Object.keys(GRAPHS)));
        expect(REFUSALS.some((it) => it.refusal === null)).toBe(true);
    });

    it.each(REFUSALS.map((it) => [it.store, it.graph, it] as const))(
        'should take or refuse the graph on %s named %s as store.yaml does, in its words',
        (store, _graph, it) => {
            const made = (): SqlGraph => GRAPHS[store](it.graph);
            if (it.refusal === null) {
                expect(made().name).toEqual(it.graph);
            } else {
                expect(made).toThrow(new Error(it.refusal));
            }
        }
    );

    it('should ask the module of a graph it takes once, and keep its statements for storeStatements', () => {
        const module = cypherCompilerModule();
        const asked: string[] = [];
        useCypherCompiler({
            ...module,
            compile: (request: string) => {
                asked.push(request);
                return module.compile(request);
            }
        });
        try {
            for (let at = 0; at < 3; at++) {
                new SqliteGraph('names_asked_once');
            }
            expect(storeStatements('sqlite', 'names_asked_once').engine).toEqual('SQLITE');
            expect(asked).toHaveLength(1);
        } finally {
            useCypherCompiler(module);
        }
    });
});
