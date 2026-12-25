# Migrations

tempest-db-js has a migration system inspired by **Alembic** (SQLAlchemy), and
**explicitly different** from the "SQL-stitching" of other tools: everything flows
through a **Schema IR + typed operations**, and SQL is only born in the dialect
renderer. You never write nor version a loose `.sql` file.

## Start from the command line

Day to day it is three files and three commands. In a project with `tempest-db-js`
installed, the model:

```ts
// models.ts
import { Model, column, sql } from "tempest-db-js";

export class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  email = column.text().notNull().unique();
  createdAt = column.timestamp().notNull().default(sql.now());
}
```

The config, at the root of the project. `engine.driver` is the connection, and `migrations`
is the directory:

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

And the commands:

```bash
npm pkg set type=module   # the config is an ES module
npx tempest-db revision -m "create users" --autogenerate --out migrations
npx tempest-db upgrade
npx tempest-db check
```

`revision --out` creates the directory, numbers the file and only writes it when the content
is ready: here, `migrations/0001_create_users.ts`. Read it, commit it to git, and apply it.
Did the model change? Run `revision` again.

For PostgreSQL, install the driver (`npm install postgres`) and set `DATABASE_URL`. Nothing
else changes.

!!! info "Which Node runs TypeScript"

    22.18 and later do by themselves. On an older one, install `tsx`
    (`npm install -D tsx`): `tempest-db` finds it and uses it. It also uses it when Node does
    not manage, as with an `enum` or a `./models.js` that means `models.ts`.

    Without TypeScript, write `tempest-db.config.mjs` and `models.mjs`: the migration comes
    out in JavaScript.

!!! warning "SQLite on Node 20"

    It has no `node:sqlite`. Install `better-sqlite3` and pass
    `{ driver: "better-sqlite3" }` to `createEngine`.

The rest of this page is what happens underneath, and what to do when the case is not the
common one.

### The migrations directory

Every script in the directory is a migration, whatever its name: the order comes from the
`downRevision` of each one, not from the number. Subdirectories, tests, `.d.ts`, `index.*`
and names that start with `_` or `.` are left out. A file that is not a migration, an empty
one and a repeated revision are errors, and not something skipped in silence.

If you keep the list by hand, `migrations: [m1, m2]` still works. To read the directory in
code, when the application starts for instance:

```ts
import { AsyncMigrationRunner, loadMigrations } from "tempest-db-js/migrations";

const migrations = await loadMigrations(new URL("./migrations", import.meta.url));
await new AsyncMigrationRunner(engine.driver, engine.dialect).upgrade(
  migrations,
  new Date().toISOString(),
);
```

## The API underneath

Import from `tempest-db-js/migrations`:

```ts
import {
  reflectSchema, planMigration, generateMigration,
  MigrationRunner, type Migration,
} from "tempest-db-js/migrations";
```

!!! success "State"

    Everything on this page runs against a real SQLite (`node:sqlite`) and a real
    PostgreSQL in the test suite, which also generates random schemas and checks that
    migrating from A to B leaves the database as creating it in B does. On MySQL,
    generating and applying migrations works; the transaction, the lock and `check` are
    still missing.

## 1. From the model to the IR

`reflectSchema` reads your classes and produces the **IR** — the canonical,
dialect-independent description of the schema:

```ts
const target = reflectSchema([User, Post]);
// { tables: { users: { columns: {...}, primaryKey: ["id"] }, posts: {...} } }
```

## 2. Diff → typed operations

`planMigration(current, target, { dialect })` compares two IRs and emits **operations**
— never SQL:

```ts
import { emptySchema } from "tempest-db-js/migrations";

const ops = planMigration(emptySchema(), target, { dialect: "sqlite" });
// [ { kind: "create_table", table: {...} }, { kind: "create_table", ... } ]
```

Each operation has a **known inverse** (`invert`), which gives you `down()` automatically.

The dialect decides the way there, because databases do not change a table alike:

- on **PostgreSQL**, each change becomes its own `ALTER` and nothing else. What did not
  change is not touched, which is why a key does not lose its numbering;
- on **SQLite**, adding or dropping a plain column uses its `ALTER TABLE`; anything else
  becomes **one** `recreate_table` per table, however much of it changes.

The order is one the database accepts: a referenced table is created first and dropped
last, and the foreign key that closes a cycle is added once both tables exist.

!!! check "What cannot be done fails here"

    The plan is rendered, there and back, before it becomes a file. An `identity()` on
    SQLite, for instance, is an error naming the column while you are still in the editor,
    and not in the middle of a deploy.

!!! info "`diffSchema`"

    It is the plain comparison `planMigration` uses. It takes the same `{ dialect }`, but
    knows nothing about renames and does not check that the dialect can do what it is
    asked.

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

The file compiles in `strict` mode and keeps each default in its own type: `bigint`,
`Date` and bytes included. When an operation has no way back, the file still loads and its
`down()` throws an error that says which one.

### Renaming

A column that disappears and an equal one that appears can be a rename or a replacement.
The comparison does not guess: unless somebody says so, it drops one and creates the
other, **and the data goes with it**.

```ts
import { detectSchemaRenames } from "tempest-db-js/migrations";

const current = replaySchema(migrations);
const renames = detectSchemaRenames(current, target);           // (1)!
const ops = planMigration(current, target, { dialect: "postgresql", renames });
```

1. Only an unambiguous pair shows up here. When two columns of the same type disappear,
   neither is suggested.

What the rename drags along is part of the same plan: the constraint named after the
column, the foreign key of another table, the type of the enum. Generating again right
after finds nothing.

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

!!! info "One database with several schemas (PostgreSQL)"

    Everything happens in `current_schema()`, the first schema of the `search_path` that
    exists: the version table, the lock, what `check` reads. With
    `search_path = tenant, public`, the history of `public` does not count for `tenant`,
    which starts empty and gets every migration.

### When a statement does not take a transaction

`CREATE INDEX CONCURRENTLY` and `VACUUM` refuse to run inside a transaction. On SQLite,
`PRAGMA journal_mode`, `synchronous`, `auto_vacuum` and `page_size` have no effect in one,
and the runner refuses them instead of recording a migration that changed nothing. Put
the statement in a migration of its own and turn the transaction off:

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

To bring the SQL from a file, read it at the top of the migration. `up()` and `down()` are
synchronous: the runner looks at what they recorded as soon as they return, and refuses an
`async` function before it runs any migration.

```ts
import { readFile } from "node:fs/promises";
import type { Migration } from "tempest-db-js/migrations";

const sql = await readFile(new URL("./slugs.sql", import.meta.url), "utf8");

export default {
  revision: "m3",
  downRevision: ["m2"],
  up: (op) => op.execute(sql),
  down: (op) => op.execute("DROP INDEX ix_users_slug"),
} satisfies Migration;
```

!!! info "The order of the operations on PostgreSQL"

    The operations run in the order of the file. When one needs another written further
    down (the foreign key to the new name of a table, the `UNIQUE` a foreign key still
    uses), the runner brings only that one forward. An `op.execute()` is a barrier:
    nothing moves from one side of it to the other.

## 5. Revision graph (DAG)

`downRevision` is a **list of parents** — the history is a DAG, not a chain.
It supports parallel branches and merges. `topoOrder` orders them for applying
(parents before children, deterministic); `heads` shows the tips:

```ts
import { topoOrder, heads } from "tempest-db-js/migrations";

topoOrder(migrations); // application order
heads(migrations);      // revisions with no children (warns if > 1)
```

Two migrations with the same `revision` stop everything with `DuplicateRevision`, which
says which ones they are. Only one could be recorded, and the other would never run.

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
- the **rowid** is copied when the key is not an integer. An FTS5 index with
  `content='docs'` points at it;
- before the commit, `PRAGMA foreign_key_check` looks for **new** orphans, and every trigger
  is compiled with an `EXPLAIN` of an `INSERT`, an `UPDATE` and a `DELETE`. If something
  broke, the migration fails and is rolled back;
- a `__new_<table>` copy left by an interrupted run is removed. When it has rows the table
  does not have, the rebuild stops and says how many;
- **every row is kept**, even when no column stays. A new integer key takes the number the
  row had, and the other columns take their default.

!!! warning "A required column with no value"

    When a new column is required, has no default and the table has rows, the migration stops
    and nothing changes. Replacing `id` with a text `uid` is the usual case. If it is only a
    new name, generate the migration again with `--rename-column`. Otherwise give the column a
    default, fill it in an earlier migration, or delete the rows with `op.execute()` before
    the change.

!!! warning "A column the migrations do not know"

    When the table has a column created outside the migrations, a rebuild would delete it.
    It stops and names the column: declare it in the model, or drop it in a migration.

### What the rebuild does not know

The new table is written from the migrations. When the one in the database has something
they do not say (`AUTOINCREMENT`, `COLLATE`, a hand-written `CHECK`, `STRICT`,
`WITHOUT ROWID`, a generated column, a `UNIQUE` or a `DEFAULT` nobody declared), the
rebuild would take it away. The migration stops before changing anything and lists what
would be lost:

```text
table users has to be rebuilt, and the new one would not have what the migrations do not
know about it: AUTOINCREMENT; COLLATE NOCASE on email. Declare it in the model where
there is a way to, or say in the migration that it may go:
mayLose: { "users": ["AUTOINCREMENT","COLLATE NOCASE on email"] }.
```

A `CHECK` or a `UNIQUE` can be declared in the model, and is no longer a loss. For the
rest, accept it in the migration file:

```ts
export default {
  revision: "m4",
  downRevision: ["m3"],
  mayLose: { users: ["AUTOINCREMENT", "COLLATE NOCASE on email"] }, // (1)!
  up: (op) => op.recreateTable(before, after),
  down: (op) => op.recreateTable(after, before),
} satisfies Migration;
```

1. Only what is on the list may go. If the production database has something yours does
   not, the migration stops there as well.

## 7. Drift: does the DB diverge from the models?

`checkDriftAsync` reads the live schema and compares it with the models. It returns a list
of differences; an empty one means they are the same:

```ts
import { checkDriftAsync } from "tempest-db-js/migrations";

const issues = await checkDriftAsync(driver, "postgresql", [User, Post]);
if (issues.length > 0) {
  console.error("schema drift:", issues); // great as a CI gate
}
```

On SQLite with a sync driver, `checkDrift(driver, models)` answers without `await`.

| What is compared | PostgreSQL | SQLite |
| --- | --- | --- |
| Tables and columns, missing or left over | ✅ | ✅ |
| Type | with length, precision, time zone, `json`/`jsonb`, enum values and array element | by affinity: `varchar` and `TEXT` are the same |
| Nullability and primary key | ✅ | ✅ |
| Numbering (`identity()` and the key's) | ✅ | — |
| `UNIQUE` and foreign keys, with `ON DELETE`/`ON UPDATE` | ✅ | ✅ |
| Indexes: name, columns, uniqueness, and whether they are partial | ✅ | ✅ |
| `CHECK` | by name only | — |

On PostgreSQL it looks at the schema an unqualified name resolves to (`public`, unless
`search_path` says otherwise).

!!! info "What is left out"

    The text of a `CHECK`, of a partial index's predicate and of a default come back from
    the database rewritten, and comparing them with the model would report every difference
    in spelling. An index over an expression (`lower(email)`) cannot be declared in a
    model, so it is not reported either.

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
await runMigrationCli(["downgrade"], config);               // revert the last one
await runMigrationCli(["downgrade", "3"], config);          // revert the last three
await runMigrationCli(["current"], config);                 // applied revisions
await runMigrationCli(["history"], config);                 // DAG
await runMigrationCli(["heads"], config);                   // tips
await runMigrationCli(["check"], config);                   // drift + diff (CI gate)
await runMigrationCli(["revision", "-m", "x", "--autogenerate"], config);
```

`replaySchema(migrations)` reconstructs the "current" IR without a database — it's what
`--autogenerate` compares against the models.

| Command | Does |
| --- | --- |
| `current` | Lists the applied revisions. |
| `history` / `heads` | Shows the history, with ✓ on what already ran / its tips. |
| `upgrade` | Applies the pending ones. |
| `upgrade --sql` | Prints the script and changes nothing. |
| `downgrade [N]` | Reverts the last `N`; one, without `N`. |
| `check` | Compares database, migrations and models. Exits with 1 when something differs, when a migration is pending, or when the database has a revision no file has. |
| `revision -m <msg>` | Prints an empty migration. |
| … `--out <directory>` | Writes it to a new file of the directory instead of printing it. |
| … `--autogenerate` | Fills it with the difference between the migrations and the models. |
| … `--autorename` | Takes every unambiguous pair for a rename. |
| … `--rename-table <from>:<to>` | States a table rename. Can be repeated. |
| … `--rename-column <table>.<from>:<to>` | States a column rename. Can be repeated. |
| … `--repair` | Fills it with what the database lacks according to its own migrations. |

!!! danger "An unknown argument is an error, and nothing runs"

    These commands change and delete production data, so nothing is silently ignored.
    `downgrade base`, `downgrade -1`, `upgrade head` and a mistyped `--sql` exit with code
    1 and do not touch the database.

`tempest-db --help` (or `-h`) lists the commands and `tempest-db --version` tells the
version; neither needs a config.

!!! note "A wrong config stops before the database"

    A `dialect` that does not exist (`"postgres"` instead of `"postgresql"`) and two models
    with the same `tablename` are errors, with exit code 1.

The `tempest-db` executable does the same with the config of the directory (or of
`--config`), **closes the driver** at the end and exits by itself. `runMigrationCli` leaves
the driver open, because whoever opened it may still need it.

```bash
npx tempest-db revision -m "add role" --autogenerate --out migrations
```

Without `--out`, the migration goes to standard output, in TypeScript. The questions about renames and the warnings go to
standard error, and each table or column the migration deletes gets a warning with the
command that would make it a rename. There is also a warning when the new type holds less
than the old one (`numeric` to `integer`, `timestamp` to `date`, a shorter `varchar`), with
what happens to the values.

### The `--sql` script

It is all `upgrade` would do: it creates the version table, puts each migration in its
transaction and records the revision. Whoever runs it by hand can go on with `upgrade`
afterwards.

=== "SQLite"

    ```bash
    npx tempest-db upgrade --sql > pending.sql
    sqlite3 app.db < pending.sql
    ```

=== "PostgreSQL"

    ```bash
    npx tempest-db upgrade --sql > pending.sql
    psql "$DATABASE_URL" -f pending.sql
    ```

Both clients go on after an error by default. The first lines of the script tell them to
stop at the first one (`.bail on` and `\set ON_ERROR_STOP on`), and then the exit code says
whether it went well.

The script is for the database the command read, as it was then: it reads without changing
anything, and refuses what `upgrade` would refuse. Running the same script twice, or after
another migration, is an error and changes nothing.

!!! warning "In another client, remove the lines that start with `.` or `\`"

    They are commands of `sqlite3` and `psql`. Set your client to stop at the first error
    and to use a single connection.

    When it does not stop, the script still protects itself: each transaction checks at the
    end that the migrations before it are there, that every row was copied and that none
    was left without the row it references, and undoes itself when something is missing. The
    error says what: `NOT NULL constraint failed: tempest_db_js_checks.every_row_was_copied`.
    What it cannot see is a failed `op.execute()` on SQLite, or any failed statement of a
    migration with `transaction: false`.

### Repairing a database that is not what its migrations say

Versions up to 0.11 recorded some changes on PostgreSQL without making them: a column that
became an enum stayed `TEXT`, a key lost its numbering, and a `UNIQUE` or a foreign key
changed on an existing column did not change. A renamed table left the type of its enum
with the old name (`accounts_role` on a column of `users`). The migrations are right and the database is
not, so `--autogenerate` sees nothing. `check` does, and says so:

```bash
npx tempest-db check
npx tempest-db revision -m "repair" --repair --out migrations
npx tempest-db upgrade
```

`--repair` compares the database with the history, which is why it wants no migration
pending. Every operation looks before it acts: the same migration does nothing on a
database that is right, and neither does reverting it.

!!! warning "Read the migration before applying it"

    A constraint no migration declares is dropped, and it may have been created by hand on
    purpose. Each one shows up in a warning when the file is generated.

!!! info "Sync and async take the same path"

    The CLI runs everything on `AsyncMigrationRunner`, which takes either kind of
    driver. A sync and an async driver have the same shape — the difference only
    shows up in the return value, and `await` normalizes both. That is why there is
    no `async` flag in the config for you to get wrong.

!!! warning "`check` per dialect"

    `checkDriftAsync` routes: **SQLite** through its `PRAGMA`s, **PostgreSQL** through
    `pg_catalog`, and **MySQL** returns an explicit "not implemented" message — MySQL
    introspection does not exist yet.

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
| SQLite | refuses a file that exists | replaces the file in one step; if anything fails, the old one stays whole, with what was in its `-wal`. Refuses an empty backup |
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

- `reflectSchema(models)` → IR; `planMigration(current, target, { dialect, renames })` →
  typed operations, only for what changed.
- `generateMigration(...)` → editable TS file with inverted `up()`/`down()`.
- `MigrationRunner.upgrade/downgrade` really applies/reverts, with a version table;
  the CLI uses `AsyncMigrationRunner` and runs on all three databases.
- Each migration is **one transaction under a lock** (PostgreSQL and SQLite); one that
  does not take a transaction says `transaction: false`.
- `check` compares database, migrations and models; `revision --repair` fixes a database
  that is not what its migrations say.
- An unknown argument on the CLI is an error, and nothing runs.
- **DAG** graph (`topoOrder`/`heads`) supports branch/merge.
- **SQL only in the dialect renderer** — never a loose `.sql` file.
