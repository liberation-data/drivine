/** The most errors {@link errorChain} reads of one failure: more than any driver or Drivine nests. */
export const MOST_CAUSES = 10;

/**
 * `failure` and each error beneath it, outermost first: each error's cause alone, Drivine's `rootCause` or the standard
 * `cause`, and never an error raised while handling it (a `SuppressedError`'s `suppressed`, an `AggregateError`'s
 * `errors`), which is no cause of it. Each is read once, by identity, as `cause` is a plain property that can make a
 * cycle, and no more than `most`.
 */
export function errorChain(failure: unknown, most: number = MOST_CAUSES): unknown[] {
    const chain: unknown[] = [];
    const seen = new Set<unknown>();
    for (let it: any = failure; it && chain.length < most && !seen.has(it); it = it.rootCause ?? it.cause) {
        seen.add(it);
        chain.push(it);
    }
    return chain;
}
