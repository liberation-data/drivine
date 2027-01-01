# Breaking changes

Drivine for TypeScript is at 12.0.0. What each release changes, version to version, is in the
[GitHub Releases](https://github.com/liberation-data/drivine/releases): the release notes are this library's changelog.
This page keeps the substance the rest of the guide still points at — how store layout 2 holds a value on Oracle,
Postgres and SQLite, and how Oracle's range indexes and uniqueness constraints are made. Both arrived in 6.0, hold
today, and are read alike by all three Drivine libraries. To move a graph written before 6.0 (store layout 1) up to
layout 2, see [Migrating a graph from store layout 1 to layout 2](23-migrating-a-store-layout.md).

The earlier majors, whose detail is in the Releases: **4.0** moved Cypher compilation to the shared compiler,
[`@liberation-data/drivine-cypher-compiler`](https://www.npmjs.com/package/@liberation-data/drivine-cypher-compiler),
the one drivine4j runs, so the compiled SQL and the statements that are refused became drivine4j's; **5.0** moved
full-text search to that same compiler and raised SQLite's floor to 3.53.2.

## Values are held as layout 2 holds them

On Oracle, Postgres and SQLite, wherever a save, `patch`, `patchAll` or `edges.relate` writes a value:

- A `Date` is held as a tagged map of its ISO 8601 text and the key it orders by (`{"$t": "datetime", "v": "…", "s":
  "…"}`), where 5.0 held its text. A field declared a `Date` loads it as a `Date`, where 5.0 gave its text (see
  [Object Manager](05-object-manager.md#loading-data)); any other field loads its text, as before.
  On Oracle, Postgres and SQLite the query DSL compares a `Date` by its tag, in a condition, a `seek`, an order, a
  grouped read and a `patch`'s `where`, as Neo4j compares it: its SQL there is the shared compiler's
  ([drivine-cypher-spec#235](https://github.com/liberation-data/drivine-cypher-spec/issues/235)), where it compared the
  date's text and found nothing or the wrong rows. See [Object Manager](05-object-manager.md#operators).
- A raw `where` is still SQL over the node's row `n`: a read of the query DSL calls that row `n_`, and reads `n.name`,
  `n.props`, `n.labels` and `n.stamp` in a raw `where` as that row's. A grouped read's `min` and `max` are the value of
  a node of the group in Cypher's order, of any kind, where 5.0 gave a number's alone; one of a property declared a
  `Date` is a `Date` on every store, FalkorDB included, where FalkorDB gave the date's text
  ([#785](https://github.com/liberation-data/drivine/issues/785)). Its groups are ordered by a key as Cypher orders it, a text before a boolean before a number, where Postgres ordered them as `jsonb` orders, a
  number before a boolean, and Oracle as its JSON orders. `notIn([])` matches a node that lacks the property, as
  Cypher's `NOT n.p IN []` does. On Postgres the query DSL compares and orders text by its code points, as Neo4j does
  (`B, a, b`), where 5.0 used the database's collation (see [Postgres](07-supported-engines.md#postgres)); Oracle did
  so already. On Oracle `matches` reads a backreference as compiled Cypher's `=~` does, and refuses one it can't read
  as Java does, and an equality of an indexed property is read through layout 2's index of the label: a range index's
  labelled index, or a uniqueness constraint's unique index.
- A property or map key whose name begins with `$` is held under one more `$` (`$$k` for `$k`), and reads back as it
  was. The query DSL filters, orders and groups by one as it is held. A raw `where` that names one as Cypher writes it,
  ``n.`$k` ``, reads it as it is held on every SQL store; SQL of your own over `n.props` names it `$$k`.
- Each value is held as a `CREATE` given it holds it, written by the shared compiler's module for the store
  ([drivine-cypher-spec#329](https://github.com/liberation-data/drivine-cypher-spec/issues/329)). On Oracle every float
  is a binary double, where 5.0 held it as a `NUMBER`, so a whole float saved read back by Cypher as a whole number. On
  Postgres a whole float (`cypherFloat(2)`) is held with its fraction. A whole number past 2^53, such as 2^60, is held
  with its digits (`1152921504606846976`), as a statement binds it, where 5.0 held JavaScript's shortest text of it
  (`1152921504606847000`).
- A node whose `@NodeId` is a float is found by a load, a delete, `edges.relate` and `loadRelated` as the store holds
  it, as a save finds it: on Postgres and SQLite, 5.0 found none whose id JavaScript writes with an exponent (`1e-7`).
- Bytes (a `Uint8Array`, an `Int8Array`, a `Buffer`) are held as the list of their signed values (`[1, 2, -1]` for 1,
  2, 255), a `Float32Array` or a `Float64Array`, such as an embedding, as the list of its numbers, each a float, and
  another typed array as the list of its numbers, where 5.0 wrote a map of indexes.
- NaN and the infinities, where 5.0 wrote null, are held on Oracle, and an infinity on SQLite. Where the store's JSON
  holds no such number, Postgres's NaN and infinities and SQLite's NaN, they are refused at any depth, before anything
  is written, with a `DrivineError` that gives the message a `CREATE` given them is refused with. See
  [Object Manager](05-object-manager.md).

On SQLite a range index or a uniqueness constraint is over a value's kind and key, so a value is equal only to one of
its kind: a uniqueness constraint no longer takes `1` and `'1'` for the same key.

## Oracle's indexes are drivine4j's

On Oracle a range index and a uniqueness constraint are made with the shared compiler's statements, as drivine4j makes
them, byte for byte: over the property's kind and key as layout 2 holds it, and under layout 2's names. For
`rangeIndex('Person', 'name')` that is `drivine_ix2_name_…` over the property of every node and `drivine_lx2_Personname_…`
over the nodes of the label, each column of which is

```sql
CASE WHEN JSON_EXISTS(n.labels, '$[*]?(@ == "Person")') THEN <the kind, or the key, of JSON_VALUE(n.props, '$.name')> END
```

and for `uniquenessConstraint('Person', 'email')`, `drivine_uq2_Personemail_…`, over the label's nodes that have the
property. As on SQLite, a value is equal only to one of its kind. 5.0 made them over an expression of its own, under
layout 1's names (`drivine_ix_…`, `drivine_lx_…`, `drivine_uq_…`):

```sql
CASE WHEN JSON_EXISTS(n.labels, '$?(@ == "Person")') THEN JSON_VALUE(n.props, '$."name"' RETURNING VARCHAR2(4000) NULL ON ERROR) END
```

which the shared compiler's SQL, drivine4j's, never reads through
([#696](https://github.com/liberation-data/drivine/issues/696)). As with the values above, nothing is migrated on a
connection. On a 5.0 graph's first connection, where it holds no node of the application, each index under a layout-1 name is
dropped, with the catalog records (`<graph>_schema`) that name it, and the graph is stamped layout 2; the next `ensure`,
`SchemaManager`'s or a manager's, finds no such item and makes it as drivine4j does. A graph that holds the
application's nodes is refused on its first connection, and migrated with
[`StoreLayoutMigration`](23-migrating-a-store-layout.md). The schema marker keeps the shape all three libraries read: its inventory
still lists each item, and `ensure` makes again each one it doesn't find.

To see whether a graph holds an index 5.0 made for a range index or a uniqueness constraint, list them by name, the
graph's name in place of `DRIVINE` (5.0's full-text and vector indexes, `drivine_t_…` and `drivine_v_…`, are not
listed here):

```sql
SELECT index_name FROM user_indexes
WHERE table_name = 'DRIVINE_NODE' AND REGEXP_LIKE(index_name, '^DRIVINE_(IX|LX|UQ)_');
```

Where one is there on a graph of layout 2, say one a 5.0 process wrote to after 6.0 stamped it, drop each by hand,
`DROP INDEX <name>`, and the records that name them, as the first connection does; then `ensure` makes what is missing:

```sql
DELETE FROM drivine_schema
WHERE REGEXP_LIKE(UPPER(object_name), '^DRIVINE_(IX|LX|UQ)_')
   OR REGEXP_LIKE(UPPER(JSON_VALUE(details, '$.labelled')), '^DRIVINE_(IX|LX|UQ)_');
```

See [Schema Management](08-schema-management.md).
