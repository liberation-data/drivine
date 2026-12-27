import { OracleGraph } from '@/backend/oracle';
import { OracleStoredFunctions } from '@/backend/oracle/OracleStoredFunctions';
import { storeStatements } from '@/backend/StoreStatements';
import { DrivineLogger } from '@/logger/DrivineLogger';

/** The module's statement that finds whether a session may call the functions of the compiler flag `flag`. */
const probe = (graph: string, flag: string): string => storeStatements('oracle', graph).storedFunctions!.probes[flag];

describe('The functions an Oracle graph is made with', () => {
    // Their texts are the shared module's, which store.yaml pins, so drivine4j, drivine-python and this library make
    // them byte for byte alike: this pins only that the graph makes the module's, by the names a statement calls.
    it("are the shared module's, each made by the graph's block where missing, not valid or of another version", () => {
        const graph = new OracleGraph('myGraph');
        const module = storeStatements('oracle', 'myGraph');
        expect(graph.functions).toEqual(module.functions);
        expect(graph.ensuring).toEqual(module.ensuring);
        for (const [name, version] of Object.entries(module.versions!)) {
            const making = graph.functions.find((it) => it.startsWith(`CREATE OR REPLACE FUNCTION ${name}(`));
            expect(making).toContain(`-- drivine:${version}`);
            expect(graph.ensuring).toContain(`o.object_name = '${name.toUpperCase()}'`);
        }
        expect([graph.nullsEqual, graph.era, graph.eraDate].every((it) => it in module.versions!)).toBe(true);
    });
});

/** A session whose checks of the function give `outcomes` in turn: rows, or the error node-oracledb throws with its number. */
function session(...outcomes: (number | 'found')[]): { execute: jest.Mock } {
    const execute = jest.fn();
    for (const outcome of outcomes) {
        if (outcome === 'found') {
            execute.mockResolvedValueOnce({ rows: [[1]] });
        } else {
            execute.mockRejectedValueOnce(Object.assign(new Error(`ORA-${outcome}`), { errorNum: outcome }));
        }
    }
    return { execute };
}

describe('Whether a session may call the graph function', () => {
    const clock = OracleStoredFunctions.clock;
    let now = 0;
    let graphs = 0;
    /** A graph of its own for each test: what a session found is remembered for the process. */
    const graph = (): string => `unit_${++graphs}_${Date.now()}`;

    beforeEach(() => {
        now = 1_000;
        OracleStoredFunctions.clock = () => now;
    });

    afterEach(() => {
        OracleStoredFunctions.clock = clock;
    });

    it('calls it once, and remembers a yes for the database, the user and the graph', async () => {
        const g = graph();
        const found = session('found');
        expect(await OracleStoredFunctions.nullsEqual(found, 'db|me', g)).toBe(true);
        expect(await OracleStoredFunctions.nullsEqual(found, 'db|me', g)).toBe(true);
        expect(found.execute).toHaveBeenCalledTimes(1);
        expect(found.execute).toHaveBeenCalledWith(probe(g, 'nullsEqualStored'));
        // Another user is asked of its own.
        const other = session(904);
        expect(await OracleStoredFunctions.nullsEqual(other, 'db|you', g)).toBe(false);
    });

    it.each([904, 942, 1031, 6575])('takes ORA-%i as missing', async (code) => {
        expect(await OracleStoredFunctions.nullsEqual(session(code), 'db|me', graph())).toBe(false);
    });

    it("takes any other failure as the statement's to report, and remembers nothing of it", async () => {
        const g = graph();
        await expect(OracleStoredFunctions.nullsEqual(session(20001), 'db|me', g)).rejects.toThrow('ORA-20001');
        await expect(OracleStoredFunctions.nullsEqual(session(3113), 'db|me', g)).rejects.toThrow('ORA-3113');
        expect(await OracleStoredFunctions.nullsEqual(session('found'), 'db|me', g)).toBe(true);
    });

    it('remembers a no for a minute, then asks again', async () => {
        const g = graph();
        // The flag's probe, then each function it gates alone (drivine-cypher-spec#624), to name the one missing.
        const asked = session(904, 904, 904, 'found');
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(false);
        now += OracleStoredFunctions.ABSENT_FOR_MS - 1;
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(false);
        expect(asked.execute).toHaveBeenCalledTimes(3);
        now += 1;
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(true);
        expect(asked.execute).toHaveBeenCalledTimes(4);
    });

    it('asks again at once once the graph is ensured, and of that graph only', async () => {
        const g = graph();
        const other = graph();
        const asked = session(904, 904, 904, 904, 904, 904, 'found');
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(false);
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', other)).toBe(false);
        await new OracleGraph(g).ensure({ execute: async () => Promise.resolve(undefined) });
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', other)).toBe(false);
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(true);
        expect(asked.execute).toHaveBeenCalledTimes(7);
    });

    it('warns once for the graph', async () => {
        const g = graph();
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const asked = session(904, 904, 'found', 904, 904, 'found');
            await OracleStoredFunctions.nullsEqual(asked, 'db|me', g);
            now += OracleStoredFunctions.ABSENT_FOR_MS;
            await OracleStoredFunctions.nullsEqual(asked, 'db|me', g);
            expect(asked.execute).toHaveBeenCalledTimes(6);
            const warnings = warned.mock.calls.filter(([text]) =>
                String(text).includes(`has no function ${g}_nulls_equal`)
            );
            expect(warnings).toHaveLength(1);
        } finally {
            warned.mockRestore();
        }
    });

    it('asks of both era functions in one call, apart from nulls_equal, and warns once for them', async () => {
        // A store ensured before liberation-data/drivine#609 has nulls_equal and not the era functions.
        const g = graph();
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const asked = session('found', 904, 904);
            expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(true);
            expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(false);
            expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(2);
            expect(asked.execute).toHaveBeenLastCalledWith(probe(g, 'eraStored'));
            expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(true);
            now += OracleStoredFunctions.ABSENT_FOR_MS;
            expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(3);
            const warnings = warned.mock.calls.map(([text]) => String(text));
            expect(
                warnings.filter((it) => it.includes(`has no function ${g}_era, ${g}_era_date and ${g}_temporal_key`))
            ).toHaveLength(1);
            expect(warnings.filter((it) => it.includes(`${g}_nulls_equal`))).toHaveLength(0);
        } finally {
            warned.mockRestore();
        }
    });

    it("names the functions of temporal arithmetic's flag that fail alone, and the arithmetic one where none does", async () => {
        // A store an earlier version made has the arithmetic function and not the list's text one
        // (drivine-cypher-spec#346), nor the key's text one it calls (#966): the probe calls all three, then each alone,
        // in the module's order: the arithmetic, the key's text, the list's text.
        const g = graph();
        expect(Object.keys(storeStatements('oracle', g).storedFunctions!.functions!.temporalArithmeticStored)).toEqual([
            `${g}_temporal_arith`,
            `${g}_key_text`,
            `${g}_list_text`
        ]);
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const asked = session(904, 'found', 904, 904, 942, 'found', 'found', 'found');
            expect(await OracleStoredFunctions.temporalArithmetic(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(4);
            expect(OracleStoredFunctions.temporalArithmeticMissing('db|me', g)).toEqual([
                `${g}_key_text`,
                `${g}_list_text`
            ]);
            expect(warned).toHaveBeenCalledWith(
                expect.stringContaining(`has no function ${g}_key_text and ${g}_list_text, which`)
            );
            // Asked again, the probe fails and none alone does: the arithmetic function is named, not the last found.
            now += OracleStoredFunctions.ABSENT_FOR_MS;
            expect(await OracleStoredFunctions.temporalArithmetic(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(8);
            expect(OracleStoredFunctions.temporalArithmeticMissing('db|me', g)).toEqual([`${g}_temporal_arith`]);
        } finally {
            warned.mockRestore();
        }
    });

    it("names the function of nulls_equal's flag that fails alone, the text's float on a store an earlier version made", async () => {
        // A store ensured before drivine-cypher-spec#624 has nulls_equal and not the text's float, which the same flag
        // gates: the probe calls both, then each alone.
        const g = graph();
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const asked = session(904, 'found', 904);
            expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(3);
            expect(asked.execute).toHaveBeenLastCalledWith(
                storeStatements('oracle', g).storedFunctions!.functions!.nullsEqualStored[`${g}_text_float`]
            );
            expect(OracleStoredFunctions.nullsEqualMissing('db|me', g)).toEqual([`${g}_text_float`]);
            expect(warned).toHaveBeenCalledWith(expect.stringContaining(`has no function ${g}_text_float, which`));
            expect(warned).toHaveBeenCalledWith(expect.stringContaining('toFloat()'));
        } finally {
            warned.mockRestore();
        }
    });

    it('remembers a yes for the era functions apart from a no for nulls_equal, and asks again of them once ensured', async () => {
        const g = graph();
        const asked = session(904, 904, 904, 904, 'found', 'found');
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(false);
        expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(false);
        await new OracleGraph(g).ensure({ execute: async () => Promise.resolve(undefined) });
        expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(true);
        expect(await OracleStoredFunctions.nullsEqual(asked, 'db|me', g)).toBe(true);
        expect(await OracleStoredFunctions.era(asked, 'db|me', g)).toBe(true);
        expect(asked.execute).toHaveBeenCalledTimes(6);
    });
});

describe("Whether a session may call the graph's functions of casing (drivine-cypher-spec#919)", () => {
    let graphs = 0;
    const graph = (): string => `casing_${++graphs}_${Date.now()}`;

    it("asks by the module's probe of casingStored, which calls each of the four, and remembers a yes", async () => {
        const g = graph();
        const probed = probe(g, 'casingStored');
        for (const name of [`${g}_lower`, `${g}_lower_short`, `${g}_upper`, `${g}_upper_short`]) {
            expect(probed).toContain(`${name}(`);
        }
        const found = session('found');
        expect(await OracleStoredFunctions.casing(found, 'db|me', g)).toBe(true);
        expect(await OracleStoredFunctions.casing(found, 'db|me', g)).toBe(true);
        expect(found.execute).toHaveBeenCalledTimes(1);
        expect(found.execute).toHaveBeenCalledWith(probed);
    });

    it.each([904, 942, 1031, 6575])('takes ORA-%i as having none', async (code) => {
        expect(await OracleStoredFunctions.casing(session(code), 'db|me', graph())).toBe(false);
    });

    it('warns once of a store without them, by their names', async () => {
        const g = graph();
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const asked = session(904, 904);
            expect(await OracleStoredFunctions.casing(asked, 'db|me', g)).toBe(false);
            expect(await OracleStoredFunctions.casing(session(904), 'db|you', g)).toBe(false);
            expect(await OracleStoredFunctions.casing(asked, 'db|me', g)).toBe(false);
            expect(asked.execute).toHaveBeenCalledTimes(1);
            const warnings = warned.mock.calls.map(([text]) => String(text)).filter((it) => it.includes(`${g}_lower`));
            // Once for each session's user, as every function's warning is.
            expect(warnings).toHaveLength(2);
            expect(warnings[0]).toContain(
                `has no function ${g}_lower, ${g}_lower_short, ${g}_upper or ${g}_upper_short, which the graph is made with`
            );
            expect(warnings[0]).toContain('toLower() and toUpper() write the casing out');
        } finally {
            warned.mockRestore();
        }
    });
});
