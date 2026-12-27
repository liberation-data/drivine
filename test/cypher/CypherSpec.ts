import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import { CypherFloat, cypherFloat } from '@/cypher/CypherFloat';
import type { GraphVectorIndex } from '@/cypher/SharedCypherCompiler';

/**
 * A file of the Cypher spec, in `test/cypher`: the statements each store runs, and what each gives. The three Drivine
 * libraries run the same files; README.md there describes them. `scripts/sync-cypher-spec.sh <tag>` copies them.
 */
export interface CypherSpec {
    /** The label every node the spec writes carries, so a graph engine's are cleared by it. */
    label?: string;
    /** The Cypher that writes the graph each case starts from. */
    graph?: string;
    /** The indexes a runner makes, each under its `name`, before each case (vector.yaml). */
    indexes?: SpecIndex[];
    cases: CypherCase[];
}

/** An index a spec file has a runner make, as store.yaml's DDL or the schema API ensures it. */
export interface SpecIndex {
    kind: string;
    label: string;
    properties: string[];
    name: string;
    options?: { dimensions?: bigint | number; similarity?: string };
}

/**
 * The vector indexes of `spec`, as the module's request gives a graph's (`graph.vectorIndexes`), each under its name: as
 * drivine4j's `CypherSpec.vectorIndexes()`.
 */
export function specVectorIndexes(spec: CypherSpec): GraphVectorIndex[] {
    return (spec.indexes ?? [])
        .filter((it) => it.kind === 'VECTOR_INDEX')
        .map((it) => ({
            name: it.name,
            label: it.label,
            property: it.properties[0],
            dimensions: Number(it.options?.dimensions),
            similarity: (it.options?.similarity ?? 'COSINE') as GraphVectorIndex['similarity']
        }));
}

export interface CypherCase {
    name: string;
    description?: string;
    steps: CypherStep[];
}

export interface CypherStep {
    cypher: string;
    note?: string;
    parameters?: Record<string, any>;
    /** The rows expected; with no rows and no error, the statement is run and what it gives is not read. */
    rows?: any[];
    /** The message expected of the statement's failure, a list of messages any one of which it may give, or true for any failure. */
    error?: string | string[] | boolean;
    /** The stores or groups the step is run on, or that it is not. */
    only?: string[];
    except?: string[];
    /** The rows are compared in any order. */
    unordered?: boolean;
    /** Each list in the rows is compared in any order: not the rows, which `unordered` is for. */
    unorderedLists?: boolean;
    /** Each map in the rows has its keys in the order expected. */
    keyOrder?: boolean;
}

/** The groups a step may name for its stores: the graph engines, and the stores Cypher is compiled to SQL for. */
const GROUPS: Record<string, string[]> = {
    graph: ['neo4j', 'memgraph', 'falkordb', 'neptune'],
    sql: ['postgres', 'oracle', 'sqlite']
};

/** Why a step is skipped here, and what the step holds for that to be so: one that no longer holds it fails. */
interface Skip {
    why: string;
    /** The stores or groups it is skipped on: every store where it is left out. */
    on?: string[];
    holds: (step: CypherStep) => boolean;
}

/**
 * A JavaScript number holds no whole number beyond 2^53: these steps bind or expect one, such as 9007199254740993.
 * The SQL stores give one back as a bigint of its digits (liberation-data/drivine#735, on Oracle #737), and so do Neo4j
 * and Memgraph (#942), so they run them; FalkorDB's and Neptune's are left out.
 */
const BEYOND_2_53: Skip = {
    why: 'a number beyond 2^53',
    on: ['falkordb', 'neptune'],
    holds: (step) => /[0-9]{16}/.test(JSON.stringify(step, replacer))
};

/**
 * {@link BEYOND_2_53} on the SQL stores alone: these steps expect a float past a long's range, which a JavaScript number
 * can't tell from the whole number past it that a SQL store sums exactly, so a store that sums so would pass them all the
 * same. Neo4j, which gives the float, runs them.
 */
const BEYOND_2_53_ON_SQL: Skip = { ...BEYOND_2_53, on: ['sql'] };

/**
 * A JavaScript number does not tell a float that is a whole number, 2.0, from the whole number 2, so a SQL store, which
 * binds a parameter as JSON, binds such a parameter as a whole number: these steps bind one, and expect it back as a
 * float. Neo4j's driver sends a number as a float, so Neo4j runs them. The spec reads a whole number as a `bigint`, so a
 * parameter that is a `number` and whole was written as a float.
 */
const WHOLE_FLOAT_PARAMETER: Skip = {
    why: 'a float parameter that is a whole number',
    on: ['sql'],
    holds: (step) => wholeFloat(step.parameters)
};

function wholeFloat(value: any): boolean {
    if (typeof value === 'number') {
        return Number.isInteger(value);
    }
    return value !== null && typeof value === 'object' && Object.values(value).some(wholeFloat);
}

/**
 * The steps a store here does not run, by file, case and step (from 1), and why. Nothing else is skipped: a store that
 * differs says so with `except` in the spec. The spec's README names the steps beyond 2^53 as those such a library
 * skips; the whole float parameter's is skipped for the same cause, what a JavaScript number cannot hold.
 */
const SKIPPED: Record<string, Record<string, [number[], Skip][]>> = {
    'queries.yaml': {
        // The greatest whole number and the least, written as literals.
        'Integer bounds': [[[1], BEYOND_2_53]],
        // A sum past a long's range, which Postgres and Oracle sum exactly as yet (#472), and one that reaches the
        // greatest whole number and the least, which Neo4j gives as an integer; and on SQLite, a sum past the greatest,
        // which SQLite's sum() refuses as an integer overflow, where the compiler here reads the literal as a float.
        'Aggregates of floats': [
            [[13, 14, 15, 16], BEYOND_2_53_ON_SQL],
            [[17, 18, 19], BEYOND_2_53]
        ],
        // toString($f) of f = 2.0 gives "2", where Cypher gives "2.0": so does toString($f) of f = -2.0, toString($seven) of
        // seven = 1.0e+7, and toString($f * 2).
        'A float parameter with no fraction': [[[1, 3, 4, 7], WHOLE_FLOAT_PARAMETER]],
        // A division or a remainder by a float parameter of 0.0 (z or f), which a SQL store binds as the integer 0, so it
        // fails or gives null as one by an integer zero does, where a float zero gives NaN or an infinity.
        'NaN worked out': [[[5, 6, 39], WHOLE_FLOAT_PARAMETER]],
        // toString($l) of l = [1.0, NaN, Infinity, -Infinity], whose 1.0 a SQL store binds as the whole number 1.
        'NaN and the infinities as parameters': [[[16], WHOLE_FLOAT_PARAMETER]],
        // toInteger() of texts to the greatest and the least whole numbers, and to ±(2^53 + 1) with blanks around it,
        // which the rows give as numbers past 2^53.
        'toFloat() of a text, as Neo4j reads it': [[[23, 26], BEYOND_2_53]]
    },
    'writes.yaml': {
        'Typical app round trip': [[[19, 20, 21], BEYOND_2_53]],
        // Steps that give back a whole number of 2^53 or more, either sign, past a JavaScript number's safe ones
        // (drivine-cypher-spec#595, #547): a row unwound, min and max of an integer and a float, and UNION's 2^53 and
        // -2^53.
        'An integer and a whole float past 2^53, equal as Neo4j finds them': [[[11], BEYOND_2_53]],
        'An integer and a float near 2^53, compared exactly': [[[23], BEYOND_2_53]],
        'An integer and a float below -2^53 and near 2^63, compared exactly': [[[4, 5, 6], BEYOND_2_53]],
        "#547's UNION and collect(DISTINCT): numbers by their values": [[[1, 2, 19], BEYOND_2_53]]
    },
    'refusals.yaml': {
        // LIMIT $s of s = 2.0, which Cypher refuses as a float, and a SQL store binds as the whole number 2, so takes.
        "SKIP or LIMIT that isn't a whole number of 0 or more": [[[6], WHOLE_FLOAT_PARAMETER]]
    }
};

/**
 * Whether this process's node:sqlite gives a function a text cut at its first NUL (#699): Node 24.7's does, 24.22's
 * doesn't. Asked of the driver itself, once, so the hold below is made only where it holds.
 */
const SQLITE_CUTS_AT_NUL: boolean = (() => {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DatabaseSync }: any = require('node:sqlite');
        const db = new DatabaseSync(':memory:');
        try {
            db.function('cy_length', (text: unknown) => (typeof text === 'string' ? text.length : -1));
            return Number(Object.values(db.prepare("SELECT cy_length(char(0) || 'a') AS n").get())[0]) !== 2;
        } finally {
            db.close();
        }
    } catch {
        return false;
    }
})();

/**
 * The steps of a spec tag past what Drivine runs that a port here has yet to make pass, by file and case: the steps (from
 * 1), or every step of the case, the stores or groups they are held on, and the issue whose port makes them pass. Each is
 * run, and fails as the issue says it does; one that passes fails, so that its hold is taken out when its port lands.
 */
export const HELD: Record<string, Record<string, Hold[]>> = {
    'queries.yaml': {
        // node:sqlite gives a function a text cut at its first NUL, so toFloat('\u0000NaN') reads an empty text (#699).
        ...(SQLITE_CUTS_AT_NUL
            ? { 'toFloat() of a text, as Neo4j reads it': [{ issue: 699, steps: [7], on: ['sqlite'] }] }
            : {}),
        // The module's regexp on wasm refuses a back reference by name, where Neo4j answers it.
        'A regular expression with a backreference': [
            { issue: 'drivine-cypher-spec#240', steps: [1, 3, 4], on: ['sqlite'] }
        ],
        // The module's regexp on wasm refuses \R, a line break of any kind, where Neo4j answers it.
        "A regular expression's escapes and classes": [
            { issue: 'drivine-cypher-spec#352', steps: [6, 18], on: ['sqlite'] }
        ]
    },
    'writes.yaml': {
        // Answers that hold on Neo4j only where it gives a CREATE's nodes or relationships rising ids in the order it makes
        // them, which it doesn't once it reuses the ids of those deleted before, as a database that has run other cases
        // does. The steps that compare the ids themselves run as they are.
        'Nodes ordered by their identity': [
            {
                issue: 'drivine-cypher-spec#983',
                steps: [2, 3, 7, 8, 9, 10, 11, 12, 13, 14],
                on: ['neo4j'],
                mayPass: "Neo4j's ids come in CREATE order on a database whose freed ids it hasn't reused"
            }
        ],
        'Relationships ordered by their identity': [
            {
                issue: 'drivine-cypher-spec#983',
                steps: [2, 3, 4],
                on: ['neo4j'],
                mayPass: "Neo4j's ids come in CREATE order on a database whose freed ids it hasn't reused"
            }
        ]
    }
};

export interface Hold {
    /** A Drivine for TypeScript issue by its number, or another repository's (`drivine-cypher-spec#320`). */
    issue: number | string;
    steps: number[] | 'all';
    on: string[];
    /**
     * Why the step may pass where it is held, where whether it fails depends on where it runs, not on the code: a held
     * step that passes is otherwise an error, so that a hold is taken out once its issue is fixed.
     */
    mayPass?: string;
}

/**
 * Reads the spec file `file`. A whole number is a `bigint`, as the spec writes it, so a runner binds it as an integer
 * where a store keeps integers apart from floats (Neo4j); see {@link valuesFor}.
 */
export function loadSpec(file: string): CypherSpec {
    return parse(fs.readFileSync(path.join(__dirname, file), 'utf8'), { intAsBigInt: true });
}

/** Whether `step` runs on `store`, by its name or a group it is in. */
export function runsOn(step: CypherStep, store: string): boolean {
    return (step.only === undefined || named(step.only, store)) && !named(step.except ?? [], store);
}

/** Whether `names` names `store`, or a group it is in. */
function named(names: string[], store: string): boolean {
    return names.some((it) => it === store || GROUPS[it]?.includes(store));
}

/** Whether the step at `index` (from 0) of `case` in `file` is skipped on `store`: see {@link SKIPPED}. */
export function skipped(file: string, cypherCase: CypherCase, index: number, store: string): boolean {
    const [, skip] = (SKIPPED[file]?.[cypherCase.name] ?? []).find(([steps]) => steps.includes(index + 1)) ?? [];
    if (!skip) {
        return false;
    }
    if (!skip.holds(cypherCase.steps[index])) {
        throw new Error(`${file}, ${cypherCase.name}, step ${index + 1} is skipped for ${skip.why}, and has none.`);
    }
    return skip.on === undefined || named(skip.on, store);
}

/** A statement as drivine4j's runner gives it, its indent and the blank lines around it taken off. */
export function trimIndent(text: string): string {
    const lines = text.split('\n');
    while (lines.length > 0 && lines[0].trim() === '') {
        lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
        lines.pop();
    }
    const indent = Math.min(...lines.filter((it) => it.trim() !== '').map((it) => it.length - it.trimStart().length));
    return lines.map((it) => it.substring(Math.min(indent, it.length))).join('\n');
}

/**
 * `value` with each `{$repeat: text, times: n}` in it written out, each `{$float: "NaN"}`, `{$float: "Infinity"}` and
 * `{$float: "-Infinity"}` the number it names, and each whole number given by `whole`.
 */
export function valuesFor(value: any, whole: (value: bigint) => any): any {
    if (typeof value === 'bigint') {
        return whole(value);
    }
    if (Array.isArray(value)) {
        return value.map((it) => valuesFor(it, whole));
    }
    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 2 && keys.includes('$repeat') && keys.includes('times')) {
            return String(value.$repeat).repeat(Number(value.times));
        }
        if (keys.length === 1 && keys[0] === '$float') {
            return Number(value.$float);
        }
        return Object.fromEntries(keys.map((key) => [key, valuesFor(value[key], whole)]));
    }
    return value;
}

/** The issue the step at `index` (from 0) of `case` in `file` is held for on `store`, if it is: see {@link HELD}. */
export function heldFor(
    file: string,
    cypherCase: CypherCase,
    index: number,
    store: string
): number | string | undefined {
    return holdOf(file, cypherCase, index, store)?.issue;
}

/** The hold on the step at `index` of `cypherCase` on `store`, where there is one. */
function holdOf(file: string, cypherCase: CypherCase, index: number, store: string): Hold | undefined {
    return (HELD[file]?.[cypherCase.name] ?? []).find(
        (hold) => named(hold.on, store) && (hold.steps === 'all' || hold.steps.includes(index + 1))
    );
}

/** A step that gives rows, or fails with a message, not as the spec says. */
class Mismatch extends Error {}

/**
 * Runs the step at `index` of `cypherCase`, of the spec file `file`, on `store`, and checks what it gives or how it
 * fails; a step held there ({@link HELD}) is checked to fail as it does until its port lands, by rows or a message
 * not as the spec says, or as the store fails, not as the runner crashes. `run` gives a step's rows, or fails as the
 * store fails.
 */
export async function check(
    file: string,
    cypherCase: CypherCase,
    index: number,
    store: string,
    run: (step: CypherStep) => Promise<any[]>
): Promise<void> {
    const hold = holdOf(file, cypherCase, index, store);
    const issue = hold?.issue;
    if (issue === undefined) {
        await checkStep(cypherCase, index, store, run);
        return;
    }
    let storeFailed = false;
    try {
        await checkStep(cypherCase, index, store, async (step) => {
            try {
                return await run(step);
            } catch (e) {
                storeFailed = true;
                throw e;
            }
        });
    } catch (e) {
        // Held, as the issue has it, if it fails as the spec says it does not or as the store
        // fails: anything else the runner throws is thrown on, so that a hold does not hide the runner's own crash.
        if (e instanceof Mismatch || storeFailed) {
            return;
        }
        throw e;
    }
    if (hold?.mayPass) {
        return;
    }
    throw new Error(
        `${file}, ${cypherCase.name}, step ${index + 1} is held on ${store} for ${issueName(issue)}, ` +
            'and passes: take it out of HELD.'
    );
}

async function checkStep(
    cypherCase: CypherCase,
    index: number,
    store: string,
    run: (step: CypherStep) => Promise<any[]>
): Promise<void> {
    const step = cypherCase.steps[index];
    const where = `${cypherCase.name}, step ${index + 1}, on ${store}: ${step.cypher.trim()}`;
    if (step.error !== undefined && step.error !== false) {
        await failure(step, where, run);
        return;
    }
    const rows = await run(step);
    if (step.rows === undefined) {
        return;
    }
    // A whole number past 2^53 is kept as the bigint it is, as a store gives it back (liberation-data/drivine#735), so
    // its digits are compared, not those of the nearest JavaScript number.
    const expected = canonical(valuesFor(step.rows, exactWhole), step, step.unordered ?? false);
    const actual = canonical(rows, step, step.unordered ?? false);
    const [e, a] = [JSON.stringify(expected, replacer), JSON.stringify(actual, replacer)];
    if (e !== a) {
        throw new Mismatch(`${where}\nExpected: ${e}\nReceived: ${a}`);
    }
}

/** Runs `step`, which fails, and checks it fails as it says. */
async function failure(step: CypherStep, where: string, run: (step: CypherStep) => Promise<any[]>): Promise<void> {
    let failed: Error | undefined;
    try {
        await run(step);
    } catch (e) {
        failed = e as Error;
    }
    if (!failed) {
        throw new Mismatch(`Expected a failure: ${where}`);
    }
    if (typeof step.error === 'string' && failed.message !== step.error) {
        throw new Mismatch(`Expected <${step.error}>, but was <${failed.message}>: ${where}`);
    }
    if (Array.isArray(step.error) && !step.error.includes(failed.message)) {
        throw new Mismatch(`Expected one of ${JSON.stringify(step.error)}, but was <${failed.message}>: ${where}`);
    }
}

/**
 * `value` in a form that compares as the step says: a map as its entries in order where key order counts, and by its
 * keys sorted where it does not; a list sorted where its order does not count. NaN and the infinities are their names,
 * which JSON would otherwise write as null.
 */
function canonical(value: any, step: CypherStep, sorted: boolean = step.unorderedLists ?? false): any {
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return { $float: String(value) };
    }
    if (Array.isArray(value)) {
        const items = value.map((it) => canonical(it, step));
        return sorted
            ? items.sort((a, b) => (JSON.stringify(a, replacer) < JSON.stringify(b, replacer) ? -1 : 1))
            : items;
    }
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
        const entries = Object.entries(value).map(([key, item]): [string, any] => [key, canonical(item, step)]);
        return step.keyOrder ? entries : Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return value === undefined ? null : value;
}

/** A spec's whole number as a store gives it back: a number where one holds it exactly, else the bigint itself. */
export function exactWhole(value: bigint): number | bigint {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

function replacer(_: string, value: any): any {
    return typeof value === 'bigint' ? value.toString() : value;
}

/** A hold's issue as GitHub names it. */
function issueName(issue: number | string): string {
    return typeof issue === 'number' ? `liberation-data/drivine#${issue}` : `liberation-data/${issue}`;
}

/** What marks a whole float of the spec's while its parameters are read: no key of the spec's begins so. */
const WHOLE_FLOAT = '\u0000wholeFloat';

/** `value` with each whole float in it, a number the spec wrote with a point (2.0), marked. */
function wholeFloatsMarked(value: any): any {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return { [WHOLE_FLOAT]: value };
    }
    if (Array.isArray(value)) {
        return value.map(wholeFloatsMarked);
    }
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wholeFloatsMarked(item)]));
    }
    return value;
}

/** `value` with each marked whole float a CypherFloat, bound as the float it is. */
function wholeFloats(value: any): any {
    if (Array.isArray(value)) {
        return value.map(wholeFloats);
    }
    if (value !== null && typeof value === 'object' && !(value instanceof CypherFloat)) {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0] === WHOLE_FLOAT) {
            return cypherFloat(value[WHOLE_FLOAT]);
        }
        return Object.fromEntries(keys.map((key) => [key, wholeFloats(value[key])]));
    }
    return value;
}

/**
 * A step's parameters as a SQL store takes them, every parameter bound as JSON. The spec's whole numbers are bigints, so
 * a number in it is a float: one that is whole (2.0) is bound as the float it is, which a JavaScript number alone can't
 * say, so `duration('P1D') / $z` with `z: 0.0` divides by a float zero and not an integer one.
 */
export function sqlParametersFor(parameters: Record<string, any>): Record<string, any> {
    return wholeFloats(valuesFor(wholeFloatsMarked(parameters), exactWhole));
}
