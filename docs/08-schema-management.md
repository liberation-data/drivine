## Schema Management (Indexes & Constraints)

Drivine manages range indexes, uniqueness constraints, vector indexes and full-text indexes on Neo4j, Memgraph,
FalkorDB, Oracle and Postgres. `ensure` is idempotent and drift-aware, and the engines' differences (DDL, introspection,
FalkorDB's constraint commands) are handled for you. Declare nothing, and pay nothing.

### Imperative

```typescript
await gom.indexes.ensure(vectorIndex('Proposition', 'embedding', 1536));
await gom.indexes.ensure(rangeIndex('Proposition', 'contextId'));
await gom.indexes.ensure(rangeIndex('Message', ['sessionId', 'createdAt']));   // composite
await gom.indexes.ensure(fullTextIndex('Chunk', 'text'));
await gom.indexes.ensure(fullTextIndex('Entity', ['name', 'description']));
await gom.constraints.ensure(uniquenessConstraint('ChatSession', 'sessionId'));
```

A uniqueness constraint can name the property its nodes are identified by, for a violation's sample:
`uniquenessConstraint('ChatSession', 'sessionId', { nodeIdProperty: 'id' })`. It plays no part in what is made. A
catalog read from fragments sets it from the `@NodeId`.

Schema statements run outside any transaction. On Neo4j and FalkorDB, which build an index in the background, `ensure`
and `recreate` return only once the index is built: one made, or a matching one found there, as one another process
made a moment ago. On Neo4j a write of a value too large for an index still being built fails the build, or, committed
just as the index comes online, stops the database; a FalkorDB index still being built answers queries with only the
rows it holds so far. Waiting fixes that for the indexes Drivine's `ensure` makes and finds, but an index made some other
way can still give partial rows on FalkorDB until it is `OPERATIONAL`. The wait is at most `indexBuildTimeout` (60
seconds unless set; see the options below). An index whose build failed is an error with the engine's reason (drop it,
and ensure it again once the data is put right), and so is one still being built when the time is up, which is left
building. Applied by the schema manager (`enforce`, `recreateAll`, `ensure`), it is a problem of its owner: under
`FAIL_FAST`, the default, it fails the owner once the owner's other items are applied, listing each such
index as `BUILD FAILED` or `STILL BUILDING`, and the owner's marker is not recorded, so the next `enforce` applies its
items and waits again. Under `WARN` it is logged so, naming the index and giving the engine's reason, and the rest goes
on; the item is reported as what was done (`CREATED`, `ALREADY_MATCHING` or `RECREATED`), the index is left as it is,
to finish building or to stay failed, and it is waited for again on the next apply. An error reading the index's state
(a connection lost) is thrown as it is. Where a constraint's index covers the properties already, Neo4j makes no other
and there is nothing to wait for. `gom.indexes` waits 60 seconds, as drivine4j's index manager does, and throws either. Neo4j's `CREATE CONSTRAINT`
returns once its index is built, so a constraint is not waited on; FalkorDB's is (see below), and so is the range index
it needs first.

On Postgres and Oracle, `ensure` builds an index so that writes to the graph go on while it is built: on Postgres a
range, vector or full-text index is made `CREATE INDEX CONCURRENTLY`, and a uniqueness constraint's index
`CREATE UNIQUE INDEX CONCURRENTLY`; on Oracle a range index is built `ONLINE`. On Oracle a uniqueness constraint's
indexes block writes while they are built, as before, and so does the index a `recreate` builds beside the old one on
both. Where the store can't build online (Oracle without Enterprise Edition, `ORA-00439`), the index is built by a
statement that blocks writes, said once at `WARN`. A Postgres build cut short, or one the data refuses, leaves its index
invalid; the next `ensure` drops it and builds it again
([drivine-cypher-spec#381](https://github.com/liberation-data/drivine-cypher-spec/issues/381)).

Ensures of one item at once on Postgres, as replicas booting together run them, take turns
([drivine-cypher-spec#382](https://github.com/liberation-data/drivine-cypher-spec/issues/382)). Before it builds or
drops an item's index, an `ensure` claims its turn, a `CLAIM:<kind>` row of the graph's schema table that no listing
reads, and gives it up once done, made or failed. While another session holds the turn it waits, for 60 seconds at most,
then reads the store again, finding the item where the other session made it, and ensures it without its turn where the
wait ran out, said at `INFO`. A claim older than 60 seconds, with no online build under way on the node table, is taken
over at once, as its session ended without giving it up. An `ensure` that finds another session's build of the index
under way waits for it and reads how it ended, rather than take the index as made or drop it as invalid, so a constraint is never reported `CREATED` or `ALREADY_MATCHING` over an index that isn't there,
is still being built, or enforces nothing. Postgres can cancel one of two online builds on the same table as a deadlock;
that `ensure` waits until no build is under way there and runs again, up to 3 times. An online build waits for each
transaction older than it, so a `REPEATABLE READ` or `SERIALIZABLE` transaction left open holds it up until it ends.

Each statement an `ensure` runs is run once, on every store, as drivine4j runs it: Drivine doesn't run it again where
the store turns it away for another session's (a deadlock, a lock another session holds, FalkorDB's write in progress).
What comes next is the schema planner's, the same in every Drivine library: it takes turns with another session and
waits out its build, as above, and otherwise throws the store's error
([#830](https://github.com/liberation-data/drivine/issues/830)).

`ensure` returns a result whose `status` is:

| Status | Meaning |
|---|---|
| `CREATED` | Nothing existed, and the item was made. |
| `ALREADY_MATCHING` | A matching item exists; nothing changed. |
| `DRIFT` | An item exists with a different shape, such as other vector dimensions. Nothing changed: `recreate(spec)` replaces it. |
| `VIOLATION` | Constraints only: the data breaks it. A sample of the keys held more than once is included, each its `properties`, the `count` of nodes that hold it, and `nodes`: as many of them as the sample size at most, each its `elementId` (the engine's own id) and the constraint's `nodeIdProperty`. |
| `BLOCKED_BY_INDEX` | Constraints only, on Neo4j: a plain range index over the same label and properties is in the way of it, and is named in `index`. Nothing changed: `ensure(spec, sampleSize, true)` drops the index and makes the constraint, whose own index serves the same lookups. A key held more than once keeps the index, as a `VIOLATION`. |
| `RECREATED` | From `recreate(spec)`: the old item dropped and the new one made. |

The data is read once the engine refuses the constraint: a key held more than once is a `VIOLATION`, as in drivine4j,
and a refusal no repeated key bears out is thrown. A sample size of 0, as in `ensure(spec, 0)`, still reads it, and gives
a `VIOLATION` with an empty sample. FalkorDB doesn't refuse one: it builds it in the background and marks the build
failed. Drivine then drops the failed constraint, which enforces nothing, and reads the data alike. A build that fails with no key held more than once throws. Once the
data is clean, `ensure` makes the constraint. A constraint FalkorDB already lists as failed, or still under
construction (another process's build, or an earlier run's), is not taken as `ALREADY_MATCHING`: one under construction
is waited on, and matches once built, and a failed one is dropped and made again. `drop(spec)` also removes a constraint
FalkorDB failed to build.

A `VIOLATION`'s `sample` is a breaking change from 3.2. Each entry used to be the repeated value itself: one property's
value as it is, or several properties' values as a list. Each entry is now a `ViolatingKey`, and the value is in its
`properties`.

**Pinning a vector index.** Only the dimensions and similarity are always sent; the rest is the engine's choice, and
engine defaults change between versions. Pin the HNSW shape portably, and anything engine-specific as an engine option:

```typescript
@VectorIndex({ similarity: 'COSINE', hnswM: 32, hnswEfConstruction: 200 }) embedding?: number[];

vectorIndex('Proposition', 'embedding', 1536, 'COSINE', {
    engineOptions: [neo4jVectorOptions({ quantizationEnabled: false }), falkorDbVectorOptions({ efRuntime: 20 })]
});
```

An unpinned parameter is never reported as drift; a pinned one the engine contradicts is.

### Declarative: Decorators

```typescript
@NodeFragment({ labels: ['Proposition'] })
export class PropositionNode {
    @NodeId() @RangeIndex() @Unique() id: string;
    @RangeIndex() contextId: string;
    @VectorIndex({ similarity: 'COSINE' }) embedding?: number[];
    @FullTextIndex() body: string;   // also what loadMatching searches
}

// composite declarations go on the class
@NodeFragment({ labels: ['Message'] })
@RangeIndex({ properties: ['sessionId', 'createdAt'] })
@Unique({ properties: ['sessionId', 'sequence'] })
@FullTextIndex({ properties: ['subject', 'body'] })
export class MessageNode { /* … */ }
```

A field may carry several of these, as `id` does: each is made. A subclass that decorates an inherited field again
replaces all of its superclass's declarations on it.

`@RangeIndex({ ignoreCase: true })` and `@Unique({ ignoreCase: true })` on a `@CaseInsensitive` field are made over the
lowercased copy a save keeps of it, so they serve `eqIgnoreCase` and refuse two values that differ only in case.
Ensuring one fills the copies in first. See [Lookups That Ignore Case](05-object-manager.md#lookups-that-ignore-case).
The object manager keeps the copy in step, but Cypher you send yourself doesn't: set the copy in the same statement, or
`recreate` the index, or `drop` and `ensure` the constraint, afterwards to fill it in again
([how](05-object-manager.md#cypher-of-your-own)).

### Declarative: Catalogs, Enforced at Startup

Give the module a schema, and it is enforced before the application starts, indexes before constraints:

```typescript
DrivineModule.withOptions({
    connectionProviders: [DatabaseRegistry.buildOrResolveFromEnv()],
    schema: {
        catalogs: [
            // vector dimensions come from your embedding model, at run time
            SchemaCatalog.fromFragments(() => embeddings.dimensions, PropositionNode, MessageNode),
            SchemaCatalog.of(rangeIndex('Session', 'lastActivityAt'), uniquenessConstraint('Session', 'id'))
        ]
    }
});
```

Without Nest, enforce the schema yourself before the application serves:

```typescript
await new SchemaManager(graphObjectManagers, { catalogs: [/* … */] }).enforce();
```

A catalog's `items` give each declaration once, its indexes before its constraints, as drivine4j's catalogs give them,
so that each library plans the same schema from the same declarations. Catalogs merge, identical declarations count
once, and conflicting ones for the same kind, label and properties fail
startup. A catalog applies to every database that supports schema, unless you narrow it:
`.forDefaultDatabase()`, `.forDatabase('users')` or `.forDatabases('a', 'b')`. A named target is strict: an unknown
database, or one without schema support, fails startup.

**A fragment's `@NodeId` gets a range index.** Each save, and each load by id, finds its node by the `@NodeId` property
under the fragment's primary label, and with no index over it a store reads every node of the label. So `fromFragments`
gives each fragment with a `@NodeId` a range index over that property, after the indexes it declares, unless an item
declared serves it: a range index over that property alone, or a uniqueness constraint over it alone, neither ignoring
case, from any fragment of the catalog, or any other catalog (or item given to `ensure`) the `SchemaManager` applies on
that database. It is an item like any other, made by `enforce` and listed in the owner's marker. Once made, it stays when
a `@Unique` is later declared on the id (reported as an orphan of its owner), and on Neo4j it is in the way of that
constraint (`BLOCKED_BY_INDEX`): enforce once with `replaceBlockingIndex: true`, or drop the index first. drivine4j and
drivine-python give the same index, so a store indexed by one is up to date for the others. To go without it:

- one fragment: `@NodeFragment({ labels: ['Person'], nodeIdIndex: false })` (of that class alone: a subclass is given
  the index unless it says so too);
- one catalog: `SchemaCatalog.fromFragments(...).withoutNodeIdIndexes()`;
- every catalog a manager is given: `schema: { catalogs, indexNodeIds: false }`.

A fragment never read into a `SchemaCatalog` gets none. A fragment whose `@NodeId` no index serves, under any of its
labels, is warned of once per database, at WARN (set `DRIVINE_LOG_LEVEL=WARN` to see it), naming the label, the property
and the fix, and the database where there is more than one: after an `enforce` (or `recreateAll`), from what it lists of
the store, or, where no `SchemaManager` with a catalog is built, 30 seconds after the fragment's first use, unless a
range index or uniqueness constraint over the `@NodeId` alone, not ignoring case, under one of its labels, was ensured
by hand through `indexes` or `constraints` by then. A fragment
some catalog was read from (with `fromFragments`, its default index on or off), or under whose labels some catalog has
an item, is checked on the databases those catalogs are for, and on each database it is saved, loaded, counted,
searched, deleted, related (`edges`) or grouped (`groups`) through a manager of, itself or in a view that holds it, from
its first use there; any other fragment is checked on every database. The check never reads the store in a save, and
never fails one.

A vector index in a catalog over a fragment field that has no `@VectorIndex` fails too, naming the class, the field and
the spec. Without the decorator FalkorDB stores the field as a plain list, and `loadNearest` finds no index for the
fragment. Declare both when a catalog spec tunes the index. The check runs when `SchemaManager` applies the catalog, or
is given the spec by `ensure`, and when the fragment class is first used. A field is matched by the property it's stored
under, on any of the fragment's labels. Only fields the class decorates or initializes can be seen, so
`embedding?: number[]` with neither isn't checked, unless the compiler emits class fields (`useDefineForClassFields`,
the default from target ES2022). A spec for a label no fragment maps, and one given to
`indexes.ensure` directly, aren't checked either.

| Option | Meaning |
|---|---|
| `mode` | `FAIL_FAST` (the default) throws on drift, a violation, an index in the way of a constraint, or an index whose build failed or did not end within `indexBuildTimeout`; `WARN` logs it and carries on. |
| `indexBuildTimeout` | How long, in milliseconds, an index Neo4j or FalkorDB builds in the background is waited on to be built. Defaults to 60,000. |
| `recreateOnDrift` | Destructive: replace an item whose shape drifted. |
| `recreateOnStartup` | Destructive: drop and make every declared item on every startup. |
| `replaceBlockingIndex` | Destructive: drop a plain index in the way of a uniqueness constraint (Neo4j) and make the constraint in its place. |
| `violationSampleSize` | How many keys held more than once a violation reports, and how many of each one's nodes; 0 reports none, though the data is still read to confirm a violation, which then has an empty sample. Defaults to 10. |
| `enabled` | `false` skips the startup run; `SchemaManager` can still be injected. |
| `indexNodeIds` | `false` applies the catalogs without the range index each fragment's `@NodeId` is given by default, leaving only what is declared. Defaults to `true`. |

`SchemaManager` is injectable, to change the schema as the application runs: `enforce()` is safe to call again, and
`recreateAll()` drops and remakes every declared item.

The manager reads its catalogs once, when it is built: a catalog made later isn't seen, and a later `enforce()` applies
the same list. Schema known later is given to `ensure` (below). With nothing to apply, in its catalogs or given to
`ensure`, it says so at info level: `Schema management found no SchemaCatalog` when it was given none, or
`found 2 SchemaCatalog(s), all empty: 'dice', unnamed` when every one came out empty. So a missing index can be traced
to a catalog that never arrived.

### Schema Known Only at Runtime

Some schema can't be in a catalog, because it isn't known when the catalogs are read: a vector index whose dimensions
arrive with an embedding model configured after startup, or an index for each label a tenant declares. Give it to
`ensure`, under the owner it belongs to:

```typescript
await schemaManager.ensure('dice', vectorIndex('Proposition', 'embedding', model.dimensions));
```

With Nest, inject `SchemaManager`. The module provides one only when given `schema`, so an application whose schema is
all known at runtime gives it `schema: { catalogs: [] }`.

The items join what that owner's catalogs declared, for the life of the manager, and are applied as `enforce` applies
the owner's:

- **Under the same options.** `mode`, `indexBuildTimeout`, `recreateOnDrift`, `replaceBlockingIndex` and `violationSampleSize` apply. Only
  the items given are applied, and the results come back by database. `ensure` leaves a change of the owner's version
  to `enforce`, and `recreateOnStartup` doesn't apply to it.
- **In the owner's inventory.** The owner's `_DrivineSchema` marker records them as ensured at runtime. A later
  `enforce()` applies them with the rest, and `recreateAll()` recreates them. An `enforce` by a manager built later (the
  next process, before the item is ensured again) keeps them in the inventory and doesn't report them as orphans.
- **Recreated with the owner.** When that later manager recreates the owner's items (its version changed,
  `recreateOnStartup`, or `recreateAll`), it has no spec for a runtime item, so it marks it, and the next `ensure` of
  the item recreates it.
- **Checked against other owners.** A declaration that conflicts with another owner's, or with the owner's own, fails
  naming both, and nothing is kept or applied on any database. One identical to another owner's is co-owned.

Ensuring an item again with the same kind, label and properties replaces it: of another shape, it's drift. To target
databases, give a catalog: `ensure(SchemaCatalog.of(spec).named('dice').forDatabase('users'))`. A runtime catalog
can't carry a version, since the owner's version is its startup catalogs'. The marker is drivine4j's: either library
keeps what the other ensured at runtime.

`remove` takes items back: `schemaManager.remove('dice', spec)`, or a catalog to target databases. Each item is found
by its kind, label and properties, whatever its name. It is forgotten among what `ensure` gave the owner, so a later
`enforce` doesn't make it again, and taken out of the owner's marker. It is dropped, unless a startup catalog (of any
owner) or another owner's runtime items declare it, or another owner's `_DrivineSchema` marker in the database records
it, whichever manager or process wrote it: then it is left in place, with a warning naming who declares it. An item
that isn't there is forgotten all the same.

### Neo4j Schema DDL on the SQL Stores

Postgres, Oracle and SQLite run Neo4j's schema DDL, given as Cypher (`{ text, language: 'CYPHER' }`) to a
`PersistenceManager`, so that a schema file written for Neo4j, such as an APOC export's, replays as it is. Drivine
reads each statement and applies it through the schema machinery, as the schema API applies a spec: the item it makes
has the name, the expressions and the inventory entry the API gives the same spec, so a later `enforce` of an
application that declares it finds it matching, not drifted or orphaned. The statement gives no rows. Neo4j, Memgraph
and FalkorDB are sent the statement as it is.

| DDL | Applied as |
|---|---|
| `CREATE [RANGE] INDEX [name] [IF NOT EXISTS] FOR (n:L) ON (n.a, n.b)`, or Neo4j 4's `ON :L(a, b)` | `rangeIndex('L', ['a', 'b'])` |
| `CREATE CONSTRAINT [name] [IF NOT EXISTS] FOR (n:L) REQUIRE n.p IS [NODE] UNIQUE`, `REQUIRE (n.a, n.b) IS UNIQUE`, or Neo4j 4's `ON (n:L) ASSERT n.p IS UNIQUE` | `uniquenessConstraint` |
| `CREATE FULLTEXT INDEX … FOR (n:L) ON EACH [n.a, …]` | `fullTextIndex`. A `fulltext.analyzer` is read, and not applied, with a warning: this library's full-text indexes take none |
| `CREATE VECTOR INDEX … FOR (n:L) ON n.p OPTIONS {indexConfig: {…}}` | `vectorIndex`: `vector.dimensions` (required), `vector.similarity_function` (`cosine` or `euclidean`, in any case), `vector.hnsw.m` and `vector.hnsw.ef_construction`, and `vector.quantization.enabled` as `neo4jVectorOptions`; `indexProvider` is ignored |
| `CREATE TEXT INDEX …` | Neo4j's TEXT index, which the SQL stores refuse, so the statement fails |
| `DROP INDEX name [IF EXISTS]`, `DROP CONSTRAINT name [IF EXISTS]` | `SchemaManager.remove` of the item that goes by the name |
| `CALL db.awaitIndexes(…)`, `CALL db.awaitIndex(…)` | Nothing: an index on a SQL store is whole once it is made |

A statement is read as DDL only where it opens with one of these keyword sequences, so Cypher that merely uses the
words, such as `CREATE index = (a)-[:R]->(b)`, is Cypher. Names, labels and properties may be in backticks, with
spaces, and a doubled backtick for one. Keywords are read in any case, and a statement may end with `;`.

**Refused by name.** POINT and LOOKUP indexes; an index or constraint on relationships; one over several labels
(`(n:A|B)`); existence (`IS NOT NULL`), key (`IS NODE KEY`, `IS KEY`) and type (`IS :: TYPE`) constraints; a vector
index over several properties, with `WITH [...]` properties, or without `vector.dimensions`; Neo4j 4's `DROP … ON` by
label and properties; a name, or `OPTIONS`, given as a parameter. The Cypher compiler refuses the statement with the
same message, and one a SQL store honours as a schema command to run through a `PersistenceManager`.
drivine-cypher-spec's `schema.yaml` pins how each statement reads, in all three libraries.

**The `ddl` owner.** What DDL creates is ensured with `SchemaManager.ensure` under an owner of its own, `ddl`, never an
application's: an ensure of DDL under the application's owner would take the place of what its catalogs declare. So
the items are recorded in the `_DrivineSchema` marker of scope `ddl`, as ensured at runtime, and an application that
declares the same item co-owns it. A `DROP` removes the item from the `ddl` owner and drops it, as Neo4j does, unless
another owner records it: then the `DROP` forgets it in the `ddl` owner alone, leaves it in place, takes the dropped
name off its aliases, and logs a warning, so the application's next `enforce` finds it as it was. The marker's and the
store stamp's own constraints (`_DrivineSchema(scope)`, `DrivineStore(key)`), which an export of a Drivine graph
carries, are ensured as Drivine ensures them and recorded in no inventory; any other schema for those labels is refused,
and a `DROP` of either is refused.

**Names and aliases.** The item is made under the name the schema API gives it (`Label_property_unique`, …). The DDL's
name, where the item goes by another (as an item made over the same properties in another order does), is kept as an
alias in the item's record in `<graph>_schema`, a list `aliases` among its `details`, as drivine4j keeps it, so that a
`DROP` by it finds the item, in this process or a later one: an APOC export's `DROP CONSTRAINT UNIQUE_IMPORT_NAME`
drops the constraint its schema file named so. A `DROP` looks the name up as the API's name first, then as an alias. A
recreate (drift, a version change, `recreateAll`) carries an item's aliases over, and a record written again keeps them.

`CREATE` follows Neo4j: over an item of the same kind, label and properties (in any order) that is there already,
`IF NOT EXISTS` does nothing but add the alias (and leaves an item of another shape as it is, with a warning), and
without it the statement fails. A name another item goes by is refused, with `IF NOT EXISTS` or without. A `DROP` of a
name no item goes by fails, and does nothing with `IF EXISTS`; `DROP INDEX` of a constraint's name fails, as does
`DROP CONSTRAINT` of an index's.

**Transactions.** DDL is refused inside an open transaction (the transactional manager, or the delegating one within
`@Transactional()`), save `db.awaitIndexes`, which does nothing there: Drivine applies schema on connections of its own,
committed as they go, which the transaction's rollback would not undo. Run it outside the transaction.

### Version-Triggered Rebuild

Drift detection sees only what introspection shows. Swapping an embedding model for another with the same dimensions
leaves stale vectors behind. Tag the catalog with a version, and a new version recreates its items once:

```typescript
SchemaCatalog.of(vectorIndex('Chunk', 'embedding', embeddings.dimensions)).withVersion(embeddings.modelId);
```

The applied version and the items are recorded in a `_DrivineSchema` node for each catalog, in drivine4j's shape. A
first version is adopted without recreating anything. An item recorded but no longer declared is reported, not dropped,
and an item two catalogs declare is never recreated by one of them alone.

> Recreating a vector index rebuilds it from the stored embeddings: it doesn't re-embed. After a model swap, re-embed
> the nodes, then enforce.

### Per-Engine Notes

| | Neo4j | Memgraph | FalkorDB | Oracle | Postgres |
|---|---|---|---|---|---|
| Vector | `CREATE VECTOR INDEX` | `WITH CONFIG`, uSearch metrics | `OPTIONS`, unnamed | A `VECTOR` table beside the nodes, kept by a trigger, with a neighbour-partition vector index | A pgvector HNSW index over the label's embeddings of its size |
| Full-text | `CREATE FULLTEXT INDEX` | `CREATE TEXT INDEX` | per property, unnamed | A text table beside the nodes, with an Oracle Text index | A trigram index over the text a search reads |
| Range | named, composite | label-property | per label | an index over the JSON property | a partial index over the label's nodes |
| Uniqueness | `REQUIRE … IS UNIQUE` | `ASSERT … IS UNIQUE` | `GRAPH.CONSTRAINT`, with its backing index, polled while it builds | a unique index for the label's nodes | a unique partial index over the label's nodes |

**Index builds on Postgres.** A session that builds an index in parallel keeps a shared memory segment in `/dev/shm` for
as long as it lives, which in a container's 64 MB can leave too little for a later HNSW build. So the session an index
or a uniqueness constraint is built on is closed after it, out of its pool, whether the build passed or failed
([#641](https://github.com/liberation-data/drivine/issues/641)).

Neptune has no schema management.
