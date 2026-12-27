import { CATALOG_KINDS } from '@/backend/sql/SqlCatalog';
import { sqlText } from '@/backend/sql/SqlGraph';
import type { SqliteDatabase, SqliteValue } from '@/connection/sqlite/SqliteDriver';
import type { GraphVectorIndex } from '@/cypher/SharedCypherCompiler';

/**
 * A graph's vector indexes on SQLite, as its catalog records them, for the compiler to search by name in
 * `db.index.vector.queryNodes` (`graph.vectorIndexes`), and the side table of packed embeddings each one's record names
 * (`graph.vectorTables`), which the search then reads (liberation-data/drivine-cypher-spec#834), as drivine4j's
 * `SqliteVectorIndexes` gives them.
 *
 * - `indexes`: one for each name a record answers to, its own and each of its aliases, so an index Neo4j's DDL made
 *   (`CREATE VECTOR INDEX chunk_cos …`) is found by that name too.
 * - `tables`: by each of those names, the record's side table, where the table and its queue are there: a record an
 *   earlier version made, of form 2, the record alone, names none, nor does one whose table was dropped by hand, and the
 *   search measures each node's JSON.
 */
export interface SqliteVectorIndexes {
    indexes: GraphVectorIndex[];
    tables: Record<string, string>;
}

/**
 * Whether `cypher` may search a vector index by name, `db.index.vector.queryNodes` in any case, so that the records are
 * read for it: a read for any other statement would be lost. A statement that only mentions the name, in a string, reads
 * the catalog for nothing, and is compiled as it would be.
 */
export function searchesVectors(cypher: string): boolean {
    return /querynodes/i.test(cypher);
}

/**
 * The side table the catalog record `alias` names, its `object_name`, where the table and its queue are there; null for
 * a record of form 2, the record alone, and for one whose table was dropped by hand. The object manager's lookup of an
 * index (SqliteBackend's `vectorIndex`) reads it, and so does a compiled search's (`vectorIndexRecords`).
 */
export function sideTable(alias: string): string {
    return (
        `CASE WHEN ${alias}.object_name IS NOT NULL AND (SELECT COUNT(*) FROM sqlite_master m WHERE m.type = 'table' ` +
        `AND m.name IN (${alias}.object_name, ${alias}.object_name || '_q')) = 2 THEN ${alias}.object_name END`
    );
}

/**
 * The query of the graph's catalog table, `catalog`, whose one value is 1 where it is there: a graph no schema was ever
 * ensured on has none, and then no vector index. Asked first, as a read of a table that isn't there fails.
 */
export function catalogMade(catalog: string): string {
    return `SELECT COUNT(*) AS "made" FROM sqlite_master WHERE type = 'table' AND name = ${sqlText(catalog)}`;
}

/**
 * The query of every record of a vector index in `catalog`, read as it is, not through the schema listing, which leaves
 * out a record whose object is gone so that `ensure` makes it again: a statement finds an index through its record
 * (vector.yaml). Each row's `name`, `label`, `property`, `dimensions`, `similarity`, `aliases` (a JSON array) and `table`
 * (see sideTable).
 */
export function vectorIndexRecords(catalog: string): string {
    return (
        `SELECT c.name AS "name", c.label AS "label", c.properties ->> '$[0]' AS "property", ` +
        `CAST(c.details ->> '$.dimensions' AS INTEGER) AS "dimensions", c.details ->> '$.similarity' AS "similarity", ` +
        `COALESCE(c.details -> '$.aliases', '[]') AS "aliases", ${sideTable('c')} AS "table" ` +
        `FROM ${catalog} c WHERE c.kind = ${sqlText(CATALOG_KINDS.VECTOR)} ORDER BY c.name`
    );
}

/**
 * The vector indexes the rows of {@link vectorIndexRecords} give, as the module's request names them: one for the
 * record's own name, or unnamed where it has none, and one for each of its aliases, each with the record's side table
 * where it names one. A name is given once, so the side table the module reads is that of the index it finds by the name:
 * a record's own name, or an unnamed record's default `<label>_<property>_vector`, before another record's alias of it,
 * else the first record's. A record of no label, no property, or no whole number of dimensions, is none the compiler can
 * search, and is left out, as drivine4j leaves it out; so is one of a similarity the module doesn't know. A record left
 * out still holds the name it owns, so another record's alias of it isn't given, and a search of it is refused as of an
 * index not made rather than answered from another index. A record that gives no similarity measures by cosine, the
 * schema API's default. A blank name is none, as drivine4j reads it, and a blank alias is left out, as Python leaves it
 * out: the module refuses a name of only whitespace, which would fail every search on the graph.
 */
export function vectorIndexesOf(rows: ReadonlyArray<Record<string, SqliteValue>>): SqliteVectorIndexes {
    const indexes: GraphVectorIndex[] = [];
    const tables: Record<string, string> = {};
    // Over every record, taken or not: a record left out still holds its name.
    const owned = new Set(rows.map(ownName).filter((it): it is string => it !== undefined));
    const given = new Set<string>();
    const give = (index: GraphVectorIndex, name: string, table: SqliteValue): void => {
        if (given.has(name)) {
            return;
        }
        given.add(name);
        indexes.push(index);
        if (typeof table === 'string') {
            tables[name] = table;
        }
    };
    for (const row of rows) {
        const index = searchable(row);
        const own = ownName(row);
        if (!index || own === undefined) {
            continue;
        }
        const name = named(row.name);
        give(name === undefined ? index : { name, ...index }, own, row.table);
        for (const alias of aliases(row.aliases).filter((it) => !owned.has(it))) {
            give({ name: alias, ...index }, alias, row.table);
        }
    }
    return { indexes, tables };
}

/** The record's own name, where it isn't blank. */
function named(name: SqliteValue): string | undefined {
    return typeof name === 'string' && name.trim() !== '' ? name : undefined;
}

/**
 * The name a record owns, whether or not the compiler can take it: its own, or, unnamed, the default
 * `<label>_<property>_vector` the module finds it by; undefined for an unnamed record of no label or property.
 */
function ownName(row: Record<string, SqliteValue>): string | undefined {
    const name = named(row.name);
    if (name !== undefined) {
        return name;
    }
    return typeof row.label === 'string' && typeof row.property === 'string'
        ? `${row.label}_${row.property}_vector`
        : undefined;
}

/** The record's index, unnamed: undefined where the compiler couldn't search it (see vectorIndexesOf). */
function searchable(row: Record<string, SqliteValue>): GraphVectorIndex | undefined {
    const dimensions = Number(row.dimensions ?? 0);
    const similarity = row.similarity ?? 'COSINE';
    if (typeof row.label !== 'string' || typeof row.property !== 'string' || !Number.isInteger(dimensions)) {
        return undefined;
    }
    return dimensions > 0 && (similarity === 'COSINE' || similarity === 'EUCLIDEAN')
        ? { label: row.label, property: row.property, dimensions, similarity }
        : undefined;
}

/**
 * The vector indexes the catalog of the graph whose catalog table is `catalog` records, read on `db` as they are now:
 * not kept, as the list decides what a statement means, so a list kept past a drop would let a search of the dropped
 * index through. A graph with no catalog has none. The reads are plain SELECTs, so a caller's transaction goes on after
 * them as it was.
 */
export function readVectorIndexes(db: SqliteDatabase, catalog: string): SqliteVectorIndexes {
    if (!Number(db.prepare(catalogMade(catalog)).get()?.made ?? 0)) {
        return { indexes: [], tables: {} };
    }
    return vectorIndexesOf(db.prepare(vectorIndexRecords(catalog)).all());
}

/**
 * The names in a record's `aliases`, a JSON array of texts: none where it is anything else. A blank one is left out, as
 * the module refuses a name of only whitespace.
 */
function aliases(json: SqliteValue): string[] {
    if (typeof json !== 'string') {
        return [];
    }
    try {
        const parsed = JSON.parse(json);
        return Array.isArray(parsed)
            ? parsed.filter((it): it is string => typeof it === 'string' && it.trim() !== '')
            : [];
    } catch {
        return [];
    }
}
