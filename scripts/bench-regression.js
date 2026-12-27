/**
 * Whether the shared Cypher compiler's warm compile, or a store's first compile, has regressed since the last nightly
 * that passed: nightly.yml runs this on master each night. See #685.
 *
 *     node scripts/bench-regression.js <the last nightly's numbers, compiler-bench.json> <tonight's, to write>
 *
 * It runs the bench (scripts/bench-compiler.js, which needs `npm run build`) and compares each store's warm median and
 * first compile (MEASURES) with the last nightly's. It fails (exits 1) when one rose by more than half (LIMIT), and
 * only when one still has after one more run of the bench: a shared runner is noisy, and a second run filters most of
 * it. Without the last nightly's numbers (the first night, or theirs have expired), it records tonight's and passes; a
 * measure the last nightly's numbers haven't, such as the first compile before the bench timed it apart from the load,
 * is recorded and not compared that night. The bench's own budget, the load, fails it too, as it fails the bench. It
 * writes the numbers of the run it judged by to the second file, which nightly.yml uploads for the next night, and
 * appends what it found to $GITHUB_STEP_SUMMARY on GitHub Actions.
 *
 * There are no absolute ceilings for the warm compile or the first compile: shared runners differ too much from run to
 * run. A regression it fails on is compared with again each night until a nightly passes, and a nightly that passes is
 * the next baseline. The summary says when the compiler's version, the machine or the CPU differs from the numbers
 * compared with. A slowdown that is accepted is recorded as the baseline by running the nightly by hand with
 * `record-bench`, which gives this no file of the last nightly's, so it keeps no numbers of another CPU either: each
 * other CPU records its own on its next night.
 *
 * It compares like with like: numbers of one CPU (`cpuOf`) only with numbers of the same CPU. GitHub's runners are of
 * several kinds, and one kind is slower than another by itself, by more than LIMIT on a first compile, which a rerun on
 * it doesn't filter out. So the file it writes keeps, beside tonight's numbers, the last numbers that passed of each other
 * CPU (`others`), and a night is compared with the last nightly's numbers of its own CPU. A night on a CPU none of them
 * is of compares nothing: it says so, with a warning, and records its numbers for the next night on that CPU.
 */
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// How far a store's measure may rise over the last nightly's: by half.
const LIMIT = 1.5;
// The measures compared, each a store's number in the bench's JSON, with what the summary calls it.
const MEASURES = { warmMedianMs: 'warm median', firstCompileMs: 'first compile' };

/**
 * The CPU `numbers` were taken on, its model and how many: what is compared like with like. The bench writes it as
 * `cpu`; numbers from before it did have it only in `machine`, after the kernel's release, which changes far more often.
 */
function cpuOf(numbers) {
    return numbers.cpu ?? numbers.machine?.match(/, ([^,]+ x\d+), \d+ GiB$/)?.[1] ?? numbers.machine;
}

/** The last numbers that passed on each CPU, by CPU, in the last nightly's file: its own and its `others`. */
function byCpu(baseline) {
    if (baseline === undefined) return {};
    const { others, ...own } = baseline;
    return { ...(others ?? {}), [cpuOf(own)]: own };
}

/** The file to write for the next night: `numbers`, with the last nightly's numbers of every other CPU. */
function recorded(baseline, numbers) {
    const cpu = cpuOf(numbers);
    const others = Object.fromEntries(Object.entries(byCpu(baseline)).filter(([it]) => it !== cpu));
    return Object.keys(others).length === 0 ? numbers : { ...numbers, others };
}

/**
 * A store's `measure` in the last nightly's numbers, or undefined when they haven't it. Before the bench timed the
 * first compile apart from the load (`loadMs`), its `firstCompileMs` was of the spec's statement, another measure, so
 * it is no baseline for tonight's.
 */
function before(baseline, store, measure) {
    const numbers = baseline.stores[store];
    if (numbers === undefined || (measure === 'firstCompileMs' && numbers.loadMs === undefined)) return undefined;
    return numbers[measure];
}

/**
 * Each store's measure in `current` that is over LIMIT times `baseline`'s, with both and their ratio. A measure
 * `baseline` hasn't is left out.
 */
function regressions(baseline, current) {
    return Object.entries(current.stores)
        .flatMap(([store, it]) =>
            Object.keys(MEASURES).map((measure) => {
                const was = before(baseline, store, measure);
                return was === undefined
                    ? undefined
                    : { store, measure, before: was, after: it[measure], ratio: it[measure] / was };
            })
        )
        .filter((it) => it !== undefined && it.ratio > LIMIT);
}

/**
 * The verdict on the bench, whose run `bench` gives the numbers of, against the last nightly's file `baseline`
 * (undefined without one): `no-baseline`, `other-cpu` (it has no numbers of tonight's CPU), `pass`, `pass-on-rerun` or
 * `fail`, with the numbers it was reached on, the numbers they were compared with (`against`), and the runs' regressions.
 */
function judge(baseline, bench) {
    const first = bench();
    if (baseline === undefined) {
        return { outcome: 'no-baseline', numbers: first, runs: [] };
    }
    const against = byCpu(baseline)[cpuOf(first)];
    if (against === undefined) {
        return { outcome: 'other-cpu', numbers: first, runs: [] };
    }
    const found = regressions(against, first);
    if (found.length === 0) {
        return { outcome: 'pass', numbers: first, against, runs: [found] };
    }
    const second = bench();
    const again = regressions(against, second);
    return { outcome: again.length === 0 ? 'pass-on-rerun' : 'fail', numbers: second, against, runs: [found, again] };
}

const ms = (value) => value.toFixed(3);

/** What the verdict says, as Markdown. */
function summary(baseline, verdict) {
    const lines = ['### The warm and first compile against the last nightly', ''];
    if (verdict.outcome === 'no-baseline') {
        lines.push(
            'There are no numbers of a nightly to compare with (none left any, or the run is by hand with record-bench),' +
                " so tonight's are recorded, and nothing is compared."
        );
        return lines.join('\n');
    }
    if (verdict.outcome === 'other-cpu') {
        lines.push(
            `**Not compared:** the last nightly ran on a ${cpuOf(baseline)}, and tonight's on a ${cpuOf(
                verdict.numbers
            )}, of which no nightly's numbers are kept. One kind of runner is slower than another by itself, so tonight's` +
                ` are recorded for the next night on a ${cpuOf(verdict.numbers)}, and nothing is compared.`
        );
        return lines.join('\n');
    }
    const against = verdict.against;
    if (cpuOf(baseline) !== cpuOf(verdict.numbers)) {
        lines.push(
            `The last nightly ran on a ${cpuOf(baseline)}, and tonight's on a ${cpuOf(
                verdict.numbers
            )}: tonight's are compared with the last nightly's numbers on a ${cpuOf(verdict.numbers)}.`,
            ''
        );
    }
    if (against.compiler?.version !== verdict.numbers.compiler?.version) {
        lines.push(
            `The compiler is ${verdict.numbers.compiler?.version} tonight, and was ${against.compiler?.version}.`,
            ''
        );
    }
    if (against.machine !== verdict.numbers.machine) {
        lines.push(`The machine is ${verdict.numbers.machine} tonight, and was ${against.machine}.`, '');
    }
    const header = ['Store', 'Measure', 'Last nightly, ms', 'Tonight, ms', 'Rise'];
    // The stores each measure has no number of the last nightly's for, by what the summary calls it.
    const unmatched = new Map();
    const rows = Object.entries(verdict.numbers.stores).flatMap(([store, it]) =>
        Object.entries(MEASURES).map(([measure, called]) => {
            const was = before(against, store, measure);
            if (was === undefined) {
                unmatched.set(called, [...(unmatched.get(called) ?? []), store]);
                return [store, called, 'none', ms(it[measure]), ''];
            }
            return [store, called, ms(was), ms(it[measure]), `${(it[measure] / was).toFixed(2)}x`];
        })
    );
    lines.push(...[header, header.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`), '');
    if (unmatched.size > 0) {
        const missing = [...unmatched].map(([called, stores]) => `${called} on ${stores.join(', ')}`).join(', and no ');
        lines.push(`The last nightly's numbers have no ${missing}, so tonight's are recorded, and not compared.`, '');
    }
    const named = (found) =>
        found.map((it) => `${it.store}'s ${MEASURES[it.measure]} (${it.ratio.toFixed(2)}x)`).join(', ');
    if (verdict.outcome === 'pass') {
        lines.push(`Every measure compared is within ${LIMIT}x of the last nightly's.`);
    } else if (verdict.outcome === 'pass-on-rerun') {
        lines.push(
            `The first run was over ${LIMIT}x on ${named(
                verdict.runs[0]
            )}, and a second run, above, was within it: noise.`
        );
    } else {
        lines.push(`**Regressed:** over ${LIMIT}x of the last nightly's, in two runs: ${named(verdict.runs[1])}.`);
    }
    return lines.join('\n');
}

/** A run of the bench, its numbers read from the JSON it writes. */
function runBench() {
    const into = fs.mkdtempSync(path.join(os.tmpdir(), 'drivine-bench-'));
    try {
        const file = path.join(into, 'compiler-bench.json');
        const result = childProcess.spawnSync(
            process.execPath,
            [path.join(__dirname, 'bench-compiler.js'), '--json', file],
            { stdio: 'inherit' }
        );
        if (result.status !== 0) {
            throw new Error(`The bench failed (exit ${result.status ?? result.signal}).`);
        }
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } finally {
        fs.rmSync(into, { recursive: true, force: true });
    }
}

function main() {
    const [, , baselineFile, outFile] = process.argv;
    if (!baselineFile || !outFile) {
        throw new Error('Usage: node scripts/bench-regression.js <last nightly.json> <tonight.json>');
    }
    const baseline = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : undefined;
    const verdict = judge(baseline, runBench);
    fs.writeFileSync(outFile, `${JSON.stringify(recorded(baseline, verdict.numbers), null, 4)}\n`);
    const text = summary(baseline, verdict);
    console.log(`\n${text}`);
    if (verdict.outcome === 'other-cpu') {
        console.log(
            `::warning title=Compiler bench not compared::No nightly's numbers are of a ${cpuOf(verdict.numbers)}.`
        );
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${text}\n`);
    }
    if (verdict.outcome === 'fail') process.exitCode = 1;
}

module.exports = { LIMIT, MEASURES, cpuOf, regressions, judge, recorded, summary };

if (require.main === module) {
    main();
}
