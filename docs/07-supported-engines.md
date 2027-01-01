## Supported Engines

The same models, queries and DSL run on each graph store. Switch the engine with `DATABASE_TYPE`.

| Engine | Type | Object manager | Transactions | Search |
|---|---|---|---|---|
| Neo4j 5 | `NEO4J` | yes | full | vector, full-text |
| Memgraph | `MEMGRAPH` | yes | full | vector, text |
| FalkorDB | `FALKORDB` | yes | each statement commits by itself | vector, full-text |
| Oracle 23.9 or later | `ORACLE` | yes | full | vector, Oracle Text |
| Amazon Neptune | `NEPTUNE` | no: `PersistenceManager` only | full | no |
| Postgres 14 or later | `POSTGRES` | yes | full | vector (pgvector), full-text |
| SQLite 3.53.2 or later (3.45 without Cypher) | `SQLITE` | yes | one writer at a time | vector (side table of packed embeddings); full-text (FTS5) |

### Neo4j

The default. Port 7687. `DATABASE_NAME` selects the database, `neo4j` unless given.

A whole number in a row is a number, or past 2^53 a `bigint` of its digits, as on the SQL stores, on Neo4j,
Memgraph and Neptune alike ([#942](https://github.com/liberation-data/drivine/issues/942)): a node's `id(n)` on Neo4j's block
format, the default of a new 2026.11 database, is past 2^53. A `bigint` bound as a parameter is sent as an integer, so
one read can be given back. Before, one past 2^53 threw `… is not in safe range to convert to number`.

### Memgraph

Bolt-compatible, so Drivine runs it on the Neo4j driver; only the Cypher differs. Port 7687, and empty credentials by
default. `CascadeType.DELETE_ORPHAN` isn't available: Memgraph can't use `EXISTS` inside `WITH`.
`removedTargets: DELETE_UNREFERENCED` works.

### FalkorDB

An in-memory graph database on Redis. Port 6379; `DATABASE_NAME` is the graph, `graph` unless given.

**Transactions.** FalkorDB commits each statement by itself. A save is one statement, so it is still atomic, and so is a
`saveAll` of fragments that fits in one. `@Transactional()` methods run, each statement committing as it goes.
`DATABASE_TRANSACTION_MODE` says what to do about that:

- `WARN`, the default: a rollback logs a warning, and so does the first batch of more than one statement, which runs
  statement by statement.
- `STRICT`: starting a transaction throws, so a `@Transactional()` method fails at its first statement, and a batch of more than one statement is refused with `NonAtomicBatchException`
  before any of it runs.

**A lost connection.** A statement whose answer is lost is rejected, and never sent again: a write may have been applied,
so look before running it again. The client connects again by itself, and a statement run meanwhile waits until it has.

**Map keys.** The FalkorDB client writes parameters into the statement text, and FalkorDB accepts no quoted map key. So
Drivine refuses a parameter map key that isn't a plain identifier, such as a stored name with a `$`, rather than risk
injection.

### Oracle

Oracle Database 23.9 or later, through `oracledb` in thin mode. Oracle doesn't speak Cypher: Drivine reads the graph
with SQL/PGQ (`GRAPH_TABLE`) and writes it as rows. Models, the DSL and the object manager are the same as on the graph
engines.

Drivine needs 23.9 because Cypher's `randomUUID()` is Oracle's `UUID()`, a random version 4 UUID, which Oracle added
in 23.9. A provider reads the version the driver found on its first connection, which needs no grant. On an older
Oracle, plain SQL still runs, and a Cypher statement is refused with the version found.

Drivine takes `oracledb` 26.1.0 or later. On Oracle 23.26.4, a save that clears what it isn't given, and `update()`, of
a class with a property bag or open labels failed with NJS-126 on an earlier `oracledb`, once a statement had updated
the node, and the next statement on the pool could fail with ORA-01002. If your application overrides the `oracledb`
Drivine bundles, as with npm's `overrides`, keep it at 26.1.0 or later
([#908](https://github.com/liberation-data/drivine/issues/908)).

```bash
DATABASE_TYPE=ORACLE
DATABASE_HOST=localhost
DATABASE_PORT=1521          # the default
DATABASE_NAME=FREEPDB1      # the service: required
DATABASE_USER=app
DATABASE_PASSWORD=secret
DATABASE_DEFAULT_GRAPH_PATH=drivine   # names the property graph and its tables; this is the default
```

The graph's name names tables, so it is letters, digits and underscores, begins with a letter, and is at most 112
characters. In code, it is `defaultGraphPath` on the connection's properties, or on the builder:
`DatabaseRegistry.getInstance().builder().withProperties(properties).defaultGraphPath('tenant_a').register('TENANT_A')`.
Two databases over one Oracle service, each naming its own graph, keep apart: each manager reads, writes and indexes
its own graph's tables alone.

**How a graph is stored.** Two tables and a property graph over them, made when a manager first speaks to the graph:
`<graph>_node (nid, labels, props, stamp)` and `<graph>_edge (eid, src, dst, type, props)`, with `labels` and `props`
as JSON. Labels, property names and relationship types are data, so `@NodeLabels`, `@PropertyBag` and `edges` work as
they do elsewhere. A node's stamp is the `stamp` column. A third table, `<graph>_schema`, records the indexes and
constraints Drivine made, as drivine4j records them. The layout is drivine4j's, so the JVM, Node and Python read one
store, and each sees and drops the indexes the others made, and makes none beside them.

Beside the tables the graph is made with functions: `<graph>_nulls_equal`, by which a compiled Cypher statement
compares two lists or maps that may hold a null (see the notes in
[Cypher on Oracle and Postgres](#cypher-on-oracle-and-postgres)), `<graph>_era` and `<graph>_era_date`, which
renumber a year before 1 between Cypher's numbering and Oracle's as a date or a moment is read and written,
`<graph>_temporal_arith`, which works out `+`, `-`, `*` and `/` of a temporal value read from the store,
`<graph>_list_text`, which writes a list's text for `toString()`, `<graph>_text_float`, which reads a text for
`toFloat()` as Neo4j does (`'1_000'`, `'0x10'`, `'1.5F'`), and `<graph>_fail`, which fails a statement refused only as a
row reaches the refusal (`keys()` of a list, arithmetic of a truth value, a read of a node the statement deleted) with
`ORA-20419` and the refusal's own message. Making them
takes `CREATE PROCEDURE`, which the `RESOURCE` role grants, as well as the `CREATE TABLE` the tables take. A store an
earlier version made gains those it lacks the next time a connection to the graph first connects. Where the user that
makes the graph may not make a function, the graph is made without them, and Drivine logs a warning once for the graph
when a statement would call one, and looks for it again a minute later. Without `<graph>_nulls_equal`, a statement that
writes, or the step of a `reduce`, compares two lists or maps that hold a null and differ as JSON as false, where Cypher
may give null (`[null] = [1]`), and a read declares the function itself. `<graph>_text_float` goes with it, as the
compiler calls the two or neither: without one of them, as on a store made before `<graph>_text_float`, a read declares
those it calls, and a statement that writes, or the step of a `reduce`, also reads a text in `toFloat()` that isn't a plain
decimal (`'1_000'`, `'0x10'`) as null.
Without the era functions, a statement gives
the same rows, renumbering a year inline, but Oracle takes longer to plan one of temporal arithmetic: seconds, and over
a minute for a moment two `CALL`s deep. Without `<graph>_temporal_arith` or `<graph>_list_text`, which the compiler
calls or not together, a Cypher statement works out temporal arithmetic and writes a list's text inline, which Oracle
takes longer to plan. Without `<graph>_fail`, such a refusal fails the same statements at the same rows by reading its
message as a number: `ORA-01722`, which names only the message's first character
([drivine-cypher-spec#400](https://github.com/liberation-data/drivine-cypher-spec/issues/400)); ensure the graph once to
have the message. A statement of the query DSL that would call one the session may not call is refused, saying
which (see the notes below).

**A graph an earlier Drivine wrote.** Oracle, Postgres and SQLite hold each value in store layout 2, as the shared
compiler writes it, and as drivine4j and drivine-python write it: a `Date` a save writes, and a temporal value a Cypher
statement writes, as a tagged map of its ISO 8601 text and the key it orders by (`{"$t": "datetime", "v": "…", "s":
"…"}`), read back as its text, which a field declared a `Date` loads as a `Date` (see
[Object Manager](05-object-manager.md#1-nodefragment-a-node)), and a property or map key whose name begins with `$`
under one more `$`. The graph's stamp, its `DrivineStore` node, names its layout, and the provider reads it on its
first connection, before anything is made. A graph an earlier Drivine wrote in layout 1 that holds no node but
Drivine's own, its stamp and its schema marker, has that layout's indexes dropped and is stamped layout 2. One that
holds the application's nodes is refused,
on that connection and every one after it, with a `StoreLayoutError` that names the graph and says what to do: export
it with the Drivine version that wrote it, and import it with this one, or migrate it in place (below). A graph a later
Drivine stamped with a later layout is refused too. The error's `graph` names the graph, `from` the earlier layout it
was written in, where it holds values, and `inProgress` is true where a migration of it to this layout was begun and
not finished.

**Migrating a graph from layout 1 to layout 2.** `StoreLayoutMigration` moves a graph on Oracle, Postgres or SQLite
from layout 1 to layout 2 in place, by the shared compiler's migrator, which drivine4j and drivine-python run alike
([#765](https://github.com/liberation-data/drivine/issues/765)): [Migrating a graph from store layout 1 to layout
2](23-migrating-a-store-layout.md) gives the steps. Run it while nothing else uses the graph, with a backup taken first. It is given the
provider, and runs on connections of its own from the provider's pool, never one of a `TransactionContextHolder`'s
transaction: two on Postgres and Oracle, one holding the migration's lock, so the pool needs room for both. Layout 1
can't tell which texts are dates or moments, which whole numbers are floats and which texts are bytes, so it is told by
declarations, a label's property and its kind each; `declarationsOf(Person)` derives them from
a node fragment's fields declared a `Date` (a moment, `datetime`), as the object manager knows them (a field a Drivine
decorator decorates, or one the class initializes with a `Date`), under each of its labels, inherited ones too, and
`declarationsOf(Knows, 'KNOWS')` from a relationship fragment's. A field layout 1 saved in another form than its
kind's is not declared, as the migration would read it as no value of its kind and refuse the graph, and is kept as it
is: a `@JsonPacked` one, saved as a JSON text, and bytes (`Uint8Array`, `Buffer`), which 5.0 saved as `JSON.stringify`
writes them. A list of `Date`s, which TypeScript records as an `Array`, a date with no time, a float, or a list of
either is declared by hand.

```typescript
const migration = new StoreLayoutMigration(provider); // a PostgresConnectionProvider, say
const declarations = [...declarationsOf(Person), { label: 'Person', property: 'born', kind: 'date' } as Declaration];
const dryRun = await migration.migrate(declarations, { dryRun: true });
const report = await migration.migrate(declarations);
```

A dry run (`dryRun: true`) writes nothing, and reports what would change, the values that are no value of their
declared kind, the properties whose values all read as one kind (`candidates` to declare), and the uniqueness
constraints' keys that may collide. A migration ends with a `MigrationReport` whose `status` says how: `migrated`,
`current` or `empty` (nothing to do), `dryRun` (a dry run's), `inProgress` (a dry run of a graph part way through a
migration, which only resuming it goes on with), `invalid` (a value not of its kind: declare it otherwise, or pass
`keepInvalid: true`), `collisions` (keys a uniqueness constraint holds once that layout 2 reads as one: correct them
with plain SQL and run it again), `refused` (a graph of another layout, or one changed since its migration began, or
resumed, before every row is written, with other declarations or `keepInvalid`), or `failed` (the store's error). One
stopped at any moment, or by `collisions`, is resumed by running it again with the same declarations. It makes no
index or constraint, which the application's schema plan makes at its next start, and leaves the count store unseeded,
as the report's `notes` say.

Notes:

- A statement you write yourself is SQL. Parameters are named `$name`, as in Cypher; a `$name` in quoted text or a
  comment, such as the JSON path `'$."$t"'`, is none. A statement that writes and returns rows is a PL/SQL block that
  hands them back with `DBMS_SQL.RETURN_RESULT`.
- A Cypher statement, `cypherStatement('MATCH …')`, is compiled to SQL over the graph's tables and gives the rows a graph
  engine gives: see [Cypher on a relational database](04-cypher-on-a-relational-database.md#cypher-on-a-relational-database) to start, and
  [Cypher on Oracle and Postgres](#cypher-on-oracle-and-postgres) for how it differs.
- A predicate you write yourself, for a load or a delete, is SQL over the root's row `n`: its `props`, `labels` and
  `stamp`. A read of the query DSL calls that row `n_`, and reads `n.props`, `n.labels` and `n.stamp` in your predicate
  as that row's. A property of the root may be written as Cypher writes it, `n.name = $name` (or ``n.`a name` ``), and
  is read as that property, as text; a property compared with `true` or `false`, or with a parameter bound to a
  boolean (`n.open = $open`), is compared with the text a JSON boolean is read as. To compare one with a number, read
  it as a number in SQL. One whose name begins with `$`, ``n.`$k` ``, is read as it is held, under `$$k`.
- The query DSL's conditions, orders, seeks and grouped reads are the shared compiler's SQL for the Cypher the DSL writes
  for Neo4j ([drivine-cypher-spec#235](https://github.com/liberation-data/drivine-cypher-spec/issues/235)), as in
  compiled Cypher: a date is compared by its moment, and text is compared and ordered by its code points (`B, a, b`),
  as before. Each statement carries the optimizer hints that SQL asks for. Where it calls one of the graph's
  functions (a comparison of a list or a map that holds a null with another, or an order by arithmetic of a property,
  which may hold a date), a session that may not call it is refused with a `DrivineError` that says so, where compiled
  Cypher is compiled again without a comparison's function.
- A save is one block and checks the stamp, as on the graph engines. A save turned away by a deadlock (`ORA-00060`) or
  a serialization failure (`ORA-08177`) is run again. Another writer that changes a node in SQL should give it a new
  stamp: the first sixteen characters of `stamp` for its properties or labels, the last sixteen for its relationships.
- Index the id of each class you save: `uniquenessConstraint('Person', 'id')` makes the unique index a node is found
  by. Without one, a save reads the table.
- An index or a constraint is made with the shared compiler's statements, as drivine4j makes it, byte for byte, so a
  store either library made has the same indexes. A range index is two indexes, each over the property's kind and key as
  store layout 2 holds it: one whatever the label (`<graph>_ix2_…`), and one over the label's nodes alone
  (`<graph>_lx2_…`), which an equality on the label's nodes, as the compiler writes it given the store's indexed
  properties, is read through. The query DSL's equality is read through it, and through a uniqueness constraint's unique
  index ([drivine-cypher-spec#235](https://github.com/liberation-data/drivine-cypher-spec/issues/235)); a Cypher
  statement isn't yet, as it is compiled without them ([#753](https://github.com/liberation-data/drivine/issues/753)).
  A uniqueness constraint is a unique index over the label's nodes that have its properties (`<graph>_uq2_…`). A value
  is equal only to one of its kind: `1` and `'1'` are two keys. It comes with a range index over its properties, which
  stays when the constraint is dropped; over one property, its unique index stands for the labelled index. An index
  Drivine 5.0 made, under layout 1's names, is dropped as its graph is stamped layout 2: see
  [Upgrading to 6.0](22-upgrading-to-6.md#oracles-indexes-are-drivine4js).
- Oracle reads an empty string as null, so a comparison with `''` in the DSL is written to find a property stored empty.
- `matches` takes a regular expression as compiled Cypher's `=~` does, matched against the whole value, in Oracle's
  POSIX dialect. A leading `(?i)` ignores case. A backreference is read as Java reads it only where it is `\1` to `\8`,
  to a simple group; the shared compiler refuses any other, with why.
- A vector index is a table of embeddings beside the nodes, kept in step by a trigger, with an Oracle vector index over
  it by neighbour partitions. The table holds the embeddings of the index's size; a node written with another size is
  left out, not refused. `loadNearest`, which the shared compiler plans, is approximate through it. With no index made,
  or one of another size than the vector's, it measures every node of the label whose embedding is of the vector's size,
  and is exact. By cosine it leaves out an embedding of all zeros, which has no cosine, as Neo4j's cosine index leaves
  one out, through the index or not; by Euclidean it measures one as any other. Compiled Cypher's `CALL
  db.index.vector.queryNodes(name, k, vector)` finds the index by its name or an alias in the catalog, such as the name
  Neo4j's `CREATE VECTOR INDEX` gave it, read for each statement that calls it, on the statement's connection; a graph
  with no catalog has no index to find. Of two records that answer to a name, a record's own name comes first, then the
  first by name. Each SQL store reads the records raw, their details as JSON text, which Drivine reads once, by the same
  rules on every store: a record of no similarity, or a null one, measures by cosine; a size is a whole number above
  none, read exactly (`3`, `"3"` or `3.0`, not `3.0000000000000000001`; in a runtime whose `JSON.parse` gives its
  reviver no source text, such as an older browser, a number is read as a double, so a size of 3 and a digit-for-digit
  longer one are alike); a record lists one property; and its aliases are a list. A record of no such size, or whose
  similarity Drivine doesn't know, is left out, so that index is refused as not made; of a similarity, a warning is
  logged once. A record left out still holds its name, or unnamed its default one, so another record's alias of that
  name doesn't answer for it.
- A full-text index is a table of the indexed text beside the nodes, with an Oracle Text index over it. `loadMatching`
  reads words, a `"phrase"`, `+must`, `-not` and a `prefix*`, a word as on Postgres. In a phrase a `*` is text, as on
  Neo4j: `"of sou*"` is the phrase `of sou`. The index holds what has been committed, so a search doesn't see its own
  transaction's writes. Oracle Text is in the regular Free image, not the slim one; without it, or with no index made, a
  search counts the words in the text of every node of the label and scores them by BM25, as Postgres does.
- Each session Drivine opens compares and sorts text by its code points (`NLS_COMP = BINARY NLS_SORT = BINARY`), as
  Cypher does, whatever a database or a logon trigger sets: under `NLS_COMP = LINGUISTIC NLS_SORT = BINARY_CI`, a
  compiled `'a' = 'A'` was true, with no error
  ([drivine-cypher-spec#372](https://github.com/liberation-data/drivine-cypher-spec/issues/372)). A statement of yours
  runs in such a session, so its text compares by code points too.
- Each session Drivine opens makes no adaptive plan (`OPTIMIZER_ADAPTIVE_PLANS = FALSE`). On tables without
  statistics, Oracle's adaptive join plan gave no rows for a read of a graph just written, where the same plan, fixed,
  gave them all ([#331](https://github.com/liberation-data/drivine/issues/331)). A statement of yours that relies on
  an adaptive plan can ask for one with the hint `/*+ OPT_PARAM('optimizer_adaptive_plans' 'true') */`.
- Each connection keeps the statements it runs prepared, 30 of them (`oracledb`'s `stmtCacheSize`), so a save, the same
  block each time, is neither sent nor parsed again. A Cypher statement compiled to SQL is not kept: Oracle holds a kept
  statement's memory for as long as the driver keeps it, from about 4 MB for a compiled statement to over 20 MB for one
  that reads a long text, and a few dozen of them ran the instance out of memory (ORA-04036,
  [drivine#396](https://github.com/liberation-data/drivine/issues/396)). So it is prepared again each time it runs:
  about 0.3 ms more for a short statement (Oracle reuses its plan; it doesn't parse it again from scratch). The object
  manager's statements are kept, so where the object manager does what you need, it is the faster way to Oracle.

### Amazon Neptune

Neptune connects over Bolt, on `PersistenceManager`: write the statements yourself. Neptune has no `date()` and no list
properties, so store dates as text and annotate lists with `@JsonPacked`.

### Postgres

Postgres 14 or later (tested on 16), as drivine4j states. Postgres keeps a graph in two tables, as Oracle does, read
with joins and written through a function the store keeps.
No extension is needed but pgvector, for vector search, which Drivine makes where the server has it, and pg_trgm,
which a full-text index is made with (it ships with Postgres's contrib modules). Models, the DSL
and the object manager are the same as on the graph engines; `PersistenceManager` runs plain SQL, with cursors and
transactions, as it always has.

```bash
DATABASE_TYPE=POSTGRES
DATABASE_HOST=localhost
DATABASE_PORT=5432
DATABASE_NAME=app
DATABASE_USER=app
DATABASE_PASSWORD=secret
DATABASE_DEFAULT_GRAPH_PATH=drivine   # names the graph's tables; this is the default
```

The graph's name names tables, so it is letters, digits and underscores, begins with a letter, and is at most 47
characters; Postgres folds it to lower case. The tables are made on the first connection, when they are not there, as on
Oracle, whichever manager is first: a database you connect to through Drivine gets the graph's tables, even if you send
it only plain SQL. A user who may only read connects to a graph that is already there and up to date. A graph an
earlier Drivine made lacks `<graph>_to_float`, which `toFloat()` of a text calls, until a user who may make functions
first connects to it: until then a user who may not is warned on connecting, and a statement that calls it fails saying
so (`toString()` of a list calls `<graph>_list_text` only where a pool's first connection finds it there and
Postgres's JIT won't fire on it, and is otherwise written where it is read; see
[store layout 18](https://drivine.org/store-layout/18/)). A statement refused only as a row reaches the refusal
(`keys()` of a list, arithmetic of a truth value, a read of a node the statement deleted) fails with the refusal's own
message once the store has `<graph>_fail`, which ensuring the graph makes where the user may make a function; a store
without it, made before it and not ensured since, or a user without `EXECUTE` on it, fails the same statements at the
same rows with `invalid input syntax for type integer: "<message> …"`, the message cast to a number
([drivine-cypher-spec#400](https://github.com/liberation-data/drivine-cypher-spec/issues/400)). Postgres is a
graph store like the others, so a schema catalog that names no database applies to it too, and makes its indexes at
startup: to keep a database you use only for plain SQL free of them, narrow the catalog with `.forDatabase(...)`.

Postgres JIT-compiles no statement of Drivine's (`jit_above_cost` at -1;
[drivine-cypher-spec#697](https://github.com/liberation-data/drivine-cypher-spec/issues/697),
[#841](https://github.com/liberation-data/drivine-cypher-spec/issues/841)). At Postgres's default, 100,000, it compiled
the compiled statements over tens of thousands of rows for no gain, about 17 ms a call, and no threshold is safe, as a
compiled statement's planned cost says little of its work. A pool of Drivine's opens each connection with
`-c jit_above_cost=-1` as a startup option, before the `options` of the `PoolConfig` you give a
`PostgresConnectionProvider` (`PGOPTIONS` where you give none), so a setting of your own wins. An `options` in a
`connectionString` replaces them all, JIT's included, as `pg` reads the string over the config: give yours as `options`
instead. PgBouncer refuses a connection whose startup carries options, unless its `ignore_startup_parameters` names
`options`: on the first refusal Drivine says so, once, and from then on connects with your own options alone, and runs
no `SET` in their place, which behind a pooler in transaction mode would reach other clients' statements. There, set
the threshold on the database: `ALTER ROLE <user> SET jit_above_cost = -1`. `options` in `ignore_startup_parameters`
stops the refusal, but PgBouncer then drops the options, JIT's and your own alike.

**How a graph is stored.** drivine4j's store, byte for byte, so the JVM, Node and Python read and write one graph:
`<graph>_node (nid, labels, props, stamp)` and `<graph>_edge (eid, src, dst, type, props)`, with `labels` and `props`
as `jsonb` and a GIN index over the labels, so a node carries any number of them; `<graph>_schema`, the indexes and
constraints Drivine made; and `<graph>_write`, the function a save's steps are carried out by, as one statement that is
applied whole or not at all. Values are held in store layout 2, and a graph an earlier Drivine wrote is judged, as
on [Oracle](#oracle).

Notes:

- A statement you write yourself is SQL. Parameters are named `$name`, as in Cypher, and a statement is bound only the
  ones it names outside quoted text and comments: the `$t` of `'$t'` or `$q$ $t $q$` is none.
- A Cypher statement, `cypherStatement('MATCH …')`, is compiled to SQL over the graph's tables and gives the rows a graph
  engine gives: see [Cypher on a relational database](04-cypher-on-a-relational-database.md#cypher-on-a-relational-database) to start, and
  [Cypher on Oracle and Postgres](#cypher-on-oracle-and-postgres) for how it differs.
- A write's loop over its rows that reads the node or edge table for each row, where it adds to that table or joins it to
  the rows of a `CALL { … }`, runs with `enable_seqscan`, `enable_hashjoin`, `enable_mergejoin` and `enable_material`
  off, set back after it to what they were ([#628](https://github.com/liberation-data/drivine/issues/628),
  [#646](https://github.com/liberation-data/drivine/issues/646),
  [drivine4j#609](https://github.com/liberation-data/drivine4j/issues/609)). Postgres kept a plan made while the table
  was empty, or took a `CALL`'s one row for 100, and read the whole table for each row: `MATCH (n) MERGE (n)-[:R]->(n)`
  took 28 s over 20,000 nodes where it now takes under 1 s. The settings are set for the transaction
  (`set_config(…, true)`), so a statement that fails leaves them as its transaction or savepoint had them.
- A statement's rows, a JSON list, read each row's node or relationship back from its table by its id through a probe
  of the table's key, `LEFT JOIN LATERAL (SELECT * FROM … WHERE nid = … OFFSET 0) … ON TRUE`, not a plain join
  ([#655](https://github.com/liberation-data/drivine/issues/655),
  [drivine4j#644](https://github.com/liberation-data/drivine4j/issues/644)). A plain join is planned by the table's
  statistics, and where they said the table was empty while it still had pages, as an `ANALYZE` just after a `DELETE`
  leaves them, each row was compared with every row of the table: a `FOREACH` over 20,000 nodes took 19 s where it now
  takes under 1 s. The probe is a scan of the key's index whatever the statistics say.
- After a graph is emptied by `DELETE` and loaded again, analyze its tables before reading it:

  ```sql
  ANALYZE <graph>_node, <graph>_edge;
  ```

  An `ANALYZE` (or an autoanalyze) that ran while the node table was empty leaves statistics that say it holds no rows
  over the pages its deleted rows left, and a read that joins it twice is then planned as a scan of every node for each
  node: `MATCH (:A)-[r:R]->(:A) RETURN count(r)` took 470 s over 20,000 nodes, and 18 ms once the table was analyzed
  ([#680](https://github.com/liberation-data/drivine/issues/680)). Autoanalyze puts it right on its own within about a
  minute with Postgres's default settings; a read planned before then is slow until it ends.
- A predicate you write yourself, for a load or a delete, is SQL over the root's row: its `props`, `labels` and `stamp`,
  e.g. `(n.props ->> 'name') = $name`. A property of the root may be written as Cypher writes it, `n.name = $name` (or
  ``n.`a name` ``), and is read as that property, as text; a property compared with `true` or `false`, or with a
  parameter bound to a boolean (`n.open = $open`), is compared with the text a JSON boolean is read as. To compare one
  with a number, read it as a number in SQL. One whose name begins with `$`, ``n.`$k` ``, is read as it is held, under
  `$$k`.
- A number is compared as a number only where one is stored: `'7'` is not `7`, as on the graph engines.
- A compiled `MATCH` that compares a property by `=` with a value a row holds (`UNWIND $rows AS row MATCH (n:Person
  {id: row.id})`, `UNWIND $ids AS id MATCH (n:Person {id: id})`, or `WHERE n.id = row.id`) is read through the range
  index or the uniqueness constraint over the property, as one compared with a text given is: beside the comparison
  stands a test of the property's text among the texts the value can be stored as, a number's with no zeros after its
  point and with each count of them up to 16, since `numeric` keeps the scale a product makes (`0.25 * 10` is stored
  as `2.50`) ([#636](https://github.com/liberation-data/drivine/issues/636),
  [drivine4j#617](https://github.com/liberation-data/drivine4j/issues/617)). Compared as JSON alone, inside a `CASE`,
  each row read every node of the label: in drivine4j, APOC's export replay took 1.77 s for each statement of 20 rows. This holds
  where the rows are known to hold no list or map, and no null, at the key: a parameter's, or a list written of
  literals, maps, lists and parameters, as APOC's export writes its rows. A list's numbers may be stored at any scale,
  so a row that may hold a list is compared as JSON alone, as before. A statement is compiled for the rows it is given
  each time it runs, so the same statement given a list later finds it.
- Text is compared and ordered by its code points, as Neo4j orders it (`B, a, b`), in the query DSL's conditions,
  orders, seeks and grouped reads, as in compiled Cypher ([Cypher on Oracle and Postgres](#cypher-on-oracle-and-postgres)):
  their SQL is the shared compiler's
  ([drivine-cypher-spec#235](https://github.com/liberation-data/drivine-cypher-spec/issues/235)), where 5.0 ordered
  text by the database's collation.
- A save checks the stamp, as on the graph engines. A save turned away by a serialization failure (`40001`) or a
  deadlock (`40P01`) is run again.
- Index the id of each class you save: a range index or a uniqueness constraint is a partial index over the label's
  nodes, which finds a node by its id.
- `matches` takes a Postgres regular expression, matched against the whole value.
- A vector index is a pgvector HNSW index over the embeddings of the label's nodes of its size; `loadNearest`, which the
  shared compiler plans, is approximate through it, and exact with no index made, or one of another size than the
  vector's. By cosine it leaves out an embedding of all zeros, which has no cosine, as Neo4j's cosine index leaves one
  out; by Euclidean it measures one as any other. Compiled Cypher's `CALL db.index.vector.queryNodes(name, k, vector)`
  finds the index by its name or an alias in the catalog, by the same rules as on Oracle. It reads the record as it is,
  so an index whose HNSW index was dropped is still found, and measures every node of the label. A graph with no catalog
  has no index to find, and inside a transaction the read runs in a savepoint, so one that fails fails the statement
  alone and the transaction goes on. A full-text index is a trigram index over the text a search
  reads, which narrows the search; `loadMatching` scores the same with it and without it, and reads words, a `"phrase"`,
  `+must`, `-not` and a `prefix*`. A word is a run of letters as Unicode's Alphabetic holds them (with the vowel signs
  of Indic scripts), decimal digits and underscores, as the text's `[[:alnum:]_]` reads it: `m²x` is the phrase `m x`.
  In a phrase a `*` is text, as on Neo4j: `"of sou*"` is the phrase `of sou`.
  It scores by BM25, as Lucene and so Neo4j's full-text index do (`k1` 1.2, `b` 0.75): a term weighs as it is rare among
  the label's nodes, and a text's counts against its length, in characters, beside the label's average. A `prefix*`
  adds the same to every node that holds it, however often and however rare, as Lucene's prefix query does: in
  `kiw* melon`, a node with `kiwi` and no `melon` scores about 0.54 of one with both, as on Neo4j. Scored by the counts
  alone, a common word outweighed the word a query was about, and a long text won by holding more of everything: over
  drivine4j's docs, the top hit was Neo4j's for 6 of 21 queries, and is for 17. How rare a term is comes out the same
  narrowed; only the label's count of nodes and their average length are read from every node of it, and no term is
  matched in that read. A dotted name, as `org.example.models`, is words here, split at
  each dot, as it is on Oracle and SQLite: `example models` finds it, and the name itself is the phrase of its words.
  Neo4j's default analyzer keeps such a name one token, which the whole name finds and `example models` doesn't.
  drivine4j's `FullTextIndexSpec` picks another analyzer there; Drivine for TypeScript doesn't take one yet.

### SQLite

SQLite keeps a graph in a file, with no server: the same tables as Oracle and Postgres, so a file drivine4j or
drivine-python wrote is read and written here, and the other way round. Drivine opens it through Node's own driver,
`node:sqlite`, in Node 22.13 or later; nothing else is installed. Node 22 and 24 print
an `ExperimentalWarning` the first time `node:sqlite` is loaded. Models, the DSL and the object manager are the same as on
the graph engines; `PersistenceManager` runs plain SQL, with cursors and transactions, and Cypher, compiled to SQLite's
SQL as drivine4j compiles it (a cursor runs SQL alone). What Cypher does that SQLite's JSON functions don't, Drivine's
functions registered on each connection do.

**Which SQLite.** From Drivine 5.0, compiled Cypher needs SQLite 3.53.2 or later. On an older one it is wrong or
refused: a float it computes is written to 15 digits (3.53.0 and 3.53.1 still write 15), 3.49 refuses a `CALL` that
groups by a variable it imports, and SQLite before 3.47 refuses the `-> -1` that `last()` and a negative list index
compile to. So a Cypher statement is refused there, with a `DrivineError` that names the SQLite and the Node that
bundles it, before it is compiled. Plain SQL, the schema manager and the object manager, which write SQL, run on SQLite
3.45 or later. The SQLite is the one Node bundles, unless Node was built against the system's:

| Node line | `node:sqlite` without a flag from | SQLite before 3.53.2 | 3.53.2 or later from |
| --- | --- | --- | --- |
| 22 | 22.13.0 | 3.47.2 (22.13.0) to 3.51.3 (22.23.3) | 22.23.4 (3.53.4) |
| 23 | 23.4.0 | 3.47.1 to 3.49.1 | none |
| 24 | 24.0.0 | 3.49.1 (24.0.0) to 3.53.1 (24.18.1) | 24.19.0 (3.53.3) |
| 25 | 25.0.0 | 3.50.4 to 3.51.3 | none |
| 26 | 26.0.0 | 3.51.3 (26.0.0) to 3.53.1 (26.3.1) | 26.4.0 (3.53.2) |

**Which Node.** The SQLite comes with Node, so use a Node whose SQLite writes a float it computes in JSON to 17
significant digits, which read back as it: `json_quote(0.1 + 0.2)` is `0.30000000000000004`. SQLite 3.53.2 does so by
default (3.53.0 and 3.53.1 still write 15), but a build may still write 15, so Drivine asks SQLite rather than reading
its version. Node 22.23.4, 24.22.2 and 26.13, for example, were measured to write 17. A SQLite that writes 15
significant digits, as a build of 3.53.2 may and every one before 3.53.2 does, rounds what it computes, and every value
compiled Cypher gives is JSON: `0.1 + 0.2` comes back as `0.3`, `1.0/3` as `0.333333333333333`, a value passed through
`WITH` and multiplied back as `0.999999999999999` where `1.0` is wanted, and a computed float a statement `SET`s is
stored rounded. Parameters, stored values and Drivine's own functions, such as `pi()`, keep their digits. Drivine
detects this at run time: when it first opens a file, it asks SQLite for `json_quote(0.1 + 0.2)`, and warns once where
the answer is rounded and compiled Cypher is not refused; it runs all the same. The warning is a Node process warning,
so it shows whatever `DRIVINE_LOG_LEVEL` is, and its code is `DRIVINE_SQLITE_ROUNDED_FLOATS`.
`node --disable-warning=DRIVINE_SQLITE_ROUNDED_FLOATS` (or the same in `NODE_OPTIONS`) silences it alone, and
`node --no-warnings` with every other process warning.

| Node, measured | SQLite | `json_quote(0.1 + 0.2)` |
| --- | --- | --- |
| 24.7.0 | 3.50.4 | `0.3`; compiled Cypher is refused, so not warned of |
| 24.16.0 | 3.53.0 | `0.3`; compiled Cypher is refused, so not warned of |
| 22.23.4 | 3.53.4 | `0.30000000000000004` |
| 24.22.2 | 3.53.4 | `0.30000000000000004` |
| 26.13.0 | 3.54.0 | `0.30000000000000004` |

```bash
DATABASE_TYPE=SQLITE
DATABASE_NAME=./data/graph.db          # the path of the file, made if it is not there; the folder must be
DATABASE_DEFAULT_GRAPH_PATH=drivine    # names the graph's tables; this is the default
DATABASE_CONNECTION_TIMEOUT=30000      # how long a statement waits for the file's lock, in ms; this is the default
```

A SQLite store has no host, port, user or password. `:memory:` is refused: each pooled connection would open a database
of its own. The tables are made on the first connection, when they are not there, as on Postgres.

**How a graph is stored.** drivine4j's layout, so the three libraries read one file:
`<graph>_node (nid INTEGER PRIMARY KEY AUTOINCREMENT, labels TEXT, props TEXT, stamp TEXT)`,
`<graph>_edge (eid INTEGER PRIMARY KEY AUTOINCREMENT, src, dst REFERENCES node ON DELETE CASCADE, type, props TEXT)`, and
`<graph>_schema`. Labels and properties are JSON text, not SQLite's binary `jsonb`. Labels are written sorted, with no
character escaped that JSON does not require, because a label is found by its text, `"Label"`, within `labels`. The stamp
is a column. Values are held in store layout 2, a moment as a tagged map of its ISO 8601 text, and a graph an earlier
Drivine wrote is judged, as on [Oracle](#oracle).

**A moment in a time zone by name, and the store's write floor.** SQLite holds a moment in a time zone by name, such
as `datetime('2020-06-01T12:00[Europe/Stockholm]')`, keeping its zone (the tag's `z`); Postgres and Oracle refuse one,
naming it, before anything is written. An earlier Drivine would read such a moment and write it back at its offset,
its zone lost, so before the first statement or save that may write one, Drivine raises the store's write floor: it
makes `<graph>_floor` and a trigger on each update of `<graph>_node` and `<graph>_edge` that calls
`drivine_writes_1()`, a function Drivine registers on each connection and an earlier one doesn't. From then on an
earlier Drivine, drivine4j or drivine-python, or a connection you open yourself without Drivine's functions, is refused
each update of the graph (`no such function: drivine_writes_1`), while its reads, inserts and deletes go on; move it to
a version that writes at this level to update the graph again. The floor is raised before each statement or save that
may write such a moment, idempotently (its statements change nothing where it stands), in that statement's own
transaction just before it: inside your transaction, in it; outside one, in a transaction of the statement's own that
both run and commit in. Nothing of it is remembered, so the floor is in the file exactly where such a write was
committed: a rollback, or a savepoint you roll back, undoes both or neither, and a graph whose floor or tables were
dropped is floored again by its next such write. A store that never holds such a moment has no floor and is as it
was. Compiled Cypher that reads a text as a moment as it
writes may raise the floor though it makes no zoned moment
([drivine-cypher-spec#255](https://github.com/liberation-data/drivine-cypher-spec/issues/255)).

`nid` and `eid` are `AUTOINCREMENT` keys, so the id of a node or relationship that is deleted is never given to another,
within a statement, a transaction or after it, as on Oracle and Postgres: an element id an application holds names the
element it was read from or nothing. SQLite keeps the greatest id each table has given in its own table
`sqlite_sequence`; deleting every row, as a test's cleanup does, leaves it, so ids go on from there. A file whose graph
tables an earlier Drivine made, with `INTEGER PRIMARY KEY` alone, which gives a new row the id of the last one deleted, is
refused on the provider's first connection and every one after it, and before an object manager's first statement over
the graph, with a `ReusedIdsError` that names the graph and the file. There is no migration: make a new file and save
the graph into it again.

**What a transaction gives.**

- One writer at a time. A transaction takes the file's write lock as it begins (`BEGIN IMMEDIATE`), so even one that only
  reads waits for the lock, up to the connection timeout. One that holds the lock longer than five seconds is warned of
  when it ends, committed, rolled back or released.
- A read outside a transaction doesn't wait for a writer: the journal is a write-ahead log, and a read sees what was
  committed.
- A save or a delete outside a transaction that finds the file locked is run again, as one turned away as contended is
  on the other stores.
- A transaction SQLite rolls back itself, as it does on a full disk, an I/O error, running out of memory or a trigger's
  `RAISE(ROLLBACK, …)`, is over: each statement after it, and the commit, is refused, naming the failure, until it is
  rolled back. A unit of work that catches the failure and goes on fails, and keeps none of its writes.
- A commit that fails with SQLite still in the transaction, as one a deferred foreign key left unsatisfied refuses, leaves
  it open to be rolled back, as a unit of work does. A connection is never given back to the pool inside a transaction:
  release rolls back one still open, and closes a connection whose rollback fails.
- Each statement Drivine writes applies whole or not at all: a save is a call of `drivine_write`, a function each
  connection registers, which carries out the save's steps under a savepoint.
- Node's driver is synchronous, so a connection that finds the file locked waits for it by trying again after a pause,
  which leaves the rest of the process running. A connection you open yourself on the file has none of this, nor the
  functions Drivine's statements call.

Notes:

- A statement you write yourself is SQL; parameters are named `$name`, and a statement is bound only the ones it names
  outside quoted text and comments, so the `$t` of a JSON path's `'$."$t"'` is none.
  A statement Drivine writes whose text values are each JSON opens with `/* drivine:json */`, and is read as JSON.
- SQLite's JSON writes an infinity as `9e999`, which reads back as the infinity, and holds no NaN: Drivine's functions,
  and the rows of a `/* drivine:json */` statement, take the map `{"$numberDouble": "NaN"}`, exactly, as NaN, as
  drivine4j does. So a map a statement writes so is NaN too, equal to nothing; one with another key, or another value,
  is the map it is.
- A predicate you write yourself is SQL over the root's row: its `props`, `labels` and `stamp`, e.g.
  `(n.props ->> 'name') = $name`. A property of the root may be written as Cypher writes it, `n.name = $name`, and is read
  as that property, as text, as on Postgres. One whose name begins with `$`, ``n.`$k` ``, is read as it is held, under
  `$$k`. SQLite's own `->>` reads `true` as `1` and a number as a number.
- Each connection registers the functions Drivine's statements call, by drivine4j's names: `drivine_write`,
  `drivine_delete`, `drivine_lower_copies`, `drivine_lower`
  (the shared compiler's, lowering as Neo4j's `toLower()` does), `drivine_similarity` and `drivine_vector_pack` (the
  shared compiler's too, scoring a vector search as the graph engines do, and packing an embedding as a vector index
  holds it), `drivine_regexp_count`, and `regexp`, which SQLite's `REGEXP` calls. It then checks once that
  `drivine_host_version()` gives the shared compiler's version, and refuses a connection where it gives another or is
  missing, naming both versions: its functions are then not the ones compiled SQL calls. A page given no compiler (see
  `useCypherCompiler`) checks nothing.
- A range index or a uniqueness constraint is a partial index, for the nodes of the label, over the property's class
  and key as store layout 2 holds it (a temporal value's kind and sort key, any other value as `->>` reads it), so a
  value is equal only to one of its kind.
  A vector index is a side table of each node's embedding packed as 32-bit floats, with a queue of the nodes written
  since it was caught up, kept by the node table's triggers. `loadNearest`, which the shared compiler plans, measures
  each node of the label that holds an embedding of the vector's size: the nodes the table holds by their packed
  embeddings, and each node queued since by its JSON, so it is right whatever the queue holds. It catches the table up
  first, as a full-text search does (below), and where it can't, it runs as it is, only slower; a cursor runs it as it
  is. A vector of another size than the index's, or an index whose table is gone, measures every node's JSON. Compiled
  Cypher's `CALL db.index.vector.queryNodes(name, k, vector)` finds the index by its name or an alias in the catalog,
  as the catalog is when the statement runs, so an index made with Neo4j's DDL (`CREATE VECTOR INDEX chunk_cos …`) is
  found by that name, and one not made, or dropped, is refused as Neo4j refuses it. It reads the index's table the same
  way, catching nothing up. A vector index an earlier version made, a record alone, is built in place at the next
  `ensure`, keeping its name. A full-text index is an FTS5 table of its label's nodes' words, with its vocabulary, and the
  label's count of nodes and total length, which `loadMatching` scores from by BM25, as Postgres does, and as it would
  score every node of the label, to the last bit. The node table's triggers only queue each node written, so a search
  first catches the table up with the queued nodes, then reads it, both in one snapshot of the file, in a transaction of
  its own or a savepoint inside yours; it runs no catch-up where nothing is queued, so a read-only connection still
  reads the index. Where the catch-up can't write, on a connection that may only read, or where another connection
  holds the write lock or has written since the search's snapshot began, it doesn't wait: the search reads every node of
  the label instead, slower and never stale, and the next search catches up. A cursor, which can't catch the table up,
  reads every node of the label in the same way. After a bulk load, run one search, or `ensure` the index, before serving: the first catches the table up with
  every node written since, at about 37 µs a node. A full-text index made by an earlier version is a record alone, and
  a search of it reads every node of the label, as one with no index made
  ([drivine-cypher-spec#834](https://github.com/liberation-data/drivine-cypher-spec/issues/834)).
- `=~` and `matches` take Java's regular expression, matched against the whole value and read as Java reads it with
  `UNICODE_CHARACTER_CLASS`: SQLite's `regexp` is the shared compiler's matcher, on every runtime, Node and the browser
  bundle alike, not JavaScript's `RegExp`. So `\w`, `\d`, `\b` and `\s` are Unicode's, as on drivine4j, a class's `&&`
  is an intersection, and `\Q…\E`, `\Z`, `\p{…}` and inline flags such as `(?i)` are Java's
  ([#560](https://github.com/liberation-data/drivine/issues/560),
  [#568](https://github.com/liberation-data/drivine/issues/568),
  [#632](https://github.com/liberation-data/drivine/issues/632)). One departure is on purpose, as on drivine4j and
  drivine-python: a POSIX class, `[:alnum:]`, `[:alpha:]`, `[:digit:]`, `[:space:]`, `[:upper:]`, `[:lower:]` or
  `[:punct:]`, is read as Java names it, `\p{Alnum}` and so on, Unicode's, so `[[:alpha:]]` matches `é`, where Java
  reads it as a class of the characters `:`, `a`, `l`, `p` and `h`; a full-text search's patterns, written for Postgres,
  read alike. A pattern Java can't compile is refused with Java's description of the fault (`Bad class syntax`), without
  its index. What the matcher can't match exactly as Java does, it refuses by name (`a lookbehind is not supported on
  this platform; rewrite the pattern without it.`), as the
  [compiler's README](https://github.com/liberation-data/drivine-cypher-spec/blob/main/compiler/README.md#regular-expressions)
  lists them:
  - a lookbehind, and any lookahead but one of literals, classes, alternatives, `$` and `\z` alone, unquantified;
  - a back reference, `\1` or `\k<name>`;
  - a possessive quantifier, and an atomic group, `(?>…)`;
  - `\G`, `\X`, `\R`, `\N{…}` and `\b{g}`;
  - a quantifier on what has no width (`^*`, `(\b)*`), and a quantifier on a quantifier (`a{2}{3}`);
  - a lazy quantifier on a group but `*?` and `??` (`(bc)+?`);
  - a capturing group of fixed length in a group repeated (`(?:(a))*a`), and a group that can match nothing in a group
    repeated (`(?:a(?:b*)*){2}`);
  - groups repeated within each other more than 3 deep;
  - `(?-U)`, `(?-u)` and `(?c)`;
  - and a pattern of more than 2,000,000 characters.
- Text compares and sorts by SQLite's `BINARY` collation, the order of its code points, so a page of mixed-case text is
  in the order Neo4j gives (`B, a, b`), as on Postgres.
- A whole number past 2^53 that a statement gives back is refused by Node's driver; one a save leaves alone keeps its
  digits.

### Cypher on Oracle and Postgres

A Cypher statement given to a `PersistenceManager` on Oracle or Postgres is compiled to SQL over the graph's tables, so
a statement written for a graph engine runs there and gives the same rows. The compiler is the one drivine4j runs, the shared
[`@liberation-data/drivine-cypher-compiler`](https://www.npmjs.com/package/@liberation-data/drivine-cypher-compiler): what a
statement gives on each store, compiled or not, is the shared
[Cypher spec](https://github.com/liberation-data/drivine-cypher-spec), which Drivine's tests run on Neo4j, Postgres
and Oracle. To get started, see [Cypher on a relational database](04-cypher-on-a-relational-database.md#cypher-on-a-relational-database).

```typescript
const names = await pm.query<string>(
    new QuerySpecification(cypherStatement('MATCH (p:Person)-[:KNOWS]->(f) WHERE p.name = $name RETURN f.name')).bind({ name: 'Keanu' })
);
```

- A statement must say it is Cypher: a statement of no language is SQL on these stores.
- The graph's tables are made on the first connection to the store, on Oracle and Postgres alike, so Cypher runs on a
  new store with no object manager.
- A row is one value: the one item a `RETURN` has, or a list of its items when it has more. A node is its properties,
  and so is each node or relationship of a list of them (`collect(n)`, `nodes(p)`); compared, indexed, searched with
  `IN` or iterated, its items are the nodes themselves, so two with equal properties differ.
- A whole number past 2^53 in a row, within a long's range, is a `bigint` of its digits on Postgres, SQLite and
  Oracle, where a JavaScript number would round it ([#735](https://github.com/liberation-data/drivine/issues/735),
  [#737](https://github.com/liberation-data/drivine/issues/737)); a smaller one is a number. The digits are read from
  the source text `JSON.parse` hands its reviver (Node 21 or later); without it, it is rounded. The object manager
  loads one as the model declares the field: a `bigint` where the field is declared one, else a number ([how](05-object-manager.md#1-nodefragment-a-node)).
- A statement that writes (`CREATE`, `MERGE`, `SET`, `REMOVE`, `DELETE`, `FOREACH`) runs as one statement, applied whole
  or not at all: an anonymous PL/SQL block on Oracle, and a function of the session's own (`pg_temp`) on Postgres.
- Variable-length relationships (`-[:R*1..3]->`, `-[:R]->{1,3}`) and quantified path patterns
  (`(a) ((x)-[r:R]->(y) WHERE x.v < y.v){1,3} (b)`) compile. A quantified path pattern's variables are lists of what
  each repetition matched. On Oracle, whose recursive queries read nothing of the row they are in, its `WHERE` and
  properties read no variable from outside it, and hold a subquery only where no variable of its `MATCH` or before it
  is named, and that walks no variable-length relationship or quantified path pattern of its own; on Postgres they may.
  A `rand()` or `randomUUID()` in a variable-length relationship's or a quantified path pattern's map or `WHERE` is
  drawn once for each relationship of each row on Postgres and SQLite, so two paths of one row that step over the same
  relationship share its draw, where Neo4j may draw it for each path: each path matches as often as in Neo4j, but two
  such paths matching together can differ
  ([drivine-cypher-spec#867](https://github.com/liberation-data/drivine-cypher-spec/issues/867)).
  Oracle refuses such a statement.
- A map or a list that holds a node or a relationship (`{x: r}`, `[r, 1]`) compares by what it holds, not by its
  properties, through a `WITH` or a `CALL { … }` too, as on a graph engine. Unwound by `UNWIND`, as a comprehension's
  or a reduce's variable, or carried past a write in the statement, it compares by its properties.
- Lists and maps that hold a null compare item by item, as in Cypher: `[null] = [null]` is null, `[1, null] = [2, null]`
  false, and `IN` compares a value with each item as `=` does, so `2 IN [1, null]` is null. On Oracle, where one holds
  a null, two written as the same JSON are null at once, and any other two are walked by the graph's function
  `<graph>_nulls_equal`, in a statement that writes and the step of a `reduce` too. Where the store has no such function
  (see [Oracle](#oracle)), a read declares it, and a statement that writes, or the step of a `reduce`, compares two such
  values that differ as JSON as false. Lists and maps written out in the statement, `[null] = [1]`, are compared item by
  item everywhere.
- `<`, `<=`, `>` and `>=` order two lists item by item where the statement makes one of them a list (`n.tags < ['b']`).
  Two values whose kind it leaves open, such as two parameters or two properties, compare as null where they hold
  lists. Two maps compare as null, and two that differ do in a list too, where Neo4j orders them. On Oracle, two lists
  so ordered are walked item by item by a function the query declares, so such a comparison is refused in a statement
  that writes and in the step of a `reduce`.
- `CALL db.labels()` and `CALL db.relationshipTypes()` compile, alone or within a query with `YIELD`, and give each
  label and type something has now, read from the nodes and relationships. `CALL db.index.vector.queryNodes` finds a
  vector index by its name, as each store's vector index above says. Any other procedure is refused. A parameter or a
  variable may be named by a keyword (`$limit`, `MATCH (end)`), as in Neo4j.
- Functions of numbers (`exp`, `log`, `sin`, `atan2`, `round` by a mode …) give the floats Neo4j gives, but where Neo4j
  gives NaN or an infinity (`log(0)`, `sqrt(-1)`, `exp(1000)`) the statement fails: JSON holds neither. A float is
  written as Java writes a double, by `toString` and added to a text: `1.0E7`, `1.2E-4`.
- On Oracle, a property that a `RETURN` or a `WITH` returns or passes on (`RETURN n.name`) is read through its text,
  which costs about 2.4 to 3.8 times a plain read: 100,000 rows of `RETURN n.name` take about 490 ms, against 150 ms.
  This works around an Oracle bug, seen on 23.26.3: a string past about 32 KB taken from JSON as JSON, returned or fed
  on into more SQL, crashes the session (ORA-03113, with ORA-00600 [17114] or ORA-07445 in the alert log) over two or
  more rows. Only an item that is the property itself is read so: one inside an item (`RETURN [n.name]`,
  `collect(n.name)`) is read as JSON, as before, and isn't worked around. It goes once an Oracle release no longer
  crashes on the repro in drivine4j's
  [docs/oracle-long-json-string-crash.md](https://github.com/liberation-data/drivine4j/blob/master/docs/oracle-long-json-string-crash.md).
  Such a text still can't be sorted by, grouped by or made `DISTINCT`: Oracle sorts and groups JSON only up to about
  32 KB, and refuses the statement (ORA-40180), leaving the session open.
- On Oracle, writes are worked around for the same bug: a text that a write takes from an unwound parameter's item, or
  from another value of its rows, to write it (`UNWIND $rows AS r MATCH (n {id: r.id}) SET n.a = r.a`, `CREATE (:X {a:
  r.a})`, `MERGE … SET n.a = r.a`) is read from the row's text, at no cost drivine4j measured: 1,000 rows set by one
  statement take as long as before. Any other value, a map set whole by `SET n += r` among them, is read as before. See
  "In a PL/SQL block, from a `JSON` variable" in drivine4j's
  [docs/oracle-long-json-string-crash.md](https://github.com/liberation-data/drivine4j/blob/master/docs/oracle-long-json-string-crash.md).
- On Oracle, so are reads of an unwound item's value: a text that a `RETURN` or a `WITH` gives from an unwound
  parameter's item, or from another unwound list's (`UNWIND $rows AS r RETURN r.a`, `WITH r.a AS a`, `SET n.a = r.a
  RETURN r.a`), is read from the item's text, at about 1.4 times a plain read: 100,000 rows of `RETURN r.a` take about
  800 ms, against 560 ms. Any other value is read as before, and so is a value of a map made of a node's properties and
  not unwound (`WITH n {.a} AS m RETURN m.a`); after a write, which carries its rows on, such a value is read from the
  item's text too. A pattern that matches on such a text (`MERGE (n:X {a: r.a})`) compares it as JSON, which Oracle
  refuses past about 32 KB (ORA-40180), leaving the session open.
- On Oracle, so are reads of a list's item by its place ([#455](https://github.com/liberation-data/drivine/issues/455)):
  an item read by index, by `head()` or `last()`, or after a slice, of a list `split` makes, a stored list, or one a
  `WITH` passes on (`split(n.bio, 'x')[0]`, `head(n.tags)`), is read from the list's text where it is a text, at about
  1.4 to 2.5 times a plain read, as drivine4j measured, and the list is written out whole for it. Any other item is read
  as before, and so is an unwound item. A list made of a long property (`[n.bio, 'y']`) still takes the property out as
  JSON, as above. See "An item of a list, read by its place" in drivine4j's
  [docs/oracle-long-json-string-crash.md](https://github.com/liberation-data/drivine4j/blob/master/docs/oracle-long-json-string-crash.md).
- On Oracle, so are reads of an argument of `coalesce()` that is a property of a node or a relationship
  ([#475](https://github.com/liberation-data/drivine/issues/475)), wherever the `coalesce()` is (`coalesce($p.q,
  n.bio)`, `size(trim(coalesce(n.bio, '')))`, `SET n.a = coalesce(n.bio, '')`): a text of at most 4,000 bytes is read
  as a `VARCHAR2`, at no cost drivine4j measured (20,000 rows take 72 ms either way), and a longer one through its text.
  Any other value is read as before, and so is a value of a map (`coalesce(m.a, 'z')`). In a step of `reduce()`, where
  a node arrives as JSON, the property is still taken out as JSON and can close the session
  ([#516](https://github.com/liberation-data/drivine/issues/516)). See "An argument of
  `coalesce()`" in drivine4j's
  [docs/oracle-long-json-string-crash.md](https://github.com/liberation-data/drivine4j/blob/master/docs/oracle-long-json-string-crash.md).
- On Oracle, a text past 4,000 bytes is measured, cut, changed, searched, reversed and added to whole (`size()`,
  `toUpper()`, `substring()`, `replace()`, `split()`, `reverse()`, `STARTS WITH`, `CONTAINS`, `=~`, `+` …): Oracle reads
  a text out of JSON as a `VARCHAR2` of at most 4,000 bytes, so a longer one is read again as a CLOB, and a short one
  isn't. `CONTAINS` looks for a text past 32,767 UTF-16 units, which `INSTR` refuses (ORA-22828), by comparing it whole
  at each place its first 1,000 units are ([#457](https://github.com/liberation-data/drivine/issues/457)), over an
  aggregate's result too (`head(collect(n.t)) CONTAINS $x`), whose aggregates are worked out first
  ([#414](https://github.com/liberation-data/drivine/issues/414)). A property such a function reads is read from the
  properties by its own path, which costs about a quarter more on short texts, and a `+` that may put texts together costs about a tenth more, as drivine4j measured.
  A text literal past 4,000 bytes is written as CLOBs put together, where Oracle refused it as one literal (ORA-01704,
  [drivine4j#419](https://github.com/liberation-data/drivine4j/issues/419)). `size()` of a text past 4,000 bytes counts a
  character past U+FFFF as two, as `LENGTH` of a CLOB counts UTF-16 units, where a shorter text's counts characters
  ([drivine4j#729](https://github.com/liberation-data/drivine4j/issues/729)).
- On Oracle, two texts are compared (`=`, `<>`, `<`, `>=`, `IN` …) as `VARCHAR2`s, and as CLOBs with `DBMS_LOB.COMPARE`
  where either is past 4,000 bytes ([#469](https://github.com/liberation-data/drivine/issues/469)). As JSON, `=` of a
  text past about 32 KB was refused (ORA-40180), even `n.bio = 'abc'` where one node's bio was that long, and `<` of
  one read from the store over two rows or more crashed the session (ORA-03113), as the bug above did. A property
  compared so is read by its own path, and such a query carries `NO_JSON_TABLE_TRANSFORM` (see below). Beside a
  number, a truth value or a short text the statement gives or writes, a list or a map it writes, or an `IN` of such
  items, only the other side is read for its kind (`n.name = $x`, `n.name = 'abc'`, `n.name IN $names`), and beside a
  single value it writes, a list or a map is not equal and isn't compared as JSON. Where no item of an `IN` the
  statement gives or writes, none a list or a map, is equal, the answer is null where they hold a null and else false, and the value isn't read again for its nulls, which
  took a text past 32 KB out as JSON and crashed the session
  ([drivine4j#475](https://github.com/liberation-data/drivine4j/issues/475)). A statement
  that writes, and the step of a `reduce`, which run as PL/SQL, compare as JSON, as before, and refuse a text past
  32 KB: there a CLOB read from an unwound row's JSON crashed the session. A list or a map that holds such a text is
  compared as JSON anywhere, and refused. Between two texts, either past 4,000 bytes, that first differ where one has a
  character past U+FFFF and the other one from U+E000 to U+FFFF, the order is the other way round from Cypher's, as a
  CLOB compares by UTF-16 units. See "Two texts, compared" in drivine4j's
  [docs/oracle-long-json-string-crash.md](https://github.com/liberation-data/drivine4j/blob/master/docs/oracle-long-json-string-crash.md).
- On Oracle, an `OPTIONAL CALL` or an `OPTIONAL MATCH` is joined `ON 1 = 1`, where Postgres joins `ON TRUE`. This works
  around an Oracle bug, seen on 23.26.3: in a scalar subquery, as a `COUNT { … }` is compiled, a join `ON TRUE` is
  refused (ORA-00907) or crashes the session (ORA-03113, with ORA-07445 in the alert log)
  ([#377](https://github.com/liberation-data/drivine/issues/377)). It goes once an Oracle release no longer fails the
  repro in drivine4j's
  [docs/oracle-on-true-in-scalar-subquery-crash.md](https://github.com/liberation-data/drivine4j/blob/main/docs/oracle-on-true-in-scalar-subquery-crash.md).
- On Oracle, a compiled query that reads the graph's node or relationship table twice or more, and each query of a
  write that does, carries the hint `NO_JSON_TABLE_TRANSFORM`. This works around an Oracle bug, seen on 23.26.3:
  Oracle's JSON table transformation reads several JSON values of one node's row by one `JSON_TABLE`, and so rewritten
  beside another node's table the query lost that node's label and property tests, giving rows its pattern doesn't
  have and values of the wrong node, or crashing the session (ORA-03113)
  ([#435](https://github.com/liberation-data/drivine/issues/435)). A query of one table carries no hint, but where it
  compares a property as a text (see above): there the transformation lost the property's reads beside a quantifier's
  subquery.
- On Oracle, a compiled node compared with a node (`c = q`, `c <> q`, `c IN [q]`), or an id with an id
  (`id(c) = id(q)`), compares their keys with `+ 0` on one side and again the other way round,
  `(n4.nid = n2.nid + 0 AND n2.nid = n4.nid + 0)`, so either node is still read by its key. This works around Oracle
  rewrites, seen on 23.26.3, of a key equal to a key: Oracle dropped the later node's join and tested its label in a
  form that misses a node with more than one label, or read the other node by the key of a node it had dropped, and
  gave no rows ([#596](https://github.com/liberation-data/drivine/issues/596),
  [#598](https://github.com/liberation-data/drivine/issues/598)).
- On Oracle, a compiled `DELETE` that reads the ids it deletes from its match
  (`DELETE FROM … WHERE nid IN (SELECT n1.nid + 0 …)`) reads the key with `+ 0`. This works around an Oracle rewrite
  of the same family, seen on 23.26: Oracle unnested `nid IN (SELECT n1.nid FROM <nodes> n1 WHERE <label test>)` into
  the table itself and found no rows, so `MATCH (g:Gone) DETACH DELETE g` deleted nothing
  ([#612](https://github.com/liberation-data/drivine/issues/612),
  [drivine4j#587](https://github.com/liberation-data/drivine4j/issues/587)).
  That subquery also tests each node's labels by their text, which the index over labels can't answer, in a
  `LATERAL`'s query too: planned with the index, Oracle crashed the session (ORA-03113, with ORA-07445
  `[qjsnmvFindOpt()+16]` in the alert log) on `MATCH (a:X) OPTIONAL MATCH (a)-[r:R]->(:X {k: 2}) DELETE r`, and on
  the `DETACH DELETE` of an optional match's node, after transactions that deleted and read nodes of the label had
  rolled back. The hint `NO_ADAPTIVE_PLAN` did not prevent it: each session already plans without adaptive plans, and
  the crash came as often with it, or with `NO_INDEX`. The subquery then reads the node table whole, once
  ([#612](https://github.com/liberation-data/drivine/issues/612),
  [drivine4j#595](https://github.com/liberation-data/drivine4j/issues/595)).
- On Oracle, a compiled node with a label whose key a `WHERE` sets equal to another node's (`a = b`, `id(b) = id(a)`,
  as a condition the row must pass, not under `NOT` or beside an `OR`) tests its labels by their text, which the index
  over labels can't answer, where the other node is found by a label, properties, a relationship or its id: Oracle
  then reads it by its primary key. With the index's form, Oracle 23.26 read that index again for each row of the
  other node, so `MATCH (a:Big) MATCH (b:Big) WHERE a = b` took 1.5 s over 4,000 nodes, growing with their square, and
  takes about 10 ms now ([#606](https://github.com/liberation-data/drivine/issues/606)). A query that holds such a
  test carries the hint `OPT_PARAM('_optimizer_use_feedback' 'false')`: Oracle 23.26's statistics feedback otherwise
  planned the second and third runs of a new cursor again from what the first run found, and read the node the slow
  way, 1.5 s each over 4,000 nodes ([#614](https://github.com/liberation-data/drivine/issues/614)). The earlier of two
  such nodes keeps the index's form, and so does a node equal to one found by nothing else
  (`MATCH (a) MATCH (b:Rare) WHERE a = b`), where the index is the way in.
- On Oracle, a node with a label that a compiled pattern finds by a property (`MATCH (n:Person {id: $id})`, `UNWIND
  $rows AS row MATCH (n:Person {id: row.id})`) is read through the label's range index, or a uniqueness constraint over
  the property alone, where the graph has one: the connection tells the compiler of the graph's labelled indexes (its
  `indexedProperties`), as the graph's catalog lists them, read again a minute later or once this process makes or drops
  one ([#753](https://github.com/liberation-data/drivine/issues/753)). Without one, the node is compared by the property
  as JSON alone, and Oracle reads the label's nodes to find it. With one, it compares
  the node as JSON and, beside that, as that index reads it, so Oracle finds the node through the index; its labels
  are tested by their text, and an `UNWIND` whose item is compared so carries the hint `CARDINALITY(<alias> 10)`, as
  Oracle takes a list given as a value for 8,168 rows and hashed every node of the label to them. Compared as JSON alone, inside a `CASE`, even a parameter's value read every node of the
  label, once for each row of an `UNWIND` ([#636](https://github.com/liberation-data/drivine/issues/636),
  [drivine4j#617](https://github.com/liberation-data/drivine4j/issues/617)). A row's value that may be a list, such as
  one worked out, is let through to the JSON comparison too, which Oracle reads no index beside; one a parameter gives,
  or a list written of literals, maps, lists and parameters, as APOC's export writes its rows, is known to hold none
  where it holds none. An empty text, and one past 4,000 bytes, are compared as JSON alone, as the index holds no text
  for them. A node found after a `WITH` that groups is compared as JSON alone (below).
- On Oracle, a node a compiled `MATCH` finds after a `WITH` that groups its rows (one that aggregates or is
  `DISTINCT`, or a `WITH` after one) tests its labels by their text, which the index over labels can't answer, in its
  pattern and in a `WHERE` such as `WHERE m:Movie`. With the index's form, Oracle 23.26 sometimes crashed the session
  building the statement's cursor (ORA-00600 `[QJSNMV_GET_MVI_MD:2]`, NJS-500 to the client), on `MATCH
  (p:Person)-[r:ACTED_IN]->() WITH p, collect(DISTINCT [r]) AS l, count(DISTINCT [r]) AS n MATCH
  (p)-[r2:ACTED_IN]->(:Movie {title: 'The Matrix'}) RETURN …`, while other sessions made and dropped tables with
  indexes of their own ([#620](https://github.com/liberation-data/drivine/issues/620),
  [drivine4j#320](https://github.com/liberation-data/drivine4j/issues/320)). Such a node is mostly found by its key,
  from a node the `WITH` passed on; one found by its label alone is read from the whole node table. The nodes before
  the `WITH`, a `WHERE`'s label test of a node the `WITH` passed on, and every other read keep the index.
- On Oracle, a list worked out on each row by a subquery (`keys(n)`, `[i IN range(1, k) | i]`, `[(p)-->(q) | q.name]`)
  is read from a derived table inside a lateral view. This works around an Oracle bug, seen on 23.26.3: a subquery
  that reads the row, in the select list of a lateral view that begins a subquery's `FROM`, was worked out once for
  the statement and not for each row, so `WHERE 'b' IN keys(n)` found nothing
  ([#448](https://github.com/liberation-data/drivine/issues/448)).
- On Postgres, float arithmetic, `sum()` and `avg()` are worked out in doubles, as Neo4j works them
  ([drivine-cypher-spec#793](https://github.com/liberation-data/drivine-cypher-spec/issues/793)): `0.1 + 0.2` is
  `0.30000000000000004`, and an integer's arithmetic stays exact. A float's text carries no trailing zeros:
  `toString(4.0 / 2)` is `"2.0"`.
- On Postgres, text is compared and sorted by its code points, as Cypher does (`B, a, b`), not by the database's
  collation: in the `C` collation, whose byte order is code point order in a UTF-8 database, as `initdb` and Postgres's
  images make one. In a list the statement makes, such as `ORDER BY [n.last, n.first]`, a text is ordered by its code
  points over its first 500 characters, and past them by the database's collation. A list read from a property, and a
  map, still order the texts in them by the database's collation (`ORDER BY n.tags`).
- Cypher the compiler doesn't take is refused by name before the store is sent anything, e.g. `A path variable in
  CREATE or MERGE is Cypher, and is not compiled to SQL yet.`
- A value whose kind the statement fixes (a literal, a list or a map written, or a variable a `WITH` binds to one) is
  refused where an operator or a function takes another kind, as Neo4j refuses it when it plans the statement:
  `RETURN 123 AND true` fails with `AND takes a truth value, not an integer, as in Neo4j.`, and so do
  `WITH 123 AS x RETURN x.num` and `RETURN 1 IN 'foo'`. A step of 0 in `range()`, written or given, a parameter given
  as the index of a list or a map written that isn't indexed by its kind, and a map, or a list of maps or of lists,
  written as a property in `SET`, `CREATE` or `MERGE`, are refused too, though Neo4j fails on them only when a row
  reaches them. Such a value given as a parameter, or a list of more than one kind, fails the statement as its row is
  written, as on Neo4j, and nothing is stored
  ([drivine4j#820](https://github.com/liberation-data/drivine4j/issues/820)). A parameter given a value of another
  kind than `AND`, `OR`, `XOR`, `NOT`, `IN` or a property takes, a temporal value aside, is refused too, as Neo4j
  refuses it: `RETURN $p AND true`, `RETURN 1 IN $p` and `RETURN $p.num` with `p` 1. A value whose kind is known only
  when the row is read, such as a property or an unwound item, is compiled. Read as a predicate (a `WHERE`, `NOT`,
  `XOR`, a `CASE`'s `WHEN`, or a list's or a quantifier's filter) where it turns out no truth value, it is null, so a
  `WHERE` keeps no row for it, and so is a parameter read so by a `WHERE`, a `WHEN` or a filter. Neo4j fails there on a
  number, a text or a temporal value, reads a list as whether it holds an item, and a map as true
  ([drivine4j#420](https://github.com/liberation-data/drivine4j/issues/420)). A SQL store can't fail as Neo4j does: it
  may read the value for a row the statement's other conditions exclude
  ([drivine-cypher-spec#453](https://github.com/liberation-data/drivine-cypher-spec/issues/453)). Elsewhere, where it
  is of the wrong kind, the statement may give null or a truth value where Neo4j fails or gives another value, as
  `n.v AND true` gives null of a number, or, as the list of an `IN`, fail as the store reads it. A variable used as two
  kinds is refused, as Neo4j refuses it: `MATCH (a)-[a]->()` fails with `a is a node, and is used as a relationship: a variable is of one kind, as in Neo4j.`
  So is one a pattern makes where it is bound already: `MATCH (a) CREATE (a)`, a path variable bound before its
  `MATCH`, or a relationship variable bound as something else. A pattern used as an expression, which tests for a
  match and binds nothing, is refused where it names a variable not bound before it, as Neo4j refuses it:
  `MATCH (n) WHERE (n)-[r]->() RETURN n` fails with `r is not defined: a pattern used as an expression binds no new
  variable, as in Neo4j. …`, where `EXISTS { (n)-[r]->() }` may bind one. So is `size()` of a pattern,
  `size((a)-->())`: `COUNT { … }` counts its matches.
- `truncate` takes each unit Neo4j does, from `millennium` to `microsecond`, and a map of fields to set on the value
  cut short (`date.truncate('month', d, {day: 2})`), but not yet a nanosecond, a week's or a quarter's field, or a
  named zone.
- A temporal parameter, one of the Neo4j driver's (`Date`, `Time`, `LocalTime`, `LocalDateTime`, `DateTime`,
  `Duration`) or of `Temporal`, is bound as that kind of value, as on Neo4j. A datetime in a named zone is bound at its
  offset, the zone dropped, as the store holds a datetime's offset and not its zone; one with a zone and no offset is
  refused by name ([#767](https://github.com/liberation-data/drivine/issues/767)). So is one at an offset with
  seconds (a zone's local mean time, `-00:44:30`), as the store holds an offset to the minute
  ([drivine-cypher-spec#357](https://github.com/liberation-data/drivine-cypher-spec/issues/357)).
- A temporal value is its ISO 8601 text, where a graph engine's driver gives a value of its own. A year is numbered as
  Neo4j and ISO 8601 number it on every SQL store, where Oracle and Postgres keep no year 0: `0000` is 1 BC and `-0044`
  is 45 BC, made, read, worked out, truncated, written and read back
  ([#511](https://github.com/liberation-data/drivine/issues/511)). On Oracle and Postgres a stored value whose year is
  1000 or later is read as before; one of an earlier year is read by its era, so a statement that reads a stored date or
  moment compiles to SQL up to three and a half times as long (a filter on a stored date, 979 characters on Oracle and
  703 on Postgres before, is 2,805 and 2,211, and 1,721 on Oracle where the store keeps `<graph>_era`), and in
  drivine4j, which compiles the same SQL, an aggregate of temporal arithmetic runs 8 to 10% slower (a `truncate` on
  Postgres, about 16%). SQLite's calendar, Drivine's functions, numbers years so already. Oracle counts days before
  1582-10-15 by the Julian calendar, so the day of the week, the ISO week,
  the day of the year and a leap day of such a date are not Neo4j's. On every SQL store, two stored values BC compare by
  their text, which orders them backwards ([#415](https://github.com/liberation-data/drivine/issues/415)); on SQLite,
  whose timestamps are texts, so do two the statement makes. A JavaScript `Date` BC given as a parameter is written with
  six digits of its year, as `toISOString` writes it (`-000044-03-15T…`), which the stores don't read as that year: give
  its ISO text, `-0044-03-15T…`, to `datetime()`. A zoned value the statement makes sorts as its moment (`ORDER BY
  datetime(n.at)`); one read as a property sorts as its text, and so does a map that holds one. A list of them, or a
  list of lists of them, sorts item by item so in an `ORDER BY`, `min` and `max`. Oracle reads by their places, not with
  `JSON_TABLE`, the items of a list that holds temporal values the statement makes, at any depth: a list of them, a list
  of lists or of maps of them (`collect(DISTINCT [l, l])`), one a `CASE`, `coalesce` or `reduce` may give, or one taken
  back out of a map; and the keys of any map, which `keys` reads from a list Oracle makes of them. Oracle 23 takes many
  seconds, or minutes, to parse a `JSON_TABLE` over a list worked out item by item with temporal arithmetic (`[i IN
  range(1, 10) | t + duration({minutes: i})]`), and neither a query timeout nor a kill ends the parse
  ([drivine4j#331](https://github.com/liberation-data/drivine4j/issues/331),
  [drivine4j#347](https://github.com/liberation-data/drivine4j/issues/347)). Other lists keep `JSON_TABLE`, which is
  about ten times as fast for a short list; read by their places, the keys are faster than `JSON_TABLE` gave them.
- A parameter is bound as JSON, so a number that is whole is a whole number, though it was written `2.0`:
  `toString($f)` of it gives `'2'`, where Neo4j, which the driver sends a number to as a float, gives `'2.0'`.
