/** What the probe needs of a session: node-postgres's `query`, and the server, database and user it is of. */
export interface Probes {
    host?: string;
    port?: number;
    database?: string;
    user?: string;
    query(text: string): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Whether a Postgres graph's store keeps `<graph>_fail(text)`, the function a refusal as a row reaches it calls, where
 * the session may execute it ({@link probe}), so the statement fails with the compiler's message alone
 * (drivine-cypher-spec#400). The module's ensuring block makes it where it is missing, where the user may make a
 * function; a store made before it, and not ensured since, or ensured by a user who may not, has none, and a statement
 * is then compiled to cast the message to a number, as before: Postgres's error reads
 * `invalid input syntax for type integer: "<message> …"`. drivine4j's `PostgresStoredFunctions`.
 *
 * Asked only by a statement that has such a refusal, by `to_regprocedure` and `has_function_privilege`, which read the
 * catalog and fail for nothing, so a transaction open on the session is left as it was. Remembered as
 * `OracleStoredFunctions` remembers its own: for the server, database, user and graph, a store that has it for as long
 * as the process runs (or until a statement finds it gone, {@link dropped}), and one that has none for
 * {@link ABSENT_FOR_MS}, or until the graph is ensured in this process ({@link ensured}), so a store without it is not
 * asked on every statement, and a graph ensured later gains it.
 */
export class PostgresStoredFunctions {
    /** How long a session found to have no function is taken to have none before it is asked again. */
    static readonly ABSENT_FOR_MS = 60_000;

    /** The server, database, user and graph of each session found to have the function. */
    private static readonly present = new Set<string>();

    /** The server, database, user and graph of each session found to have none, and when ({@link clock}) to ask again. */
    private static readonly absent = new Map<string, number>();

    /** Milliseconds, as `performance.now()` counts them: replaced by a test that lets {@link ABSENT_FOR_MS} pass. */
    static clock: () => number = () => performance.now();

    /**
     * The statement that finds the function of the graph `graph`: a row whose value is whether there is one the session
     * may execute. A function there is, that the session may not execute (its `EXECUTE` revoked from `PUBLIC`), fails
     * every statement that calls it as it starts, over rows that never reach the refusal too: such a session is compiled
     * to cast.
     */
    static probe(graph: string): string {
        return `SELECT coalesce(has_function_privilege(to_regprocedure('${graph}_fail(text)'), 'EXECUTE'), false) AS "found"`;
    }

    /**
     * Whether `session`'s store keeps the function of the graph `graph` a refusal as a row reaches it calls. A probe that
     * fails, as in a transaction an earlier statement aborted, finds none and is not remembered: the statement compiled
     * without it then fails as that transaction says.
     */
    static async fail(session: Probes, graph: string): Promise<boolean> {
        const key = `${session.host ?? ''}:${session.port ?? ''}/${session.database ?? ''}|${
            session.user ?? ''
        }|${graph}`;
        if (this.present.has(key)) {
            return true;
        }
        const now = this.clock();
        const until = this.absent.get(key);
        if (until !== undefined && now < until) {
            return false;
        }
        let found: boolean;
        try {
            found = (await session.query(this.probe(graph))).rows[0]?.found === true;
        } catch {
            return false;
        }
        if (found) {
            this.present.add(key);
            this.absent.delete(key);
        } else {
            this.absent.set(key, now + this.ABSENT_FOR_MS);
        }
        return found;
    }

    /** Asks again, of every session, whether the store keeps the function of `graph`: it has just been ensured. */
    static ensured(graph: string): void {
        for (const key of [...this.absent.keys()]) {
            if (key.endsWith(`|${graph}`)) {
                this.absent.delete(key);
            }
        }
    }

    /**
     * Asks again, of every session, whether the store keeps the function of `graph`: a statement found it gone, dropped
     * after a session found it (Postgres's `42883`, naming it), or its `EXECUTE` revoked (`42501`), so the next statement
     * is compiled without it.
     */
    static dropped(graph: string): void {
        for (const key of [...this.present]) {
            if (key.endsWith(`|${graph}`)) {
                this.present.delete(key);
            }
        }
        this.ensured(graph);
    }

    /**
     * Whether `e` is Postgres's error for a function there is none of (`42883`), or none the session may execute
     * (`42501`, its `EXECUTE` revoked), naming the graph's `<graph>_fail`: one a session found the store to keep, dropped
     * or revoked since. Postgres checks `EXECUTE` as a statement starts, so without asking again a revoke would fail
     * every statement that calls it, over rows that never reach the refusal too, until the process restarts.
     */
    static gone(e: unknown, graph: string): boolean {
        const failure = e as { code?: string; message?: string };
        const name = `${graph}_fail`.toLowerCase();
        const message = (failure.message ?? '').toLowerCase();
        switch (failure.code) {
            case '42883':
                return message.includes(`${name}(`);
            case '42501':
                // Postgres names it without its arguments: "permission denied for function <graph>_fail".
                return new RegExp(`function ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(message);
            default:
                return false;
        }
    }
}
