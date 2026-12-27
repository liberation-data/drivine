import { PersistenceManager, QuerySpecification } from '@liberation-data/drivine';
import { CypherSpec, CypherStep, loadSpec, runsOn, sqlParametersFor, trimIndent } from '../../cypher/CypherSpec';

const TOLERANCE = 1e-6;

/** The Cypher spec's vector.yaml. */
export function vectorSpec(): CypherSpec {
    return loadSpec('vector.yaml');
}

/** Makes vector.yaml's indexes on the graph `pm` is over, by Neo4j's DDL, which names each, and then its graph. */
export async function vectorSpecGraph(pm: PersistenceManager, spec: CypherSpec = vectorSpec()): Promise<void> {
    for (const index of spec.indexes ?? []) {
        const similarity = String(index.options?.similarity ?? 'COSINE').toLowerCase();
        await pm.execute(
            new QuerySpecification({
                text:
                    `CREATE VECTOR INDEX ${index.name} FOR (n:${index.label}) ON n.${index.properties[0]} OPTIONS ` +
                    `{indexConfig: {\`vector.dimensions\`: ${index.options?.dimensions}, ` +
                    `\`vector.similarity_function\`: '${similarity}'}}`,
                language: 'CYPHER'
            })
        );
    }
    await pm.execute(new QuerySpecification({ text: trimIndent(spec.graph!), language: 'CYPHER' }));
}

/** How many of vector.yaml's steps gave their rows, failed as Neo4j fails, and were held by the spec's `today`. */
export interface VectorSpecRun {
    compared: number;
    failed: number;
    held: number;
}

/**
 * Runs each step of vector.yaml that runs on `store` through `cypher`: each gives the rows it says, every number within
 * 1e-6 and a run of rows that score alike in any order, as the file compares them; a step whose `error` is Neo4j's fails.
 * A step the file says SQL stores give otherwise `today` (SEARCH, vector.similarity) is run and checked not to give its
 * rows, so its hold here comes off once the module compiles it. Throws at the first step that doesn't.
 */
export async function runVectorSpec(
    store: 'sqlite' | 'postgres' | 'oracle',
    cypher: (text: string, parameters: Record<string, any>) => Promise<any[]>,
    spec: CypherSpec = vectorSpec()
): Promise<VectorSpecRun> {
    const heldOnSql = (step: CypherStep): boolean =>
        ((step as any).today ?? []).some((it: any) => it.stores?.some((s: string) => s === 'sql' || s === store));
    const steps = spec.cases.flatMap((cypherCase) =>
        cypherCase.steps.map((step, i) => [`${cypherCase.name}, step ${i + 1}`, step] as const)
    );
    const run: VectorSpecRun = { compared: 0, failed: 0, held: 0 };
    for (const [where, step] of steps) {
        if (!runsOn(step, store)) {
            continue;
        }
        const rows = cypher(step.cypher, sqlParametersFor(step.parameters ?? {}));
        if ((step as any).error === true) {
            await expect(rows.then(() => where)).rejects.toThrow();
            run.failed++;
        } else if (heldOnSql(step)) {
            const given = await rows.catch(() => undefined);
            if (given && gives(given, step)) {
                throw new Error(`${where} is held on SQL stores by the spec's \`today\`, and passes on ${store}.`);
            }
            run.held++;
        } else {
            const given = await rows;
            if (!gives(given, step)) {
                throw new Error(
                    `${where}: ${JSON.stringify(given, replacer)}, not ${JSON.stringify((step as any).rows, replacer)}`
                );
            }
            run.compared++;
        }
    }
    return run;
}

/** `actual` alike `expected`: each number within 1e-6, all else equal. */
const numeric = (value: any): boolean => typeof value === 'number' || typeof value === 'bigint';
const alike = (actual: any, expected: any): boolean => {
    if (numeric(expected)) {
        return numeric(actual) && Math.abs(Number(actual) - Number(expected)) <= TOLERANCE;
    }
    if (Array.isArray(expected)) {
        return (
            Array.isArray(actual) &&
            actual.length === expected.length &&
            expected.every((it, i) => alike(actual[i], it))
        );
    }
    if (expected !== null && typeof expected === 'object') {
        return alikeMaps(actual, expected);
    }
    return actual === expected;
};
const alikeMaps = (actual: any, expected: Record<string, any>): boolean =>
    actual !== null &&
    typeof actual === 'object' &&
    Object.keys(actual).sort().join() === Object.keys(expected).sort().join() &&
    Object.keys(expected).every((key) => alike(actual[key], expected[key]));

/** Each run of consecutive rows whose last column is the same number, sorted by the rest, so it compares in any order. */
const tiesSorted = (rows: any[]): any[] => {
    const score = (row: any) => (Array.isArray(row) ? Number(row[row.length - 1]) : NaN);
    const out: any[] = [];
    let run: any[] = [];
    const flush = () => {
        out.push(
            ...run.sort((a, b) =>
                JSON.stringify(a.slice(0, -1), replacer).localeCompare(JSON.stringify(b.slice(0, -1), replacer))
            )
        );
        run = [];
    };
    for (const row of rows) {
        if (run.length && !(Math.abs(score(run[0]) - score(row)) <= TOLERANCE)) {
            flush();
        }
        if (Number.isNaN(score(row))) {
            flush();
            out.push(row);
        } else {
            run.push(row);
        }
    }
    flush();
    return out;
};

const gives = (rows: any[], step: CypherStep): boolean => alike(tiesSorted(rows), tiesSorted((step as any).rows));

/** JSON of a value that may hold a bigint. */
function replacer(_: string, value: any): any {
    return typeof value === 'bigint' ? value.toString() : value;
}
