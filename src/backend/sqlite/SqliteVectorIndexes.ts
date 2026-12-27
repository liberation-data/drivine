import { CATALOG_KINDS } from '@/backend/sql/SqlCatalog';
import { sqlText } from '@/backend/sql/SqlGraph';
import { recordOf, VectorIndexes, vectorIndexesOf } from '@/backend/sql/VectorIndexes';
import type { SqliteDatabase } from '@/connection/sqlite/SqliteDriver';

export { searchesVectors, vectorIndexesOf } from '@/backend/sql/VectorIndexes';

/**
 * A graph's vector indexes on SQLite, as its catalog records them (see VectorIndexes, whose rules of names every SQL
 * store shares): the indexes, and by each of their names the side table of packed embeddings its record names
 * (`graph.vectorTables`), which the search then reads (liberation-data/drivine-cypher-spec#834).
 */
export type SqliteVectorIndexes = VectorIndexes;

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
 * (vector.yaml). Each row's `name`, `label`, `properties` (a JSON array), `dimensions`, `similarity`, `aliases` (a JSON
 * array) and `table` (see sideTable), each as the record holds it, for the rules every SQL store shares to read
 * (VectorIndexes' recordOf). Ordered by name, an unnamed record first, then by label and properties, byte by byte, as
 * SQLite's BINARY collation orders text, and as Postgres and Oracle order theirs.
 */
export function vectorIndexRecords(catalog: string): string {
    return (
        `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", ` +
        `c.details ->> '$.dimensions' AS "dimensions", c.details ->> '$.similarity' AS "similarity", ` +
        `c.details -> '$.aliases' AS "aliases", ${sideTable('c')} AS "table" ` +
        `FROM ${catalog} c WHERE c.kind = ${sqlText(CATALOG_KINDS.VECTOR)} ORDER BY c.name, c.label, c.properties`
    );
}

/**
 * The vector indexes the catalog of the graph whose catalog table is `catalog` records, read on `db` as they are now:
 * not kept, as the list decides what a statement means, so a list kept past a drop would let a search of the dropped
 * index through. A graph with no catalog has none. The reads are plain SELECTs, so a caller's transaction goes on after
 * them as it was.
 *
 * @param graph the graph, named in the warning of a similarity Drivine doesn't know (see vectorIndexesOf)
 */
export function readVectorIndexes(db: SqliteDatabase, catalog: string, graph: string = ''): SqliteVectorIndexes {
    if (!Number(db.prepare(catalogMade(catalog)).get()?.made ?? 0)) {
        return { indexes: [], tables: {} };
    }
    return vectorIndexesOf(db.prepare(vectorIndexRecords(catalog)).all().map(recordOf), graph);
}
