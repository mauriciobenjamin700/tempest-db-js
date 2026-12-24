# Migrations

tempest-db-js has a migration system inspired by **Alembic** (SQLAlchemy), and
**explicitly different** from the "SQL-stitching" of other tools: everything flows
through a **Schema IR + typed operations**, and SQL is only born in the dialect
renderer. You never write nor version a loose `.sql` file.

Import from `tempest-db-js/migrations`:

```ts
import {
  reflectSchema, diffSchema, generateMigration,
  MigrationRunner, type Migration,
} from "tempest-db-js/migrations";
```

!!! success "State"

    Everything on this page works and is tested against real SQLite (`node:sqlite`):
    reflect, diff, render, codegen, DAG graph, runner, **CLI**, **drift**
    (`checkDrift`/`introspectSqlite`), and SQLite's **batch-mode** for column changes.
    PostgreSQL (introspection, named enum, pool) exists structurally, but is not yet
    exercised in CI — see the [Roadmap](roadmap.md).

## 1. From the model to the IR

`reflectSchema` reads your classes and produces the **IR** — the canonical,
dialect-independent description of the schema:

```ts
const target = reflectSchema([User, Post]);
// { tables: { users: { columns: {...}, primaryKey: ["id"] }, posts: {...} } }
```

## 2. Diff → typed operations

`diffSchema(current, target)` compares two IRs and emits **operations** — never SQL:

```ts
import { emptySchema } from "tempest-db-js/migrations";

const ops = diffSchema(emptySchema(), target);
// [ { kind: "create_table", table: {...} }, { kind: "create_table", ... } ]
```

Each operation has a **known inverse** (`invert`), which gives you `down()` automatically.

## 3. Autogenerate → migration file

`generateMigration` turns the operations into an **editable** TS file, with `up()`
and an inverted `down()`:

```ts
const src = generateMigration({
  revision: "a1b2c3",
  downRevision: [],
  label: "create users",
  operations: ops,
});
// TS string: export const up/down, operations embedded as data
```

## 4. Apply / revert

`MigrationRunner` renders the operations for the dialect and executes them via the
driver, tracking applied revisions in the `tempest_db_js_migrations` table:

```ts
import { NodeSqliteDriver } from "tempest-db-js";

const driver = NodeSqliteDriver.open("app.db");
const runner = new MigrationRunner(driver, "sqlite");

runner.upgrade(migrations, new Date().toISOString()); // apply pending (DAG order)
runner.downgrade(migrations, 1);                       // revert the last
```

A hand-written migration uses the `Op` facade:

```ts
const migration: Migration = {
  revision: "m1",
  downRevision: [],
  up: (op) => op.createTable(reflectTable(User)),
  down: (op) => op.dropTable(reflectTable(User)),
};
```

### All or nothing, and only once

Each migration runs **in a transaction**, together with the row that records it as
applied. When a statement fails half way, the database goes back to what it was before
that migration, and the earlier ones stay applied:

```ts
import { MigrationFailed } from "tempest-db-js/migrations";

try {
  await runner.upgrade(migrations, new Date().toISOString());
} catch (error) {
  if (error instanceof MigrationFailed) {
    error.revision;  // which one failed
    error.state;     // "rolled back" | "untouched" | "partly applied"
    error.sql;       // the statement that failed
    error.completed; // the ones this run had already applied
    error.cause;     // the driver's error
  }
}
```

Two processes that start together do not run the same migration twice: the second one
waits for the lock, reads again what is applied, and carries on.

| Database | Transaction | Lock |
| --- | --- | --- |
| PostgreSQL | yes | advisory lock, one per schema |
| SQLite | yes | `BEGIN IMMEDIATE` (waits up to 10 s) |
| MySQL | no: every DDL statement commits | no |

!!! warning "A migration's SQL carries no `BEGIN` or `COMMIT`"

    A `COMMIT` inside `op.execute()` would end the transaction that records the
    migration. The runner notices it **before** running anything and says what to
    change.

### When a statement does not take a transaction

`CREATE INDEX CONCURRENTLY` and `VACUUM` refuse to run inside a transaction. Put the
statement in a migration of its own and turn the transaction off:

```ts
const migration: Migration = {
  revision: "m2",
  downRevision: ["m1"],
  transaction: false,                     // (1)!
  up: (op) =>
    op.execute(
      "CREATE INDEX CONCURRENTLY ix_users_name ON users (name)",
      "DROP INDEX CONCURRENTLY ix_users_name",
    ),
  down: () => undefined,                  // (2)!
};
```

1. In a generated file, add `transaction: false` to the exported object.
2. A `down()` that records nothing gets the inverse of `up()`.

On PostgreSQL it still runs under a lock, a session-level one. SQLite has no lock in
this mode: run that migration from a single process.

!!! danger "Without a transaction, a failure leaves what already ran"

    The error comes with `state: "partly applied"`, and the migration is not recorded. A
    `CREATE INDEX CONCURRENTLY` that fails leaves an invalid index behind: drop it before
    trying again.

### Reverting

`downgrade(migrations, n)` reverts the last `n`, newest first. `n` is a whole number
from 1 up; anything else is a `RangeError`.

On a branched history, "the last" is the one applied last, by the time recorded in the
version table. Revisions applied together carry the same time, and the graph decides
between those.

When `down()` throws, the downgrade stops there and nothing changes. That is how a
migration says it has no way back:

```ts
down: () => {
  throw new Error("the old values are gone");
},
```

### Hand-written SQL

`op.execute()` takes a script with several statements. SQLite prepares one statement at a
time, so the script is split, respecting quotes, comments and the body of a
`CREATE TRIGGER`:

```ts
op.execute(`
  -- fill the new column
  UPDATE users SET slug = lower(name);
  CREATE INDEX ix_users_slug ON users (slug);
`);
```

## 5. Revision graph (DAG)

`downRevision` is a **list of parents** — the history is a DAG, not a chain.
It supports parallel branches and merges. `topoOrder` orders them for applying
(parents before children, deterministic); `heads` shows the tips:

```ts
import { topoOrder, heads } from "tempest-db-js/migrations";

topoOrder(migrations); // application order
heads(migrations);      // revisions with no children (warns if > 1)
```

## 6. Column changes on SQLite (batch-mode)

SQLite doesn't do `ALTER COLUMN`. tempest-db-js solves this with a **table-rebuild** (just
like Alembic's batch mode): the `recreate_table` operation creates a new table with
the target schema, copies the common columns, and swaps the names — **preserving the
data**. On PostgreSQL the same operation turns into just what changed: `ALTER/ADD/DROP`
of columns, constraints and indexes.

```ts
// in a migration:
up: (op) => op.recreateTable(reflectTable(UserOld), reflectTable(UserNew)),
```

A migration that records `alter_column`, `add_constraint` or `drop_constraint` runs on
SQLite too: the runner knows the table from the history and rebuilds it.

What the rebuild takes care of:

- the **rows that point at the table** stay: foreign keys are turned off outside the
  transaction and go back to the value they had;
- **views** keep working, and **triggers** and hand-made indexes are created again;
- before the commit, `PRAGMA foreign_key_check` looks for **new** orphans; if there are
  any, the migration fails and is rolled back;
- a `__new_<table>` copy left by an interrupted run does not get in the way of the next.

!!! warning "A column the migrations do not know"

    When the table has a column created outside the migrations, a rebuild would delete it.
    It stops and names the column: declare it in the model, or drop it in a migration.

## 7. Drift: does the DB diverge from the models?

`introspectSqlite` reads the live schema from the database; `checkDrift` compares it
with the models and returns a list of divergences (empty = no drift). The comparison
is at the level of SQLite's **affinity**, so `varchar` vs `TEXT` is **not** a false
positive:

```ts
import { checkDrift } from "tempest-db-js/migrations";

const issues = checkDrift(driver, [User, Post]);
if (issues.length > 0) {
  console.error("schema drift:", issues); // great as a CI gate
}
```

## 8. CLI (programmatic)

`runMigrationCli(argv, config)` dispatches Alembic-style commands and returns lines +
an exit code (testable; a thin `bin` just wires it to `process.argv`/`process.exit`).
It is **async**, and takes either a sync driver (SQLite) or an async one
(PostgreSQL, MySQL):

```ts
import { runMigrationCli } from "tempest-db-js/migrations";

const config = { driver, dialect: "sqlite" as const, migrations, models: [User, Post] };
await runMigrationCli(["upgrade"], config);                 // apply pending
await runMigrationCli(["upgrade", "--sql"], config);        // print SQL (offline)
await runMigrationCli(["downgrade", "1"], config);          // revert
await runMigrationCli(["current"], config);                 // applied revisions
await runMigrationCli(["history"], config);                 // DAG
await runMigrationCli(["heads"], config);                   // tips
await runMigrationCli(["check"], config);                   // drift + diff (CI gate)
await runMigrationCli(["revision", "-m", "x", "--autogenerate"], config);
```

`replaySchema(migrations)` reconstructs the "current" IR without a database — it's what
`--autogenerate` compares against the models.

### PostgreSQL through the CLI

The same config, with an async driver — nothing else changes:

```ts
// tempest-db.config.mjs
import { defineMigrationConfig } from "tempest-db-js/migrations";
import { createEngine } from "tempest-db-js";

const engine = createEngine("postgresql://app@localhost/app");

export default defineMigrationConfig({
  driver: engine.driver,                 // (1)!
  dialect: "postgresql",
  migrations,
  models: [User, Post],
});
```

1. Any object satisfying `AsyncDriver` works.

!!! info "Sync and async take the same path"

    The CLI runs everything on `AsyncMigrationRunner`, which takes either kind of
    driver. A sync and an async driver have the same shape — the difference only
    shows up in the return value, and `await` normalizes both. That is why there is
    no `async` flag in the config for you to get wrong.

!!! warning "`check` per dialect"

    `checkDriftAsync` routes: **SQLite** through `introspectSqliteAsync`,
    **PostgreSQL** through `information_schema`, and **MySQL** returns an explicit
    "not implemented" message — MySQL introspection does not exist yet.

## 9. Backup and restore

The step every runbook asks for **before** running a migration in production:

```bash
tempest-db backup out/app-2026-09-05.dump --url "$DATABASE_URL"
tempest-db restore out/app-2026-09-05.dump --url "$DATABASE_URL"
```

Without `--url` it falls back to `DATABASE_URL`. It is callable programmatically too
(`backupDatabase(url, file)` / `restoreDatabase(url, file)`).

| Database | Backup | Restore |
| --- | --- | --- |
| PostgreSQL (`.dump`) | `pg_dump --format=custom` | `pg_restore` |
| PostgreSQL (`.sql`) | plain `pg_dump` | `psql --single-transaction` |
| SQLite | `VACUUM INTO` | file copy |

The **extension** picks the format, so the two commands cannot disagree about the file.

A restore leaves what is already there alone, unless you ask with `--force`
(`{ force: true }`):

| Restore | Without `--force` | With `--force` |
| --- | --- | --- |
| SQLite | refuses a file that exists | replaces the file in one step; if anything fails, the old one stays whole |
| `.dump` | fails on the tables that exist, without duplicating their rows | drops each object before creating it |
| `.sql` | restores everything or nothing: stops at the first error and rolls back | the same; only what the file says happens |

!!! warning "Stop the application before restoring a SQLite database"

    A connection that is already open keeps reading and writing the old file, which has no
    name anymore. Restart the service after the restore.

!!! danger "On SQLite, copying the file is **not** a backup"

    With WAL on, the `.db` file alone is not the whole database — part of the data lives
    in the `-wal`. `VACUUM INTO` produces a consistent file **even while another
    connection is writing**, which is why it is used here instead of `cp`.

!!! info "The password goes through `PGPASSWORD`, never `argv`"

    Any process on the machine can read another's command line. The URL's password is
    handed to the child process through the environment, whether it comes before the host or
    in `?password=`, and it is not in the error of a command that fails.

!!! tip "The driver suffix is stripped"

    `postgresql+asyncpg://…` is a Python service's URL; `pg_dump` does not know that
    scheme. The suffix is removed before the command is built.

A missing tool becomes a named error (`BackupToolMissing`), not a spawn stack trace.
`backup`/`restore` are dispatched **before** the config is loaded: a database that cannot
be migrated yet is exactly the one somebody needs a dump of.

## Recap

- `reflectSchema(models)` → IR; `diffSchema(current, target)` → typed operations.
- `generateMigration(...)` → editable TS file with inverted `up()`/`down()`.
- `MigrationRunner.upgrade/downgrade` really applies/reverts, with a version table;
  the CLI uses `AsyncMigrationRunner` and runs on all three databases.
- Each migration is **one transaction under a lock** (PostgreSQL and SQLite); one that
  does not take a transaction says `transaction: false`.
- **DAG** graph (`topoOrder`/`heads`) supports branch/merge.
- **SQL only in the dialect renderer** — never a loose `.sql` file.
