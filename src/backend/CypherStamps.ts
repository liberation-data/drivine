import { Stamps } from '@/model/Stamps';

/** The stamp property, quoted: its name holds a dot. */
export const STAMP = '`__drivine.stamp`';
/** Set and removed within a checked save, to take the node's write lock before its stamp is compared. */
export const LOCK = '`__drivine.lock`';
/** Set and removed within a save, to tell a node the save made from one it found. */
export const MADE = '`__drivine.made`';
/** The parameter holding the stamp a save offers the nodes it marks. */
export const OFFERED = '$_stamp';
/** The parameter holding the stamp a checked save expects the root to carry. */
export const EXPECTED = '$_expected';
/** The restamp or relink condition of a stamp that is always replaced, which is written with no `CASE`. */
export const ALWAYS = 'true';

const T = Stamps.TOKEN;

/** The node's stamp if it is two tokens, as every save leaves it; null otherwise, which counts as none. */
export function twoTokensOf(alias: string): string {
    return Stamps.twoTokensOf(alias);
}

/*
 * Each clause here writes the text the shared module's StampClauses writes, which drivine4j calls and the spec's
 * marker.yaml (nodeStamps.clauses) pins; test/1.Unit/model/StampPins.spec.ts checks each against the pins.
 */

/**
 * Takes the write lock of each node in `aliases` and leaves it as it was: a property is set and removed again, so what
 * the statement reads of a node after this is what the last writer committed.
 */
export function lock(...aliases: string[]): string {
    return `SET ${aliases.map((it) => `${it}.${LOCK} = true`).join(', ')} REMOVE ${aliases
        .map((it) => `${it}.${LOCK}`)
        .join(', ')}`;
}

/** Follows a `MERGE` of `alias`: marks the node when the statement made it. `unmark` removes the mark. */
export function onCreate(alias: string): string {
    return `ON CREATE SET ${alias}.${MADE} = true`;
}

/** The `REMOVE` item that takes the mark of `onCreate` off again. */
export function unmark(alias: string): string {
    return `${alias}.${MADE}`;
}

/**
 * The stamp `alias` was found with, after a `MERGE` followed by `onCreate`: empty for a node the statement made,
 * `NEVER_STAMPED` for one that was there without a stamp, and its stamp for any other.
 */
export function foundOf(alias: string): string {
    return `CASE WHEN ${alias}.${MADE} IS NOT NULL THEN '' ELSE coalesce(${alias}.${STAMP}, '${Stamps.NEVER_STAMPED}') END`;
}

/** The node token of the stamp `alias` carries. */
export function nodeTokenOf(alias: string): string {
    return `left(${alias}.${STAMP}, ${T})`;
}

/** The links token of the stamp `alias` carries. */
export function linksTokenOf(alias: string): string {
    return `right(${alias}.${STAMP}, ${T})`;
}

/**
 * Whether writing `props` (a map expression) would change a property of the entity `alias`. A null in `props` clears a
 * property, and changes it only if it is there.
 */
export function changes(alias: string, props: string): string {
    return (
        `any(k IN keys(${props}) WHERE CASE WHEN ${props}[k] IS NULL THEN ${alias}[k] IS NOT NULL ` +
        `ELSE ${alias}[k] IS NULL OR ${alias}[k] <> ${props}[k] END)`
    );
}

/**
 * Replaces the node's data token with that of `offered`, an expression for a whole stamp, when `condition` holds, or
 * gives the node `offered` whole when it has no stamp of two tokens. A condition that is `ALWAYS` is written with no
 * `CASE`.
 */
export function restamp(alias: string, condition: string, offered: string = OFFERED): string {
    return `${alias}.${STAMP} = ${whenever(
        alias,
        condition,
        `left(${offered}, ${T}) + coalesce(right(${twoTokensOf(alias)}, ${T + 1}), right(${offered}, ${T + 1}))`
    )}`;
}

/** As `restamp`, for the links token. */
export function relink(alias: string, condition: string = ALWAYS, offered: string = OFFERED): string {
    return `${alias}.${STAMP} = ${whenever(
        alias,
        condition,
        `coalesce(left(${twoTokensOf(alias)}, ${T + 1}), left(${offered}, ${T + 1})) + right(${offered}, ${T})`
    )}`;
}

/** `stamp` when `condition` holds or `alias` has no stamp of two tokens, else the stamp it has; `stamp` alone for `ALWAYS`. */
function whenever(alias: string, condition: string, stamp: string): string {
    return condition === ALWAYS
        ? stamp
        : `CASE WHEN (${condition}) OR ${twoTokensOf(alias)} IS NULL THEN ${stamp} ELSE ${alias}.${STAMP} END`;
}
