import neo4j from 'neo4j-driver';
import { DrivineError } from '@/DrivineError';
import { DrivineLogger } from '@/logger/DrivineLogger';
import {
    cypherCompilerModule,
    parametersJson,
    SharedCypherCompiler,
    SharedStore,
    useCypherCompiler
} from '@/cypher/SharedCypherCompiler';
import { CypherFloat, cypherFloat } from '@liberation-data/drivine';
import { withFloatsAsNumbers } from '@/cypher/CypherFloat';
import { Neo4jSpecCompiler } from '@/connection/neo4j/Neo4jSpecCompiler';
import { FalkorDbParameterCoercer } from '@/connection/falkordb/FalkorDbParameterCoercer';
import { QuerySpecification } from '@/query/QuerySpecification';
import { CompiledCypher } from '@/cypher/CompiledCypher';

const STORES: SharedStore[] = ['postgres', 'oracle', 'sqlite'];

/**
 * A stand-in for a `Temporal` value of `tag` (`Temporal.PlainDate`), its `toString()` `text` and its `fields`: Drivine
 * runs on Node 22, which has no `Temporal`, and tells one by its `Symbol.toStringTag`.
 */
function temporalLike(tag: string, text: string, fields: Record<string, any> = {}): object {
    return { ...fields, [Symbol.toStringTag]: tag, toString: () => text };
}

/**
 * A statement's parameters as the shared compiler reads them: tagged JSON that keeps the kinds plain JSON loses, so a
 * value the Neo4j driver would send is bound as it sends it (once `jsonText`, beside Drivine's own compiler).
 */
describe('parametersJson', () => {
    it("writes the whole number the Neo4j driver's Integer holds, and a bigint, as digits, in a list or a map too", () => {
        expect(
            parametersJson({ a: [neo4j.int(1), { b: neo4j.int('9007199254740993') }], c: BigInt(2) ** BigInt(70) })
        ).toEqual('{"a":[1,{"b":9007199254740993}],"c":1180591620717411303424}');
    });

    it("writes the base64 text of a Buffer and of an Int8Array, the Neo4j driver's bytes, as bytes", () => {
        expect(parametersJson({ b: Buffer.from([1, 2, 255]), i: new Int8Array([0, 1, 2, -1]).subarray(1) })).toEqual(
            '{"b":{"$bytes":"AQL/"},"i":{"$bytes":"AQL/"}}'
        );
    });

    it('writes the list of the items of a Set or a Map, as the Neo4j driver sends them', () => {
        expect(parametersJson({ s: new Set([1, 'a']), m: new Map([['a', 1]]), ids: new Set([neo4j.int(2)]) })).toEqual(
            '{"s":[1,"a"],"m":[["a",1]],"ids":[2]}'
        );
    });

    it('wraps a map with a key that starts with $, so no map a caller binds is read as a tag, and leaves out an undefined key', () => {
        expect(parametersJson({ k: { $k: 1, u: undefined }, $numberDouble: '2' })).toEqual(
            '{"$map":{"k":{"$map":{"$k":1}},"$numberDouble":"2"}}'
        );
    });

    it("writes a whole JavaScript number past a whole number's range, NaN and the infinities as floats", () => {
        // The Neo4j driver sends 1e20 as a float (liberation-data/drivine#378).
        expect(parametersJson({ min: -(2 ** 63), max: 2 ** 63 })).toEqual(
            '{"min":-9223372036854775808,"max":{"$float":"9223372036854776000"}}'
        );
        expect(parametersJson({ x: 1e20, n: NaN, i: -Infinity, y: 2.5, w: 3, z: -0 })).toEqual(
            '{"x":{"$float":"100000000000000000000"},"n":{"$float":"NaN"},"i":{"$float":"-Infinity"},"y":2.5,"w":3,"z":0}'
        );
    });

    it('writes a Date as the moment Drivine binds it, and an invalid one as null', () => {
        expect(parametersJson({ d: new Date(0), x: new Date(NaN) })).toEqual(
            '{"d":{"$temporal":"DATE_TIME","text":"1970-01-01T00:00:00.000Z"},"x":null}'
        );
    });

    it("writes each of the Neo4j driver's temporal values as its kind and its text, in a list or a map too (#767)", () => {
        const {
            Date: DriverDate,
            DateTime,
            Duration,
            LocalDateTime,
            LocalTime,
            Time
        }: typeof neo4j.types = neo4j.types;
        expect(
            JSON.parse(
                parametersJson({
                    d: new DriverDate(2024, 1, 15),
                    t: new Time(10, 0, 0, 0, 0),
                    lt: new LocalTime(10, 0, 0, 5),
                    ldt: new LocalDateTime(2024, 1, 15, 10, 0, 0, 0),
                    dt: new DateTime(2024, 1, 15, 10, 0, 0, 0, 3600),
                    l: [new Duration(14, 3, 3600, 5)],
                    m: { zoned: new DateTime(2024, 1, 15, 10, 0, 0, 0, 3600, 'Europe/Paris') }
                })
            )
        ).toEqual({
            d: { $temporal: 'DATE', text: '2024-01-15' },
            t: { $temporal: 'TIME', text: '10:00:00Z' },
            lt: { $temporal: 'LOCAL_TIME', text: '10:00:00.000000005' },
            ldt: { $temporal: 'LOCAL_DATE_TIME', text: '2024-01-15T10:00:00' },
            dt: { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00+01:00' },
            l: [{ $temporal: 'DURATION', text: 'P14M3DT3600.000000005S' }],
            // The store holds a datetime's offset, not its named zone.
            m: { zoned: { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00+01:00' } }
        });
    });

    it('refuses a datetime in a named zone with no offset by name, as its offset is not known (#767)', () => {
        const zoneOnly = new neo4j.types.DateTime(2024, 1, 15, 10, 0, 0, 0, undefined, 'Europe/Paris');
        expect(() => parametersJson({ t: zoneOnly })).toThrow(
            new DrivineError(
                "A datetime parameter in a named zone with no offset (2024-01-15T10:00:00[Europe/Paris]) can't be bound on a SQL store, which holds a datetime's offset, not its zone: give its offset too."
            )
        );
    });

    it('writes a datetime in a zone that is an offset, with no offset of its own, at that offset (#767)', () => {
        const offsetZone = new neo4j.types.DateTime(2024, 1, 15, 10, 0, 0, 0, undefined, '+01:00');
        expect(JSON.parse(parametersJson({ t: offsetZone }))).toEqual({
            t: { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00+01:00' }
        });
    });

    it('writes each Temporal value as its kind and its text, told by its Symbol.toStringTag (#767)', () => {
        const values = Object.fromEntries(
            [
                ['Temporal.PlainDate', '2024-01-15'],
                ['Temporal.PlainTime', '10:00:00'],
                ['Temporal.PlainDateTime', '2024-01-15T10:00:00'],
                ['Temporal.ZonedDateTime', '2024-01-15T10:00:00+01:00[Europe/Paris]'],
                ['Temporal.Instant', '2024-01-15T10:00:00Z'],
                ['Temporal.Duration', 'P1Y2M3DT1H']
            ].map(([tag, text]) => [tag, temporalLike(tag, text)])
        );
        values['Temporal.ZonedDateTime'] = temporalLike('Temporal.ZonedDateTime', '', {
            toPlainDateTime: () => '2024-01-15T10:00:00',
            offset: '+01:00'
        });
        expect(JSON.parse(parametersJson(values))).toEqual({
            'Temporal.PlainDate': { $temporal: 'DATE', text: '2024-01-15' },
            'Temporal.PlainTime': { $temporal: 'LOCAL_TIME', text: '10:00:00' },
            'Temporal.PlainDateTime': { $temporal: 'LOCAL_DATE_TIME', text: '2024-01-15T10:00:00' },
            'Temporal.ZonedDateTime': { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00+01:00' },
            'Temporal.Instant': { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00Z' },
            'Temporal.Duration': { $temporal: 'DURATION', text: 'P1Y2M3DT1H' }
        });
    });

    it('refuses a ZonedDateTime at an offset with seconds, which its toString() rounds to the minute (#767)', () => {
        // Temporal.ZonedDateTime.from('1971-01-01T00:00[Africa/Monrovia]'), whose toString() is …-00:45[Africa/Monrovia].
        const monrovia = temporalLike('Temporal.ZonedDateTime', '1971-01-01T00:00:00-00:45[Africa/Monrovia]', {
            toPlainDateTime: () => '1971-01-01T00:00:00',
            offset: '-00:44:30'
        });
        // Not rounded to -00:45, a moment 30 s off, and refused by name, as the store holds an offset to the minute (the
        // module refuses its tag too since 0.51.0, where it bound it as a text before: drivine-cypher-spec#357).
        expect(() => parametersJson({ t: monrovia })).toThrow(
            new DrivineError(
                "A temporal parameter at an offset with seconds (1971-01-01T00:00:00-00:44:30) can't be bound on a SQL store, which holds an offset to the minute."
            )
        );
        expect(() => parametersJson({ t: new neo4j.types.Time(10, 0, 0, 0, 3601) })).toThrow(/offset with seconds/);
        // The driver's datetime in that zone, its zone dropped first: refused for its offset, not as one with none.
        const driverMonrovia = new neo4j.types.DateTime(1971, 1, 1, 0, 0, 0, 0, -2670, 'Africa/Monrovia');
        expect(() => parametersJson({ t: driverMonrovia })).toThrow(
            /offset with seconds \(1971-01-01T00:00:00-00:44:30\)/
        );
        expect(JSON.parse(parametersJson({ t: new neo4j.types.Time(10, 0, 0, 0, -3600) }))).toEqual({
            t: { $temporal: 'TIME', text: '10:00:00-01:00' }
        });
    });

    it('writes a Temporal value of another calendar in the ISO one, as the store keeps no other (#767)', () => {
        // Temporal.PlainDate.from('2024-01-15').withCalendar('hebrew'), and a ZonedDateTime in the japanese calendar.
        const hebrew = temporalLike('Temporal.PlainDate', '2024-01-15[u-ca=hebrew]', {
            withCalendar: () => temporalLike('Temporal.PlainDate', '2024-01-15')
        });
        const japanese = temporalLike('Temporal.ZonedDateTime', '', {
            toPlainDateTime: () => '2024-01-15T10:00:00[u-ca=japanese]',
            offset: '+01:00',
            withCalendar: () =>
                temporalLike('Temporal.ZonedDateTime', '', {
                    toPlainDateTime: () => '2024-01-15T10:00:00',
                    offset: '+01:00'
                })
        });
        expect(JSON.parse(parametersJson({ hebrew, japanese }))).toEqual({
            hebrew: { $temporal: 'DATE', text: '2024-01-15' },
            japanese: { $temporal: 'DATE_TIME', text: '2024-01-15T10:00:00+01:00' }
        });
    });

    it('writes a year before 1 with the four digits the module reads, and one past 9999 with its six (#767)', () => {
        expect(
            JSON.parse(
                parametersJson({
                    d: new neo4j.types.Date(-5, 1, 15),
                    dt: new neo4j.types.DateTime(-44, 3, 15, 10, 0, 0, 0, 0),
                    far: new neo4j.types.Date(-12345, 1, 1),
                    late: new neo4j.types.Date(20000, 1, 1),
                    plain: temporalLike('Temporal.PlainDate', '-000005-01-15')
                })
            )
        ).toEqual({
            d: { $temporal: 'DATE', text: '-0005-01-15' },
            dt: { $temporal: 'DATE_TIME', text: '-0044-03-15T10:00:00Z' },
            far: { $temporal: 'DATE', text: '-012345-01-01' },
            late: { $temporal: 'DATE', text: '+020000-01-01' },
            plain: { $temporal: 'DATE', text: '-0005-01-15' }
        });
    });

    it('writes a CypherFloat as a float, whole or not, in a list or a map too', () => {
        expect(parametersJson({ f: cypherFloat(5), l: [cypherFloat(2.5), 3], m: { k: cypherFloat(-0) } })).toEqual(
            '{"f":{"$float":"5"},"l":[{"$float":"2.5"},3],"m":{"k":{"$float":"-0"}}}'
        );
    });
});

describe('cypherFloat', () => {
    it('is exported from the package, and writes its value as the JVM writes a double', () => {
        expect(cypherFloat(5)).toBeInstanceOf(CypherFloat);
        expect([5, 2.5, 1e20, 1e21, 1.2e-4, -0, NaN, -Infinity].map((it) => String(cypherFloat(it)))).toEqual([
            '5.0',
            '2.5',
            '1.0E20',
            '1.0E21',
            '1.2E-4',
            '-0.0',
            'NaN',
            '-Infinity'
        ]);
    });

    it('binds a whole float on a SQL store as one, where a JavaScript number binds a whole number', () => {
        const compiled = (f: any) =>
            new SharedCypherCompiler('postgres', { name: 'g' }).compile('RETURN toString($f)', { f });
        expect(compiled(cypherFloat(5)).parameters).toEqual({ _cy_f: '5.0' });
        expect(compiled(5).parameters).toEqual({ _cy_f: '5' });
        const sqlite = new SharedCypherCompiler('sqlite', { name: 'g' }).compile('RETURN $f', { f: cypherFloat(-0) });
        expect(sqlite.parameters).toEqual({ _cy_f: '-0.0' });
    });

    it('is given to a graph engine as the number it holds, at any depth, and nothing else is changed', () => {
        const at = new Date(0);
        expect(
            withFloatsAsNumbers({
                f: cypherFloat(5),
                l: [cypherFloat(1), 'x'],
                m: { k: cypherFloat(2) },
                at,
                i: neo4j.int(3)
            })
        ).toEqual({
            f: 5,
            l: [1, 'x'],
            m: { k: 2 },
            at,
            i: neo4j.int(3)
        });
        const spec = new QuerySpecification({ text: 'RETURN $f', language: 'CYPHER' }).bind({ f: cypherFloat(5) });
        expect(new Neo4jSpecCompiler(spec).formattedParams()).toEqual({ f: 5 });
        const positional = new QuerySpecification({ text: 'RETURN $1', language: 'CYPHER' }).bind([cypherFloat(5)]);
        expect(new Neo4jSpecCompiler(positional).formattedParams()).toEqual({ 1: 5 });
        expect(new FalkorDbParameterCoercer().coerce({ f: cypherFloat(5), l: [cypherFloat(2.5)] })).toEqual({
            f: 5,
            l: [2.5]
        });
    });
});

describe('A Temporal parameter on Neo4j', () => {
    it("is given to the driver as the driver's value of its kind, at any depth, where the driver wrote an empty map (#767)", () => {
        const time = { hour: 10, minute: 30, second: 0, millisecond: 1, microsecond: 2, nanosecond: 3 };
        const zoned = temporalLike('Temporal.ZonedDateTime', '', {
            ...{ year: 2024, month: 1, day: 15 },
            ...time,
            offsetNanoseconds: 3600e9,
            timeZoneId: 'Europe/Paris'
        });
        const spec = new QuerySpecification({ text: 'RETURN $p', language: 'CYPHER' }).bind({
            date: temporalLike('Temporal.PlainDate', '', { year: 2024, month: 1, day: 15 }),
            l: [temporalLike('Temporal.PlainTime', '', time)],
            m: {
                at: temporalLike('Temporal.PlainDateTime', '', { year: 2024, month: 1, day: 15, ...time }),
                zoned,
                instant: temporalLike('Temporal.Instant', '', {
                    toZonedDateTimeISO: () => ({ ...zoned, offsetNanoseconds: 0 })
                }),
                d: temporalLike('Temporal.Duration', '', {
                    ...{ years: 1, months: 2, weeks: 1, days: 3, hours: 1, minutes: 2, seconds: 3 },
                    ...{ milliseconds: 4, microseconds: 5, nanoseconds: 6 }
                })
            },
            n: 1
        });
        const params = new Neo4jSpecCompiler(spec).formattedParams();
        expect(params.date.toString()).toEqual('2024-01-15');
        expect(params.l[0].toString()).toEqual('10:30:00.001002003');
        expect(params.m.at.toString()).toEqual('2024-01-15T10:30:00.001002003');
        expect(params.m.zoned.toString()).toEqual('2024-01-15T10:30:00.001002003+01:00[Europe/Paris]');
        expect(params.m.instant.toString()).toEqual('2024-01-15T10:30:00.001002003Z');
        expect(params.m.d.toString()).toEqual('P14M10DT3723.004005006S');
        expect(params.n).toEqual(1);
    });

    it('is a duration of exact nanoseconds past 2^53, and of a negative one (#767)', () => {
        const duration = (fields: Record<string, number>) =>
            temporalLike('Temporal.Duration', '', {
                ...{ years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0 },
                ...{ milliseconds: 0, microseconds: 0, nanoseconds: 0 },
                ...fields
            });
        const spec = new QuerySpecification({ text: 'RETURN $p', language: 'CYPHER' }).bind({
            long: duration({ milliseconds: 1e10, nanoseconds: 1 }),
            // 1e22 nanoseconds, past the 2^63 of the driver's Integer.
            longer: duration({ milliseconds: 1e16, nanoseconds: 1 }),
            negative: duration({ months: -2, days: -3, hours: -1, milliseconds: -5 })
        });
        const params = new Neo4jSpecCompiler(spec).formattedParams();
        expect(params.long.toString()).toEqual('P0M0DT10000000.000000001S');
        expect(params.longer.toString()).toEqual('P0M0DT10000000000000.000000001S');
        expect(params.negative.toString()).toEqual('P-2M-3DT-3600.005000000S');
    });

    it('is a date of another calendar read in the ISO one, as Neo4j keeps no other (#767)', () => {
        // Temporal.PlainDate.from('2024-01-15').withCalendar('hebrew'), whose year is 5784.
        const hebrew = temporalLike('Temporal.PlainDate', '', {
            ...{ year: 5784, month: 5, day: 5 },
            withCalendar: () => temporalLike('Temporal.PlainDate', '', { year: 2024, month: 1, day: 15 })
        });
        const spec = new QuerySpecification({ text: 'RETURN $p', language: 'CYPHER' }).bind({ hebrew });
        expect(new Neo4jSpecCompiler(spec).formattedParams().hebrew.toString()).toEqual('2024-01-15');
    });

    it("leaves a map with a withCalendar of its own as it is, and doesn't call it (#767)", () => {
        const withCalendar = jest.fn(() => {
            throw new Error('not a Temporal value');
        });
        const spec = new QuerySpecification({ text: 'RETURN $p', language: 'CYPHER' }).bind({ m: { withCalendar } });
        expect(new Neo4jSpecCompiler(spec).formattedParams().m.withCalendar).toBe(withCalendar);
        expect(withCalendar).not.toHaveBeenCalled();
    });

    it('is the driver value of its kind among positional parameters too (#767)', () => {
        const date = temporalLike('Temporal.PlainDate', '', { year: 2024, month: 1, day: 15 });
        const spec = new QuerySpecification({ text: 'RETURN $1', language: 'CYPHER' }).bind([date, [date]]);
        const params = new Neo4jSpecCompiler(spec).formattedParams();
        expect([params[1].toString(), params[2][0].toString()]).toEqual(['2024-01-15', '2024-01-15']);
    });

    it("leaves the driver's own temporal value and another class's value as they are (#767)", () => {
        class Money {
            constructor(readonly cents: number) {}
        }
        const values = { date: new neo4j.types.Date(2024, 1, 15), money: new Money(5) };
        const spec = new QuerySpecification({ text: 'RETURN $p', language: 'CYPHER' }).bind({
            ...values,
            l: [values.date]
        });
        const params = new Neo4jSpecCompiler(spec).formattedParams();
        for (const [key, value] of Object.entries(values)) {
            expect(params[key]).toBe(value);
        }
        expect(params.l[0]).toBe(values.date);
    });
});

describe('SharedCypherCompiler', () => {
    it.each(STORES)("binds a count given as the Neo4j driver's Integer or a bigint as a bigint on %s", (store) => {
        for (const count of [neo4j.int(2), BigInt(2)]) {
            const compiled = new SharedCypherCompiler(store, { name: 'g' }).compile('MATCH (n) RETURN n SKIP $s', {
                s: count
            });
            expect(compiled.parameters._cyn_s).toBe(BigInt(2));
        }
        expect(
            new SharedCypherCompiler(store, { name: 'g' }).compile('MATCH (n) RETURN n SKIP $s', { s: 2 }).parameters
                ._cyn_s
        ).toBe(2);
    });

    it.each(STORES)('throws what the compiler refuses on %s as a DrivineError', (store) => {
        const compiler = new SharedCypherCompiler(store, { name: 'g' });
        expect(() => compiler.compile('CREATE POINT INDEX FOR (p:Place) ON (p.location)')).toThrow(DrivineError);
        expect(() => compiler.compile('CREATE POINT INDEX FOR (p:Place) ON (p.location)')).toThrow(
            "A POINT index is Neo4j's, and is not made on a SQL store."
        );
    });

    it.each(STORES)(
        'refuses a statement naming a parameter bound to undefined on %s, as Neo4j, and takes one bound to null',
        (store) => {
            // The Neo4j driver leaves an undefined parameter out, where Drivine 3.x bound it as null (docs/20-upgrading-to-4.md).
            const compiler = new SharedCypherCompiler(store, { name: 'g' });
            const cypher = 'MATCH (n:P) WHERE n.name = $name RETURN n';
            expect(() => compiler.compile(cypher, { name: undefined })).toThrow(
                'The statement has a parameter $name, and no value is bound to it.'
            );
            expect(() => compiler.compile(cypher, { name: null })).not.toThrow();
        }
    );

    it('refuses a write given NaN or an infinity on Postgres, and NaN on SQLite, and takes either on Oracle', () => {
        const write = (store: SharedStore, p: number) => () =>
            new SharedCypherCompiler(store, { name: 'g' }).compile('CREATE (n:A {a: $p})', { p });
        expect(write('postgres', Infinity)).toThrow(
            "A statement that writes is given NaN or an infinity, which Postgres's `jsonb` holds as no number"
        );
        expect(write('sqlite', NaN)).toThrow(
            "A statement that writes is given NaN, which SQLite's JSON holds as no number"
        );
        expect(write('sqlite', Infinity)).not.toThrow();
        expect(write('oracle', NaN)).not.toThrow();
    });

    it("says a write's rows come back in one row on every store, Oracle's as text (oracleRowsAsText)", () => {
        const rows = (store: SharedStore): string =>
            new SharedCypherCompiler(store, { name: 'g' }).compile('CREATE (n:A) RETURN n.x').rows;
        expect(STORES.map(rows)).toEqual(['one', 'one', 'one']);
    });

    it('encodes each value Oracle returns again (oracleReencodeJson), reading or writing, and nothing elsewhere', () => {
        const sql = (store: SharedStore, cypher: string): string =>
            new SharedCypherCompiler(store, { name: 'g' }).compile(cypher).sql;
        for (const cypher of ['MATCH (n:A) RETURN n', 'MERGE (n:A {id: 1}) SET n.x = 2 RETURN properties(n)']) {
            expect(sql('oracle', cypher)).toContain(", KEEP '$') AS result");
            expect(sql('postgres', cypher)).not.toContain('KEEP');
            expect(sql('sqlite', cypher)).not.toContain('KEEP');
        }
    });

    it('says whether it was given NaN or an infinity', () => {
        const compiler = new SharedCypherCompiler('postgres', { name: 'g' });
        expect(compiler.compile('RETURN $x AS x', { x: NaN }).nonFinite).toBe(true);
        expect(compiler.compile('RETURN $x AS x', { x: 1.5 }).nonFinite).toBe(false);
    });

    it("says which of an Oracle graph's stored functions the last statement calls, and calls none the store doesn't keep", () => {
        // A stored date's arithmetic: a literal date's is worked out as the statement compiles, and calls none.
        const cypher = "MATCH (n:T) RETURN toString(n.day + duration('P1D'))";
        const stored = new SharedCypherCompiler('oracle', { name: 'g' });
        expect(stored.compile(cypher).sql).toContain('g_era(');
        expect(stored.callsStoredEra).toBe(true);
        stored.compile('RETURN 1 AS x');
        expect(stored.callsStoredEra).toBe(false);
        const inline = new SharedCypherCompiler('oracle', { name: 'g', eraStored: false });
        expect(inline.compile(cypher).sql).not.toContain('_era');
        expect(inline.callsStoredEra).toBe(false);
    });

    it("works a stored moment's arithmetic out inline on an Oracle graph without the era functions or its own", () => {
        // A statement of the spec's "Stored moments moved by a duration…", which CypherTemporalWithoutEra leaves out.
        const cypher =
            "MATCH (n:CyTemporal) WITH n.born + duration('P1DT2H') AS x RETURN [toString(min(x)), toString(max(x))]";
        const stored = new SharedCypherCompiler('oracle', { name: 'g' });
        expect(stored.compile(cypher).sql).toContain('g_era(');
        expect(stored.callsStoredEra).toBe(true);
        // A duration written in the statement moves a stored moment with the era functions alone: the compiler 0.67.2
        // (drivine-cypher-spec#888) reads the least and greatest of it whole, and calls no stored arithmetic for it.
        expect(stored.callsStoredTemporalArithmetic).toBe(false);
        const inline = new SharedCypherCompiler('oracle', {
            name: 'g',
            eraStored: false,
            temporalArithmeticStored: false
        });
        expect(inline.compile(cypher).sql).not.toMatch(/\bg_\w+\(/);
        expect(inline.callsStoredEra).toBe(false);
        expect(inline.callsStoredTemporalArithmetic).toBe(false);
    });

    it.each(STORES)('logs what the compiler warns of, as a warning, on %s', (store) => {
        const warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            const compiler = new SharedCypherCompiler(store, { name: 'g' });
            compiler.compile('RETURN 1 AS x');
            expect(warned).not.toHaveBeenCalled();
            compiler.compile('RETURN 1 AS a, 2 AS b');
            expect(warned).toHaveBeenCalledTimes(1);
            expect(warned.mock.calls[0][0]).toContain('The statement returns 2 items (a, b).');
        } finally {
            warned.mockRestore();
        }
    });
});

/** A compile of a statement by a package that answers `answer` to each request, loaded afresh for the compile. */
function answered(answer: string, parameters: Record<string, any> = {}): () => CompiledCypher {
    return () => {
        let compiled: CompiledCypher | undefined;
        jest.isolateModules(() => {
            jest.doMock('@liberation-data/drivine-cypher-compiler', () => ({ compile: () => answer }));
            const shared: typeof import('@/cypher/SharedCypherCompiler') = require('@/cypher/SharedCypherCompiler');
            compiled = new shared.SharedCypherCompiler('postgres', { name: 'g' }).compile('RETURN 1', parameters);
        });
        return compiled!;
    };
}

describe("The shared compiler's answer", () => {
    afterEach(() => jest.dontMock('@liberation-data/drivine-cypher-compiler'));

    it('throws a refusal as it is, and a request the compiler could not read as such, each a DrivineError', () => {
        // A DrivineError of the module loaded afresh, so known by its class's name.
        const thrown = (compile: () => unknown): [string, string] => {
            try {
                compile();
            } catch (e: any) {
                return [e.constructor.name, e.message];
            }
            return ['', ''];
        };
        expect(thrown(answered('{"refusal":"No."}'))).toEqual(['DrivineError', 'No.']);
        expect(thrown(answered('{"error":"Unexpected JSON token"}'))).toEqual([
            'DrivineError',
            "The Cypher compiler can't read the request: Unexpected JSON token"
        ]);
    });

    it('reads a float and a decimal it binds, at any depth, a whole number past 2^53 as a bigint, and no setup as none', () => {
        const compiled = answered(
            '{"sql":"SELECT 1","parameters":{"f":{"$float":"2.0"},"d":[{"$decimal":"2.50"}],' +
                '"m":{"k":{"$float":"NaN"},"$float":"x","y":1},"big":9007199254740993}}'
        )();
        expect(compiled.parameters).toEqual({
            f: 2,
            d: ['2.50'],
            m: { k: NaN, $float: 'x', y: 1 },
            big: BigInt('9007199254740993')
        });
        expect(compiled.setup).toEqual([]);
        expect(compiled.nonFinite).toBe(false);
    });

    it('leaves a count bound to null as null, where it was given as a bigint', () => {
        const compiled = answered('{"sql":"SELECT 1","parameters":{"_cyn_s":null,"_cyn_l":3}}', {
            s: BigInt(1),
            l: neo4j.int(3)
        })();
        expect(compiled.parameters).toEqual({ _cyn_s: null, _cyn_l: BigInt(3) });
    });
});

/**
 * A compiled statement that writes and may make a moment in a time zone by name, which the module answers with
 * `raisesFloor` on SQLite alone (compiler 0.72.0, liberation-data/drivine-cypher-spec#255): marked so SQLite raises its
 * write floor first, and refused on another store, which has none, before it runs.
 */
describe('SharedCypherCompiler and the write floor', () => {
    const ZONED = "CREATE (n:Z {d: datetime('2020-06-01T12:00[Europe/Stockholm]')})";

    it('says a statement that writes a moment in a zone by name on SQLite raises the floor, and one that writes none not', () => {
        const compiler = new SharedCypherCompiler('sqlite', { name: 'g' });
        expect(compiler.compile(ZONED).raisesFloor).toBe(true);
        expect(compiler.compile("CREATE (n:Z {d: datetime('2020-06-01T12:00+02:00')})").raisesFloor).toBe(false);
    });

    it('refuses a statement on Postgres or Oracle that the module answers raisesFloor for, naming the store', () => {
        const module = cypherCompilerModule();
        useCypherCompiler({ ...module, compile: () => '{"sql":"SELECT 1","parameters":{},"raisesFloor":1}' });
        try {
            for (const store of ['postgres', 'oracle'] as const) {
                expect(() => new SharedCypherCompiler(store, { name: 'g' }).compile(ZONED)).toThrow(
                    `The Cypher compiler says the statement raises the ${store} store's write floor, which Drivine ` +
                        `raises only on SQLite.`
                );
            }
        } finally {
            useCypherCompiler(module);
        }
    });
});
