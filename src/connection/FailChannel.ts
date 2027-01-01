import { DrivineError } from '@/DrivineError';
import { QuerySpecification } from '@/query/QuerySpecification';
import { errorChain } from '@/utils/ErrorChain';

/**
 * The fail channel's host side (the Cypher spec's host.yaml `failures`, liberation-data/drivine-cypher-spec#1019): a
 * statement compiled from Cypher that fails as it runs, where Neo4j fails the same statement over the same row, carries
 * Neo4j's code at the start of its message, `<code>[;<neo4j>]|<message>`, through each store's carrier. {@link failed}
 * reads that code out of the store's error and raises the DrivineError Neo4j's failure would be, with its GQL status
 * (`gqlStatus`, `gqlCauses`, `neo4jCode`) and the message after the bar; `DRIVINE_NOT_HELD`, Drivine's own, as a
 * DrivineError that this store can't hold or work out what Neo4j gives. An error that carries no code is the store's own:
 * those `failures.native` names ({@link NATIVE_FAILURES}) are raised with their code too, and every other is left as it
 * was. The code is read from the error's text by `failures.pattern` alone, the only place a GQL status is worked out of
 * a store's error: a store's own error is told by its SQLSTATE, ORA- number or SQLite result code, never its words.
 *
 * It owes what `failures.adopters` says a host owes, as walking a raised error is the host language's: it follows each
 * error's cause alone, `rootCause ?? cause` ({@link errorChain}), visits each once, by identity, reads an error its driver
 * hands apart from its context (node-postgres's `message`) and SQLite's, which has none, whole, and reads a field a driver
 * leaves out (a message, an Oracle error's number) as no code. drivine4j's `FailChannel` is the reference.
 */

/** The stores whose compiled statements carry the fail channel's code. */
export type FailStore = 'postgres' | 'oracle' | 'sqlite';

/** One of host.yaml's `failures.codes`: the code, its name, Neo4j's GQLSTATE and its causes, and Neo4j's error code. */
export interface FailCode {
    code: string;
    name: string;
    gqlStatus: string;
    causes: readonly string[];
    /** Neo4j's error code for the failure: null for DRIVINE_NOT_HELD, which is no error of Neo4j's. */
    neo4j: string | null;
}

/** What a failure's text is, as host.yaml's `failures.format` writes it. */
export const FAIL_FORMAT = '<code>[;<neo4j>]|<message>';

/**
 * host.yaml's `failures.pattern`, as it is: the code a failure's text starts with, group 1, and Neo4j's error code where
 * the text carries one after the chain, group 2, found anywhere in a store's error but its context.
 */
export const FAIL_PATTERN = String.raw`(?:^|[^0-9A-Za-z_>])(DRIVINE_NOT_HELD|[0-9A-Z]{5}(?:>[0-9A-Z]{5}){0,7})(?:;(Neo\.[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+))?\|`;

/**
 * host.yaml's `failures.context`, as it is: where a store's error goes on into context, which no code is read in. Its
 * white space is ASCII's, written out, never JavaScript's `\s`, which is Unicode's.
 */
export const FAIL_CONTEXT = String.raw`(?<![ \t\n\x0B\f\r])[ \t\n\x0B\f\r]+(?:Where|Detail|Hint|Position|Location|CONTEXT|DETAIL|HINT|QUERY|STATEMENT|LINE [0-9]+):|ORA-06512:|ORA-03301:`;

/** Drivine's own code: the store can't hold or work out what Neo4j gives. */
export const NOT_HELD_CODE = 'DRIVINE_NOT_HELD';

/** What a DrivineError for `DRIVINE_NOT_HELD` says before the failure's message, as drivine4j's does. */
export const NOT_HELD = "This store can't hold or work out what Neo4j gives here: ";

const TYPE_ERROR = 'Neo.ClientError.Statement.TypeError';
const SYNTAX_ERROR = 'Neo.ClientError.Statement.SyntaxError';
const SEMANTIC_ERROR = 'Neo.ClientError.Statement.SemanticError';
const ARGUMENT_ERROR = 'Neo.ClientError.Statement.ArgumentError';
const ARITHMETIC_ERROR = 'Neo.ClientError.Statement.ArithmeticError';
const CONSTRAINT_FAILED = 'Neo.ClientError.Schema.ConstraintValidationFailed';

/** host.yaml's `failures.codes`, in its order, as the module's `FailCode` has them. */
export const FAIL_CODES: readonly FailCode[] = (
    [
        ['TYPE_MISMATCH', '22G03>22N01', TYPE_ERROR],
        ['ENTITY_TYPE', '22G03>22N27', SYNTAX_ERROR],
        ['COERCION', '22G03>22N37', TYPE_ERROR],
        ['MERGE_NULL', '22G03>22N31', SEMANTIC_ERROR],
        ['PROPERTY_LIST', '22G03>22N39', TYPE_ERROR],
        ['ARGUMENT_TYPE', '22N38>22N01', TYPE_ERROR],
        ['ARGUMENT_VALUE', '22N38>22N03', ARGUMENT_ERROR],
        ['TEMPORAL_CALL', '42001>42I51', 'Neo.ClientError.Procedure.ProcedureCallFailed'],
        ['TEMPORAL_FIELD_TYPE', '22G06>22N40', TYPE_ERROR],
        ['DURATION_FIELD_TYPE', '22G08>22N40', TYPE_ERROR],
        ['TEMPORAL_FIELD_NULL', '22007>22N30', ARGUMENT_ERROR],
        ['INVALID_VALUE', '22000>22N11', TYPE_ERROR],
        ['TEMPORAL_FIELD_NAME', '22G05>22N15', TYPE_ERROR],
        ['ARITHMETIC_OVERFLOW', '22003>22N28', ARITHMETIC_ERROR],
        ['NUMBER_RANGE', '22003>22N03', ARGUMENT_ERROR],
        ['TEMPORAL_FIELD_RANGE', '22007>22N11', ARGUMENT_ERROR],
        ['FRACTION_RANGE', '22007>22N03', ARGUMENT_ERROR],
        ['TEMPORAL_PARSE', '22007>22N36', SYNTAX_ERROR],
        ['DURATION_OVERFLOW', '22015>22N28', ARGUMENT_ERROR],
        ['DIVISION_BY_ZERO', '22012>22N28', ARITHMETIC_ERROR],
        ['DELETED_ENTITY', '25N13', 'Neo.ClientError.Statement.EntityNotFound'],
        ['DELETE_CONNECTED', 'G1001', CONSTRAINT_FAILED],
        ['UNIQUE_CONSTRAINT', '22N79>22N80', CONSTRAINT_FAILED],
        ['VECTOR_DIMENSIONS', '52N37>51N65', TYPE_ERROR],
        ['VECTOR_NULL', '52N37>22N06', ARGUMENT_ERROR],
        ['VECTOR_TYPE', '52N37>22N38>22N01', TYPE_ERROR],
        ['VECTOR_VALUE', '52N37>22NBG', ARGUMENT_ERROR],
        [NOT_HELD_CODE, NOT_HELD_CODE, null]
    ] as const
).map(([name, code, neo4j]) => {
    const [gqlStatus, ...causes] = code.split('>');
    return { code, name, gqlStatus, causes, neo4j };
});

const BY_CODE = new Map(FAIL_CODES.map((it) => [it.code, it]));

/** The code of `name`, one of {@link FAIL_CODES}. */
function named(name: string): FailCode {
    return FAIL_CODES.find((it) => it.name === name)!;
}

/**
 * One of host.yaml's `failures.native`: a store's own error, by its SQLSTATE, ORA- number or SQLite result code's name,
 * `errors`, which is raised with `code`, and `neo4j` where Neo4j gives the failure another error code than the code's;
 * `message`, where an entry has it, is words the store's error holds too, where its code names more than one failure.
 */
export interface NativeFailure {
    store: FailStore;
    errors: readonly string[];
    code: FailCode;
    neo4j?: string;
    message?: string;
}

/** host.yaml's `failures.native`, entry by entry: HostSpec holds the two alike. */
export const NATIVE_FAILURES: readonly NativeFailure[] = [
    { store: 'postgres', errors: ['22012'], code: named('DIVISION_BY_ZERO') },
    { store: 'oracle', errors: ['ORA-01476'], code: named('DIVISION_BY_ZERO') },
    { store: 'postgres', errors: ['23505'], code: named('UNIQUE_CONSTRAINT') },
    { store: 'oracle', errors: ['ORA-00001'], code: named('UNIQUE_CONSTRAINT') },
    { store: 'sqlite', errors: ['SQLITE_CONSTRAINT_UNIQUE'], code: named('UNIQUE_CONSTRAINT') },
    { store: 'postgres', errors: ['2201B'], code: named('INVALID_VALUE'), neo4j: SEMANTIC_ERROR },
    {
        store: 'oracle',
        errors: Array.from({ length: 9 }, (_, i) => `ORA-${12725 + i}`),
        code: named('INVALID_VALUE'),
        neo4j: SEMANTIC_ERROR
    },
    {
        store: 'postgres',
        errors: ['22008'],
        code: named('INVALID_VALUE'),
        neo4j: SYNTAX_ERROR,
        message: 'date/time field value out of range'
    },
    {
        store: 'oracle',
        errors: ['ORA-01839', 'ORA-01843', 'ORA-01847'],
        code: named('INVALID_VALUE'),
        neo4j: SYNTAX_ERROR
    }
];

/**
 * SQLite's extended result codes by name, as `failures.native` names them: node:sqlite gives an error's as its
 * `errcode`, a number, which is all a SQLite result code is read by. A name in an error's words is no result code: a
 * function's message may quote a value of the user's.
 */
export const SQLITE_RESULT_CODES: Readonly<Record<string, number>> = { SQLITE_CONSTRAINT_UNIQUE: 2067 };

/** What a store's error carries: its code, Neo4j's error code it is raised with, and the message after the bar. */
export interface Carried {
    code: FailCode;
    neo4j: string | null;
    message: string;
}

const CONTEXT = new RegExp(FAIL_CONTEXT);

/**
 * A store's error `text` up to its first context (`failures.context`), where a code is read, or the whole text where
 * it has none.
 */
export function beforeContext(text: string): string {
    const at = text.search(CONTEXT);
    return at < 0 ? text : text.substring(0, at);
}

/**
 * The code `text`, a store's error, carries, and Neo4j's error code and the message with it: read anywhere in it where
 * `whole`, else before its context (`failures.excludes`). The first match of `failures.pattern` whose code is one of
 * `failures.codes`; Neo4j's error code the one the text carries after the chain, else the code's, and none for
 * `DRIVINE_NOT_HELD`, whatever follows it. Undefined where it carries none.
 */
export function carried(text: string, whole: boolean = false): Carried | undefined {
    const read = whole ? text : beforeContext(text);
    const pattern = new RegExp(FAIL_PATTERN, 'g');
    for (let match = pattern.exec(read); match !== null; match = pattern.exec(read)) {
        const code = BY_CODE.get(match[1]);
        if (code !== undefined) {
            const neo4j = code.neo4j === null ? null : match[2] ?? code.neo4j;
            return { code, neo4j, message: messageAfter(read, match.index, pattern.lastIndex) };
        }
    }
    return undefined;
}

/**
 * The message after the bar, which ends at `end`, in `read`, to the end of its line, without the closing quote or
 * brackets of the carrier's words around it: Postgres's cast quotes the text (`invalid input syntax for type integer:
 * "<code>|<message>"`), and a driver may write the store's error in brackets (`SQL error or missing database
 * (<code>|<message>)`), as drivine4j reads it.
 */
function messageAfter(read: string, start: number, end: number): string {
    const before = read.substring(0, start + 1);
    const newline = read.indexOf('\n', end);
    let message = read.substring(end, newline < 0 ? read.length : newline).trimEnd();
    const count = (char: string): number => before.split(char).length - 1;
    if (count('"') % 2 === 1 && message.endsWith('"')) {
        message = message.slice(0, -1);
    }
    for (let open = count('(') - count(')'); open > 0 && message.endsWith(')'); open--) {
        message = message.slice(0, -1);
    }
    return message;
}

/**
 * The DrivineError to raise for `error`, which a statement compiled from Cypher failed with on `store`: Neo4j's failure
 * for the code the error or one of its causes carries, else for a store's own error `failures.native` maps, else
 * undefined, and `error` is raised as it was. `error` is the new error's root cause.
 */
export function failed(error: unknown, store: FailStore, spec?: QuerySpecification<any>): DrivineError | undefined {
    const chain = errorChain(error);
    for (const each of chain) {
        const text = textOf(each, store);
        const code = text === undefined ? undefined : carried(text.text, text.whole);
        if (code !== undefined) {
            return raised(code, error, spec);
        }
    }
    for (const each of chain) {
        const native = nativeOf(each, store);
        if (native !== undefined) {
            const message = textOf(each, store)?.text ?? native.code.name;
            return raised({ code: native.code, neo4j: native.neo4j ?? native.code.neo4j, message }, error, spec);
        }
    }
    return undefined;
}

/**
 * The text a code is read in from `error`, and whether it is read whole: node-postgres's message, which its driver hands
 * apart from the error's context (`where`, `detail`, `hint`), and SQLite's, which has none, are read whole; every other is
 * read up to its context. Undefined where the error has no message.
 */
function textOf(error: any, store: FailStore): { text: string; whole: boolean } | undefined {
    const text = error?.message;
    if (typeof text !== 'string') {
        return undefined;
    }
    return { text, whole: store === 'sqlite' || postgresError(error) };
}

/** Whether `error` is node-postgres's error of the server's: its code a SQLSTATE, beside its severity. */
function postgresError(error: any): boolean {
    return typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) && 'severity' in error;
}

/**
 * The entry of {@link NATIVE_FAILURES} that `error`, a store's own, is: by node-postgres's SQLSTATE, node-oracledb's
 * error number or node:sqlite's result code, each a field of the error's, never its words; an entry's `message` is
 * looked for in its message too. Undefined for an error of none, or missing the field.
 */
function nativeOf(error: any, store: FailStore): NativeFailure | undefined {
    const names = nativeNames(error, store);
    if (names.length === 0) {
        return undefined;
    }
    const message = typeof error?.message === 'string' ? error.message : '';
    return NATIVE_FAILURES.find(
        (it) =>
            it.store === store &&
            names.some((name) => it.errors.includes(name)) &&
            (it.message === undefined || message.includes(it.message))
    );
}

/** The names `failures.native` gives `error`'s own code on `store`: none where the error has no such field. */
function nativeNames(error: any, store: FailStore): string[] {
    switch (store) {
        case 'postgres':
            return postgresError(error) ? [error.code] : [];
        case 'oracle':
            return typeof error?.errorNum === 'number' && error.errorNum > 0
                ? [`ORA-${String(error.errorNum).padStart(5, '0')}`]
                : [];
        case 'sqlite':
            return typeof error?.errcode === 'number'
                ? Object.keys(SQLITE_RESULT_CODES).filter((name) => SQLITE_RESULT_CODES[name] === error.errcode)
                : [];
        default:
            return [];
    }
}

/**
 * The DrivineError for `code`, with the store's `error` beneath it: Neo4j's GQL status for the code, or, for Drivine's
 * own, the error that this store can't hold or work out what Neo4j gives, which is no error of Neo4j's.
 */
function raised(code: Carried, error: unknown, spec?: QuerySpecification<any>): DrivineError {
    if (code.code.code === NOT_HELD_CODE) {
        return new DrivineError(`${NOT_HELD}${code.message}`, error as Error, spec, {
            gqlStatus: NOT_HELD_CODE,
            gqlCauses: [],
            neo4jCode: null
        });
    }
    return new DrivineError(code.message, error as Error, spec, {
        gqlStatus: code.code.gqlStatus,
        gqlCauses: code.code.causes,
        neo4jCode: code.neo4j
    });
}
