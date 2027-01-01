import { DrivineError } from '@/DrivineError';
import { graphRefusal, ModuleStore } from '@/backend/StoreStatements';

/** The graph a manager on a SQL store works on when none is named. */
export const DEFAULT_GRAPH = 'drivine';

/**
 * The store layout an object's name carries, after its kind (`ix2`), so an earlier layout's index is never taken for this
 * one's: the spec's `store.yaml` `names` pin it (drivine-cypher-spec README, `<graph>_<kind><layout>_<readable>_<hash>`).
 */
const LAYOUT = 2;

/**
 * A graph as a SQL store keeps it, drivine4j's layout, so a store written from the JVM, from Node and from Python is
 * one: a table of nodes, each with its labels (a JSON array), its properties (a JSON object keyed by stored name) and
 * its stamp; a table of relationships, from `src` to `dst`, with a type and JSON properties; and a catalog of what
 * Drivine made of indexes and constraints. A node's relationships go with it: the relationship table cascades.
 *
 * What a store makes beside the tables is named by `objectName`, within the longest name the store allows.
 */
export abstract class SqlGraph {
    readonly nodes: string;
    readonly edges: string;
    /** What Drivine made of indexes and constraints. */
    readonly catalog: string;

    /**
     * Refuses a name the shared module refuses on the store, as drivine4j does, in the module's words, which the spec's
     * `store.yaml` `refusals` pin: it names tables, so it is letters, digits and underscores, begins with a letter, and is
     * short enough that each name `objectName` gives fits, with the `_t` beside it (47 on Postgres and SQLite, 112 on
     * Oracle).
     *
     * @param store the store, as the module names it
     * @param maxObjectName the longest name the store allows
     */
    protected constructor(
        readonly name: string,
        store: ModuleStore,
        private readonly maxObjectName: number
    ) {
        const refusal = graphRefusal(store, name);
        if (refusal !== undefined) {
            throw new DrivineError(refusal);
        }
        this.nodes = `${name}_node`;
        this.edges = `${name}_edge`;
        this.catalog = `${name}_schema`;
    }

    /**
     * The relationship rows read both ways round, for a relationship of either direction from one node: each row once
     * with its ends `a` and `b` as it is stored, `back` 0, and once the other way round, `back` 1, with its `src` and
     * `dst` as stored. A read joins on `a` with an equality, which a store can index, where an OR across the two
     * directions left Postgres reading every relationship of the type for a node's neighbours, and Oracle's and
     * SQLite's recursive cascade reading every relationship at each step (#588). It is read with {@link selfLoopOnce}.
     * The same rows as compiled Cypher's (the shared compiler's `SqlCypherCompiler.bothWays`).
     */
    bothWays(): string {
        return bothWaysOf(this.edges);
    }

    /** The table that holds the embeddings a vector index on the label's property is over. */
    vectors(label: string, property: string): string {
        return this.objectName('v', [label, property]);
    }

    /** The table that holds the text a full-text index on the label's properties is over. */
    texts(label: string, properties: string[]): string {
        return this.objectName('t', [label, ...properties]);
    }

    /**
     * A name for an object of `kind` (`ix`, `uq`, `lx`, `v` or `t`) made for `parts`, as drivine4j and the shared module
     * name it, so the JVM, Node and Python make one: the graph's name, the kind with this store layout's digit (`ix2`),
     * what of the parts reads as a name, and a hash of the parts (Java's String.hashCode), leaving room for the `_t` or
     * `_i` an object made beside it adds within the longest name the store allows. The spec's `store.yaml` `names` pin it.
     */
    objectName(kind: string, parts: string[]): string {
        return this.named(`${kind}${LAYOUT}`, parts);
    }

    /**
     * The name store layout 1 (Drivine 5.x) gave an object of `kind` made for `parts`: {@link objectName}'s without the
     * layout's digit (`ix`). Only for what names an earlier layout's object, as the layout verdict drops it.
     */
    earlierLayoutName(kind: string, parts: string[]): string {
        return this.named(kind, parts);
    }

    private named(tag: string, parts: string[]): string {
        const hash = (javaHash(parts.join('\u0000')) >>> 0).toString(16);
        const fixed = `${this.name}_${tag}__${hash}`.length + 2;
        const room = Math.min(Math.max(this.maxObjectName - fixed, 0), 40);
        const readable = parts
            .map((it) => it.replace(/[^A-Za-z0-9]/g, ''))
            .join('')
            .slice(0, room);
        return `${this.name}_${tag}_${readable}_${hash}`;
    }
}

/** {@link SqlGraph.bothWays} of the relationship table `edges`. */
function bothWaysOf(edges: string): string {
    return (
        `(SELECT eid, src, dst, type, props, src AS a, dst AS b, 0 AS back FROM ${edges}` +
        ` UNION ALL SELECT eid, src, dst, type, props, dst AS a, src AS b, 1 AS back FROM ${edges})`
    );
}

/**
 * That a row `edge` of {@link SqlGraph.bothWays} is a relationship from a node to itself only once, read as it is
 * stored: a condition of the join, not a `WHERE` of the second half, which would stop Postgres reading each half by
 * its index (liberation-data/drivine4j#570).
 */
export function selfLoopOnce(edge: string): string {
    return `(${edge}.back = 0 OR ${edge}.src <> ${edge}.dst)`;
}

/** A string as an SQL literal. */
export function sqlText(text: string): string {
    return `'${text.replace(/'/g, "''")}'`;
}

/** Java's String.hashCode, over UTF-16 code units, as a 32-bit int. */
function javaHash(text: string): number {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
    }
    return hash;
}
