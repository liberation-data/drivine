/**
 * Whether `value` is a 64-bit integer as the Neo4j driver gives one: an object with numbers `low` and `high` and a
 * `toNumber` function. Told by its shape, not by importing the driver, so code that runs in a page needs no
 * `neo4j-driver`. A plain map of `low` and `high`, with no `toNumber`, is a map, not an integer.
 */
export function isInt(value: unknown): value is { low: number; high: number; toNumber(): number } {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const it = value as Record<string, unknown>;
    return typeof it.low === 'number' && typeof it.high === 'number' && typeof it.toNumber === 'function';
}

/**
 * The whole number `value`, a 64-bit integer as the Neo4j driver gives one, as a number where a JavaScript number holds
 * it exactly, or else as a `bigint` of its digits, as the SQL stores give one past 2^53 (#735, #942).
 */
export function exactWhole(value: { toString(): string }): number | bigint {
    const whole = BigInt(value.toString());
    return Number.isSafeInteger(Number(whole)) ? Number(whole) : whole;
}
