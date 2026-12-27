import type { GraphVectorIndex } from '@/cypher/SharedCypherCompiler';
import { DrivineLogger } from '@/logger/DrivineLogger';
import { CATALOG_KINDS } from '@/backend/sql/SqlCatalog';
import { sqlText } from '@/backend/sql/SqlGraph';

/**
 * A graph's vector indexes on a SQL store, as its catalog records them, for the compiler to search by name in
 * `db.index.vector.queryNodes` (`graph.vectorIndexes`), and on SQLite the side table of packed embeddings each one's
 * record names (`graph.vectorTables`), which the search then reads (liberation-data/drivine-cypher-spec#834), as
 * drivine4j's `VectorIndexes` gives them. Postgres and Oracle have no such table to give: the compiler finds their
 * index's own.
 *
 * - `indexes`: one for each name a record answers to, its own and each of its aliases, so an index Neo4j's DDL made
 *   (`CREATE VECTOR INDEX chunk_cos …`) is found by that name too.
 * - `tables`: on SQLite, by each of those names, the record's side table, where the table and its queue are there: a
 *   record an earlier version made, of form 2, the record alone, names none, nor does one whose table was dropped by
 *   hand, and the search measures each node's JSON. Empty on Postgres and Oracle.
 */
export interface VectorIndexes {
    indexes: GraphVectorIndex[];
    tables: Record<string, string>;
}

/** A value of a catalog row as a store's driver reads it. */
export type CatalogValue = null | undefined | number | bigint | string | boolean | object;

/**
 * A row of the catalog of a vector index, as the rules of names take it (see vectorIndexesOf): its own `name`, `label`,
 * the one `property` its list names, its `dimensions` (a number or its text), `similarity`, `aliases` (a JSON array, as
 * text or read) and, on SQLite, its side `table`.
 */
export interface VectorIndexRecord {
    name?: CatalogValue;
    label?: CatalogValue;
    property?: CatalogValue;
    dimensions?: CatalogValue;
    similarity?: CatalogValue;
    aliases?: CatalogValue;
    table?: CatalogValue;
}

/** A row of the catalog of a vector index as a store reads it: a {@link VectorIndexRecord}, with its `properties` list. */
export type VectorIndexRow = Omit<VectorIndexRecord, 'property'> & { properties?: CatalogValue };

/**
 * Whether `cypher` may search a vector index by name, `db.index.vector.queryNodes` in any case, so that the records are
 * read for it: a read for any other statement would be lost. A statement that only mentions the name, in a string, reads
 * the catalog for nothing, and is compiled as it would be.
 */
export function searchesVectors(cypher: string): boolean {
    return /querynodes/i.test(cypher);
}

/**
 * The row `row` as the rules of names take it (see vectorIndexesOf): its property the one its `properties` list names;
 * none where the list names none, more than one, or isn't a list, as drivine4j reads it.
 */
export function recordOf(row: VectorIndexRow): VectorIndexRecord {
    const { properties, ...rest }: VectorIndexRow = row;
    return { ...rest, property: onlyProperty(properties) };
}

/**
 * The vector indexes the records `rows`, in the catalog's order, give the compiler, as every SQL store gives them: one
 * for the record's own name, or unnamed where it has none, and one for each of its aliases, each with the record's side
 * table where it names one. A name is given once, so the side table the module reads is that of the index it finds by
 * the name: a record's own name, or an unnamed record's default `<label>_<property>_vector`, before another record's
 * alias of it, else the first record's.
 *
 * A record of no label, no property, or no whole number of dimensions above none, is none the compiler can search, and
 * is left out, as drivine4j leaves it out; so is one of a similarity Drivine doesn't know, which is warned of once for
 * each graph, index and similarity. A record left out still holds the name it owns, so another record's alias of it
 * isn't given, and a search of it is refused as of an index not made rather than answered from another index. A record
 * that gives no similarity measures by cosine, the schema API's default. A blank name is none, as drivine4j reads it,
 * and a blank alias is left out, as Python leaves it out: the module refuses a name of only whitespace, which would fail
 * every search on the graph.
 *
 * @param graph the graph whose catalog the records are, named in the warning of a similarity Drivine doesn't know
 */
export function vectorIndexesOf(rows: ReadonlyArray<VectorIndexRecord>, graph: string = ''): VectorIndexes {
    const indexes: GraphVectorIndex[] = [];
    const tables: Record<string, string> = {};
    // Over every record, taken or not: a record left out still holds its name.
    const owned = new Set(rows.map(ownName).filter((it): it is string => it !== undefined));
    const given = new Set<string>();
    const give = (index: GraphVectorIndex, name: string, table: CatalogValue): void => {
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
        const own = ownName(row);
        const index = own === undefined ? undefined : searchable(row, graph, own);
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

/**
 * A record's size, a whole number written as a number or its text (`8`, `"8"`, `"8.0"`), as drivine4j reads it;
 * undefined for anything else, and for one past a 32-bit integer's range.
 */
export function wholeSize(value: CatalogValue): number | undefined {
    let number: number;
    if (typeof value === 'number') {
        number = value;
    } else if (typeof value === 'bigint') {
        number = Number(value);
    } else if (typeof value === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) {
        number = Number(value.trim());
    } else {
        return undefined;
    }
    return Number.isInteger(number) && number >= -2147483648 && number <= 2147483647 ? number : undefined;
}

/** The record's own name, where it isn't blank. */
function named(name: CatalogValue): string | undefined {
    return typeof name === 'string' && name.trim() !== '' ? name : undefined;
}

/**
 * The name a record owns, whether or not the compiler can take it: its own, or, unnamed, the default
 * `<label>_<property>_vector` the module finds it by; undefined for an unnamed record of no label or property.
 */
function ownName(row: VectorIndexRecord): string | undefined {
    const name = named(row.name);
    if (name !== undefined) {
        return name;
    }
    return typeof row.label === 'string' && typeof row.property === 'string'
        ? `${row.label}_${row.property}_vector`
        : undefined;
}

/** The record's index, unnamed: undefined where the compiler couldn't search it (see vectorIndexesOf). */
function searchable(row: VectorIndexRecord, graph: string, name: string): GraphVectorIndex | undefined {
    const dimensions = wholeSize(row.dimensions);
    if (
        typeof row.label !== 'string' ||
        typeof row.property !== 'string' ||
        dimensions === undefined ||
        dimensions <= 0
    ) {
        return undefined;
    }
    const similarity = similarityOf(row.similarity, graph, name);
    return similarity ? { label: row.label, property: row.property, dimensions, similarity } : undefined;
}

/** Each graph, index and similarity said once to be a measure Drivine doesn't know. */
const warned = new Set<string>();

const logger = new DrivineLogger('VectorIndexes');

/**
 * The measure a record's `similarity` names, COSINE where it names none; undefined for one Drivine doesn't know, whose
 * record is then left out, so that a search of that index is refused as of one not made and every other search on the
 * graph goes on. Warned of once for each graph, index and similarity, as drivine4j warns.
 */
function similarityOf(
    similarity: CatalogValue,
    graph: string,
    index: string
): GraphVectorIndex['similarity'] | undefined {
    if (similarity === null || similarity === undefined) {
        return 'COSINE';
    }
    if (similarity === 'COSINE' || similarity === 'EUCLIDEAN') {
        return similarity;
    }
    const key = `${graph}/${index}/${String(similarity)}`;
    if (!warned.has(key)) {
        warned.add(key);
        logger.warn(
            `The vector index ${index} of graph '${graph}' measures by '${String(similarity)}', which isn't a ` +
                `similarity Drivine knows, so it isn't searched.`
        );
    }
    return undefined;
}

/** A JSON value, given as its text or as a driver has read it, read; undefined where the text isn't JSON. */
function json(value: CatalogValue): unknown {
    if (typeof value !== 'string') {
        return value;
    }
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

/** The one property a record's `properties` lists; undefined where it lists none, more than one, or isn't a list. */
function onlyProperty(properties: CatalogValue): string | undefined {
    const listed = json(properties);
    return Array.isArray(listed) && listed.length === 1 && typeof listed[0] === 'string' ? listed[0] : undefined;
}

/**
 * The names in a record's `aliases`, a JSON array of texts: none where it is anything else. A blank one is left out, as
 * the module refuses a name of only whitespace.
 */
function aliases(value: CatalogValue): string[] {
    const listed = json(value);
    return Array.isArray(listed) ? listed.filter((it): it is string => typeof it === 'string' && it.trim() !== '') : [];
}

/** How a store's read runs a query on the statement's own connection: its rows, as objects keyed by the quoted names. */
export type CatalogQuery = (sql: string, parameters: unknown[]) => Promise<ReadonlyArray<Record<string, any>>>;

/**
 * Postgres's query of whether the catalog table bound as `$1` is there, its `made` more than none: asked first, of the
 * store's own catalog, which no such question fails, as a read of a table that isn't there fails. The name is bound
 * lower case, as Postgres folds a bare name (see PostgresGraph's tablesMade).
 */
export const POSTGRES_CATALOG_MADE =
    'SELECT count(*) AS "made" FROM pg_catalog.pg_class c WHERE c.oid = to_regclass($1)';

/**
 * Postgres's query of every record of a vector index in `catalog`, read as it is, not through the schema listing, which
 * leaves out a record whose object is gone: a statement finds an index through its record where its HNSW index was
 * dropped, and then measures every node of the label (vector.yaml). Each value as text, so no record of a value of
 * another type fails the read. Ordered by name, as SQLite orders it, an unnamed record first, byte by byte.
 */
export function postgresVectorIndexRecords(catalog: string): string {
    return (
        `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", ` +
        `c.details ->> 'dimensions' AS "dimensions", c.details ->> 'similarity' AS "similarity", ` +
        `c.details ->> 'aliases' AS "aliases" FROM ${catalog} c WHERE c.kind = ${sqlText(CATALOG_KINDS.VECTOR)} ` +
        `ORDER BY c.name COLLATE "C" NULLS FIRST, c.label COLLATE "C", c.properties COLLATE "C"`
    );
}

/** Oracle's query of whether the catalog table bound as `:1` is there: see {@link POSTGRES_CATALOG_MADE}. Bound upper case. */
export const ORACLE_CATALOG_MADE = 'SELECT COUNT(*) AS "made" FROM user_tables WHERE table_name = :1';

/**
 * Oracle's query of every record of a vector index in `catalog`, read as it is (see postgresVectorIndexRecords).
 * JSON_VALUE of a value of another kind is null, not an error; but a similarity that is a list or a map, not a name, is
 * read as one Drivine doesn't know, as Postgres and SQLite read its JSON text, not as none, which measures by cosine.
 * Ordered by name, as SQLite orders it, an unnamed record first, byte by byte.
 */
export function oracleVectorIndexRecords(catalog: string): string {
    return (
        `SELECT c.name AS "name", c.label AS "label", c.properties AS "properties", ` +
        `JSON_VALUE(c.details, '$.dimensions') AS "dimensions", ` +
        `JSON_VALUE(c.details, '$.similarity' DEFAULT '(not a name)' ON ERROR) AS "similarity", ` +
        `JSON_QUERY(c.details, '$.aliases' RETURNING CLOB) AS "aliases" FROM ${catalog} c ` +
        `WHERE c.kind = ${sqlText(CATALOG_KINDS.VECTOR)} ORDER BY NLSSORT(c.name, 'NLS_SORT=BINARY') NULLS FIRST, ` +
        `NLSSORT(c.label, 'NLS_SORT=BINARY'), NLSSORT(c.properties, 'NLS_SORT=BINARY')`
    );
}

/** The savepoint a read of the vector indexes runs in inside a Postgres transaction. */
export const VECTOR_INDEXES_SAVEPOINT = 'drivine_vector_indexes';

/**
 * The vector indexes the catalog `catalog` of the Postgres graph `graph` records, read by `query` on the statement's
 * connection as they are now: not kept, as the list decides what a statement means, so a list kept past a drop would let
 * a search of the dropped index through. A graph with no catalog has none.
 *
 * Postgres ends the transaction a statement fails in, so inside one (`inTransaction`) the read runs in a savepoint,
 * released where it reads, and rolled back to and released where it fails, so the failure is the statement's alone and
 * the transaction goes on, holding no savepoint of it; the failure is still thrown, as the statement's.
 */
export async function readPostgresVectorIndexes(
    query: CatalogQuery,
    graph: string,
    catalog: string,
    inTransaction: boolean
): Promise<VectorIndexes> {
    const read = async (): Promise<VectorIndexes> => {
        if (!(await made(query, POSTGRES_CATALOG_MADE, catalog.toLowerCase()))) {
            return { indexes: [], tables: {} };
        }
        return vectorIndexesOf((await query(postgresVectorIndexRecords(catalog), [])).map(recordOf), graph);
    };
    if (!inTransaction) {
        return read();
    }
    await query(`SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`, []);
    let found: VectorIndexes;
    try {
        found = await read();
    } catch (e) {
        try {
            await query(`ROLLBACK TO SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`, []);
            await query(`RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`, []);
        } catch {
            // The read's own failure is the one to say.
        }
        throw e;
    }
    await query(`RELEASE SAVEPOINT ${VECTOR_INDEXES_SAVEPOINT}`, []);
    return found;
}

/**
 * The vector indexes the catalog `catalog` of the Oracle graph `graph` records, read by `query` on the statement's
 * connection as they are now (see readPostgresVectorIndexes). A query that fails on Oracle rolls back only itself, so a
 * transaction open on the connection goes on after the read as it was, and needs no savepoint.
 */
export async function readOracleVectorIndexes(
    query: CatalogQuery,
    graph: string,
    catalog: string
): Promise<VectorIndexes> {
    if (!(await made(query, ORACLE_CATALOG_MADE, catalog.toUpperCase()))) {
        return { indexes: [], tables: {} };
    }
    return vectorIndexesOf((await query(oracleVectorIndexRecords(catalog), [])).map(recordOf), graph);
}

/** Whether the count `sql` gives of `name`, its `made`, is more than none. */
async function made(query: CatalogQuery, sql: string, name: string): Promise<boolean> {
    const [row] = await query(sql, [name]);
    return Number(row?.made ?? 0) > 0;
}
