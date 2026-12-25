# tempest-db-js

> Type-safe, class-based ORM for TypeScript — **SQLAlchemy 2.0 ergonomics** for the JS/TS world.
> Foundation package for the future **`tempest-ts-sdk`**.

📖 **Documentation:** [Português (BR)](https://mauriciobenjamin700.github.io/tempest-db-js/) · [English (US)](https://mauriciobenjamin700.github.io/tempest-db-js/en/)

> ✅ **Status: alpha (v0.7.0), published on [npm](https://www.npmjs.com/package/tempest-db-js).** The full path works end-to-end — declarative models with **foreign keys, UNIQUE, table constraints, explicit column names and PostgreSQL arrays**, a typed query builder (aggregations with **`HAVING`**, `DISTINCT`, upsert with **partial-index predicates**, **`FOR UPDATE SKIP LOCKED`**, **subqueries in `IN`**, SQL expressions in writes and in `where`), **real execution on all three databases — SQLite, PostgreSQL and MySQL, each tested in CI against a live server**, joins, relations, Alembic-style migrations with an **async** `tempest-db` CLI that runs on every dialect, a typed `BaseRepository`, an opt-in active-record layer, and a `session.raw` escape hatch. The public API may still shift before v1.0.

## Why tempest-db-js

You define a model **once**, as a class — tempest-db-js infers everything else:

```ts
import { Model, column, sql, type InferModel, type InferInsert } from "tempest-db-js";

class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  age = column.integer().notNull();
  nickname = column.text();                 // nullable
  createdAt = column.timestamp().default(sql.now());
}

type UserRow    = InferModel<typeof User>;
// { id: number; name: string; age: number; nickname: string | null; createdAt: Date | null }

type UserInsert = InferInsert<typeof User>;
// { name: string; age: number; nickname: string | null; id?: number; createdAt?: Date | null }
```

No manual `interface`, no codegen step, no schema/type drift. The class **is** the source of truth — just like SQLAlchemy's declarative `Mapped[...]`.

## The TypeScript reality

SQLAlchemy reads `Mapped[int]` at runtime via descriptors; TypeScript erases types at compile time. tempest-db-js bridges this by making each column a **runtime-typed builder** (`column.integer()`) that carries both its SQL type (runtime) and its static type (inference). You get class-based ergonomics **and** strong query-result inference — the trade-off being that returned rows are inferred plain objects, not active-record class instances (a post-MVP stretch goal).

## Install & run

```bash
npm install tempest-db-js
# SQLite needs no extra driver (uses Node's built-in node:sqlite).
# For PostgreSQL: npm install postgres
```

```ts
import { Model, column, select, insert, createSyncEngine } from "tempest-db-js";

class Task extends Model {
  static tablename = "tasks";
  id = column.integer().primaryKey();
  title = column.text().notNull();
  done = column.boolean().notNull();
}

const engine = createSyncEngine("sqlite://:memory:");
const session = engine.session();

session.execute(insert(Task).values({ title: "ship docs", done: false }));

const pending = session.execute(select(Task).where({ done: false })).all();
//    ^ inferred as { id: number; title: string; done: boolean }[] — no annotation
```

Real execution is tested against a live SQLite database (`node:sqlite`) — type coercion, `RETURNING`, transactions, and rollback included. PostgreSQL runs via `postgres.js`.

Sessions and engines are **disposable** — `using session = engine.session()` (or `await using engine = createEngine(...)`) closes the driver/pool automatically at scope exit.

## Beyond CRUD

Typed extras, each with a [docs recipe](https://mauriciobenjamin700.github.io/tempest-db-js/):

- **Schema constraints** — column `.unique()` / `.references("users.id", { onDelete })` and composite/named table constraints via `static tableArgs = () => [unique(...), foreignKey(...)]` (SQLAlchemy `ForeignKey`/`__table_args__` style). Rendered across all dialects; reversible in migrations.
- **Aggregations** — `select(Order).aggregate(["status"], { n: count(), total: sum("amount") })` → rows typed as `{ status; n; total }`. `count().filter({ status: "paid" })` narrows one aggregate, and `firstOf("name", { orderBy: [["sentAt", "desc"]] })` reads a column from each group's latest row. Plus `.distinct()`.
- **Upsert** — `insert(Row).values(...).onConflictDoUpdate(["key"], { ... })` / `.onConflictDoNothing(["key"])` (portable SQLite ↔ PostgreSQL).
- **Active-record (opt-in)** — `activeRecord(User, session)` → `save`/`update`/`delete`/`reload` over `.data`; the plain-object default is unchanged.
- **Query logging & errors** — `createEngine(url, { onQuery })` traces every statement; a failed statement throws `QueryExecutionError` carrying the SQL + params. `{ onNotice }` routes PostgreSQL notices to your logger instead of the driver printing them into your stdout, and `{ driverOptions }` passes through whatever the typed surface does not model.
- **SQLite driver choice** — `node:sqlite` by default (nothing to install); `{ driver: "better-sqlite3" }` or `sqlite+better-sqlite3:///app.db` switches to the optional peer dependency, same rows and same coercion. An unknown driver name throws instead of being ignored.
- **Model mixins** — `withTimestamps` / `withSoftDelete` / `withAudit` declare the columns every table repeats once, as real columns (they reach `InferModel`, the migration IR and the DDL).
- **Cursor pagination** — `repo.cursorPaginate({ cursor, limit, orderBy })`: no `COUNT(*)`, a boundary that survives concurrent inserts, and the primary key appended as a tie-break so no row falls between pages. `orderBy` takes one column or several.
- **Query surface** — CTEs (`cte` / `cteRecursive`, for walking a tree in one statement), window functions through `select().compute({ rank: over(rowNumber(), …) })`, set operations (`union`/`intersect`/`except`) with branch shapes checked at compile time, `exists`/`scalar` subqueries, `caseWhen`/`cast`, and writes that read another table (`insert().fromSelect`, `update().from`, `del().using`).
- **Text search** — `contains(["name", "email"], term)` tokenizes and **escapes** what the user typed (a raw `ilike` turns `100%` into "everything"), and `fullText`/`fullTextRank` use PostgreSQL's `to_tsvector`/`ts_rank`, falling back to substring matching elsewhere.
- **`parseIntegrityError`** — reads the driver's error back into `{ violation, constraint, columns }`, so `409 {"code":"EMAIL_TAKEN","field":"email"}` does not need a regex per service.
- **Repository signals, audit and multi-tenancy** — `onSignal(Model, "postSave", …)` (a throwing `preSave` vetoes the write), an append-only audit trail with a before/after diff written on the change's own session, so both commit or neither does inside a `transaction()`, and `TenantScopedRepository`, which injects the tenant into every read and stamps it on every write.
- **Transactional outbox** — `outboxModel(...)` plus a relay (`claim`/`markSent`/`markFailed`) whose concurrent workers take disjoint batches, and whose claims are leases: a dead worker's events are handed out again.
- **Unit of work (opt-in)** — `session.unitOfWork()` gives an identity map and a batched `flush()`; the plain-object default is unchanged.
- **Durable queues** — `select(Job).where(...).limit(10).forUpdate({ skipLocked: true })` inside a transaction hands each worker a disjoint batch, and `set({ attempts: sql.raw("attempts + 1") })` increments in the database instead of read-modify-write. SQLite throws rather than emitting an unlocked `SELECT`.
- **Partial-index upsert** — `onConflictDoNothing(["consumer", "idempotencyKey"], { where: { idempotencyKey: { isNull: false } } })` repeats the index predicate PostgreSQL requires to match a **partial** unique index as a conflict target.
- **Column names** — `.name("consumer_name")` per column, or `static naming = "snake_case"` per table: a `snake_case` schema behind a `camelCase` model, mapped everywhere including the migration IR (so no false drift).
- **PostgreSQL arrays** — `column.array(column.text())` → `text[]` typed as `string[]`, with `contains` (`@>`), `containedBy` (`<@`) and `overlaps` (`&&`) in `where`.
- **Case-insensitive lookups** — `{ ieq: probe }` → `lower(col) = lower($1)`: no wildcards, matches a `lower(col)` functional index. (`ilike` is pattern matching — `{ ilike: "%" }` matches every row.)
- **Raw SQL escape hatch** — `session.raw(sql, params, { as: Model })` for the query the builder cannot yet express, always parameterized and integrated with logging, errors and transactions.
- **Subqueries** — `where({ id: { in: select(Job).where(...).forUpdate({ skipLocked: true }).asSubquery("id") } })` collapses the queue claim into one statement instead of two round trips.
- **`HAVING`** — `.aggregate(["customer"], { n: count() }).having({ n: { gt: 10 } })`, typed against the aliases and unreachable before you group.
- **Expressions in `where`** — `col<OrderRow>("total").gt(col<OrderRow>("paid"))` and `fn.lower("email").eq(fn.lower(val(probe)))`, so a functional index is actually used.
- **MySQL `RETURNING`** — `.returning()` on a single-row insert reads the row back by `LAST_INSERT_ID()` on the same connection, which is what makes `BaseRepository.create()` and `activeRecord.save()` work there.

## Migrations CLI

Alembic-style migrations ship with a `tempest-db` binary, running on **every dialect** — point it at a config with your driver (sync or async), dialect, models, and the directory of the migrations:

```ts
// tempest-db.config.ts
import { createEngine } from "tempest-db-js";
import { defineMigrationConfig } from "tempest-db-js/migrations";
import { User } from "./models.ts";

const engine = createEngine(process.env.DATABASE_URL ?? "sqlite:///app.db");

export default defineMigrationConfig({
  driver: engine.driver,
  dialect: engine.dialect,
  migrations: "./migrations",
  models: [User],
});
```

```bash
npm pkg set type=module                # the config is an ES module
npx tempest-db revision -m "create users" --autogenerate --out migrations
npx tempest-db upgrade                 # apply pending migrations
npx tempest-db upgrade --sql           # print the script instead, for sqlite3 or psql
npx tempest-db downgrade 1             # revert the last one
npx tempest-db current                 # also: history, heads, check
```

Every file of the directory is a migration, so there is no list to keep. Node 22.18 and later run TypeScript by themselves; on an older one install `tsx`, which the command finds. A `tempest-db.config.mjs` works too, and then the migrations are written in JavaScript.

Renames are asked about on a terminal. Each migration and the row that records it run in one transaction, under a lock on PostgreSQL and SQLite. An argument a command does not take is an error, and nothing runs.

HTTP integration recipes (Hono, Express, Fastify) live in the [docs](https://mauriciobenjamin700.github.io/tempest-db-js/).

## Roadmap

See [ROADMAP.md](./ROADMAP.md). Shipped (v0.7.0): declarative schema with foreign keys / UNIQUE / table constraints / explicit column names / PostgreSQL arrays, real execution on **all three databases** (SQLite, PostgreSQL and MySQL, each tested in CI against a live server), row locking, SQL expressions in writes and in `where`, subqueries in `IN`, `HAVING`, partial-index upsert, `session.raw`, joins, relations, an async `tempest-db` CLI that migrates every dialect, repository, opt-in active-record. Next: `EXISTS`/scalar subqueries, MySQL `information_schema` introspection, then `tempest-ts-sdk`.

## Development

```bash
npm install
npm run test:types   # tsc --noEmit — the type-level test suite
npm test             # vitest runtime tests
npm run build        # tsup → dual ESM + CJS + .d.ts
npm run bench        # SQLite benchmark vs Drizzle/Kysely (see BENCHMARKS.md)
```

## License

MIT
