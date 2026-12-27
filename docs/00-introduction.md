**Docs: [drivine.org](https://drivine.org/ts/)**, for TypeScript, Python, and Kotlin & Java.

Drivine is a graph database client for **TypeScript, Python, and the JVM (Java & Kotlin)** — three
libraries that share one storage format, so a graph written from any of them is read, stamped and
checked alike by the others.

These are the TypeScript docs: `@liberation-data/drivine` for Node.js, used with
[NestJS](https://nestjs.com/) or [without Nest](03-quick-start.md#3-without-nest).

Drivine supports **Neo4j**, **Memgraph**, **FalkorDB**, **Oracle** (SQL/PGQ), **Postgres** and **SQLite**.
You can connect to multiple databases in the same application.

1. Use the **object manager** (`StatelessGraphObjectManager`) to map nodes and relationships to decorated
   classes and write type-safe queries using their properties.
2. Use **PersistenceManager** to write your own queries. This API also supports Amazon Neptune.

On Postgres, Oracle and SQLite, Drivine translates Cypher into SQL. See
[Cypher on a relational database](04-cypher-on-a-relational-database.md#cypher-on-a-relational-database).

> **Using Python or the JVM?** [drivine-python](https://github.com/liberation-data/drivine-python) (`pip install drivine`)
> provides async and sync APIs. [drivine4j](https://github.com/liberation-data/drivine4j) (`org.drivine:drivine4j`)
> supports Java, Kotlin and Spring Boot and powers [Embabel](https://hub.embabel.com)’s graph integration.
> All three libraries share a storage format and support optimistic locking across languages.
