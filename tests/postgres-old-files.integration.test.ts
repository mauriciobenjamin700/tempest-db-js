/**
 * Files version 0.11.3 generated, with their operations in the order it wrote them,
 * run on a real PostgreSQL. They did less than they say then, and have to work now.
 *
 * Gated on `TEST_DATABASE_URL`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type TableConstraint,
  check,
  col,
  column,
  index,
  unique,
} from "../src/index.js";
import {
  type ColumnIR,
  type Migration,
  type NamedConstraint,
  type Operation,
  type TableIR,
  reflectSchema,
} from "../src/migrations/index.js";
import { invert, invertAll } from "../src/migrations/operations.js";
import {
  type Columns,
  History,
  loadMigration,
  table,
} from "./support/migration-history.js";
import { PostgresDatabase, firstColumn } from "./support/postgres-database.js";

const url = process.env.TEST_DATABASE_URL;
const id = (): Columns => ({ id: column.integer().primaryKey() });
type Models = Parameters<typeof reflectSchema>[0];

/** The file 0.11.3 wrote for these operations. */
function file(revision: string, parents: string[], operations: Operation[]): Migration {
  return {
    revision,
    downRevision: parents,
    up: (op) => {
      for (const operation of operations) op.run(operation);
    },
    down: (op) => {
      for (const operation of invertAll(operations)) op.run(operation);
    },
  };
}

const creation = (models: Models): Operation[] =>
  Object.values(reflectSchema(models).tables).map((t) => ({
    kind: "create_table",
    table: t,
  }));

/** An `alter_column` between two versions of a schema. */
function change(from: Models, to: Models, name: string, field: string): Operation {
  const column_ = (models: Models): ColumnIR =>
    reflectSchema(models).tables[name]?.columns[field] as ColumnIR;
  return {
    kind: "alter_column",
    table: name,
    name: field,
    from: column_(from),
    to: column_(to),
  };
}

describe.skipIf(!url)("files of version 0.11.3 on PostgreSQL", () => {
  let database: PostgresDatabase;
  let driver: AsyncDriver;

  beforeAll(async () => {
    database = await PostgresDatabase.create(
      url as string,
      `tempest_db_js_old_files_test_${process.pid}`,
    );
    driver = database.connect();
  });
  beforeEach(async () => {
    await driver.execute("DROP SCHEMA public CASCADE", []);
    await driver.execute("CREATE SCHEMA public", []);
  });
  afterAll(() => database?.drop());

  /** Run both files up and down, and check the database at each end. */
  const upAndDown = async (before: Models, after: Models, second: Operation[]) => {
    const history = new History(driver, "postgresql");
    history.migrations.push(file("a", [], creation(before)), file("b", ["a"], second));
    const clean = ["no drift; models match migrations"];
    history.models = [...after];
    await history.cli("upgrade");
    expect((await history.cli("check")).lines).toEqual(clean);
    await history.cli("downgrade");
    history.migrations.pop();
    history.models = [...before];
    expect((await history.cli("check")).lines).toEqual(clean);
    await history.cli("downgrade");
    expect(
      await firstColumn(
        driver,
        "SELECT relname::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'",
      ),
    ).toEqual(["tempest_db_js_migrations"]);
  };

  it("renames a table others reference, and goes back", async () => {
    const models = (name: string): Models => [
      table(name, () => ({ ...id(), name: column.text() })),
      table("posts", () => ({
        ...id(),
        owner: column.integer().references(`${name}.id`, { onDelete: "cascade" }),
      })),
    ];
    const [before, after] = [models("accounts"), models("users")];
    await upAndDown(before, after, [
      { kind: "rename_table", from: "accounts", to: "users" },
      change(before, after, "posts", "owner"),
    ]);
  });

  it("drops a unique constraint together with the foreign key that uses it", async () => {
    const before: Models = [
      table("users", () => ({ ...id(), email: column.varchar(80).unique() })),
      table("posts", () => ({
        ...id(),
        owner: column.varchar(80).references("users.email"),
      })),
    ];
    const after: Models = [
      table("users", () => ({ ...id(), email: column.varchar(80) })),
      table("posts", () => ({ ...id(), owner: column.varchar(80) })),
    ];
    await upAndDown(before, after, [
      change(before, after, "users", "email"),
      change(before, after, "posts", "owner"),
    ]);
  });

  it("renames a column with the index named after it, and goes back", async () => {
    const jobs = (name: string): Models => [
      table(
        "jobs",
        () => ({ ...id(), [name]: column.integer() }),
        () => [index([name]), check(col(name).gte(0), { name: "ck_jobs" })],
      ),
    ];
    const [before, after] = [jobs("size"), jobs("bytes")];
    const parts = (models: Models): Operation[] => {
      const { indexes, checks } = reflectSchema(models).tables.jobs as TableIR;
      return [
        ...checks.map(
          (constraint): Operation => ({
            kind: "add_constraint",
            table: "jobs",
            constraint: { type: "check", constraint },
          }),
        ),
        ...indexes.map(
          (ix): Operation => ({ kind: "create_index", table: "jobs", index: ix }),
        ),
      ];
    };
    const [[oldCheck, oldIndex], [newCheck, newIndex]] = [parts(before), parts(after)];
    await upAndDown(before, after, [
      { kind: "rename_column", table: "jobs", from: "size", to: "bytes" },
      invert(oldCheck as Operation),
      newCheck as Operation,
      invert(oldIndex as Operation),
      newIndex as Operation,
    ]);
  });

  it("drops a unique constraint over the key, and not the key", async () => {
    const jobs = (args?: () => TableConstraint[]): Models => [table("jobs", id, args)];
    const [before, after] = [jobs(() => [unique("id")]), jobs()];
    const constraint = { name: "uq_jobs_id", columns: ["id"] };
    await upAndDown(before, after, [
      {
        kind: "drop_constraint",
        table: "jobs",
        constraint: { type: "unique", constraint },
      },
    ]);
  });

  it("renames the key a unique constraint repeats, and keeps the key", async () => {
    const jobs = (name: string): Models => [
      table(
        "jobs",
        () => ({ [name]: column.integer().primaryKey() }),
        () => [unique(name)],
      ),
    ];
    const swap = (name: string): NamedConstraint => ({
      type: "unique",
      constraint: { name: `uq_jobs_${name}`, columns: [name] },
    });
    await upAndDown(jobs("id"), jobs("number"), [
      { kind: "rename_column", table: "jobs", from: "id", to: "number" },
      { kind: "drop_constraint", table: "jobs", constraint: swap("id") },
      { kind: "add_constraint", table: "jobs", constraint: swap("number") },
    ]);
  });

  it("goes on from a rename that left the name of a repeated constraint", async () => {
    const models = (name: string, size: Columns[string]): Models => [
      table(
        name,
        () => ({ ...id(), size }),
        () => [unique("size")],
      ),
    ];
    const before = models("jobs", column.integer().unique());
    const after = models("tasks", column.integer().unique().default(1));
    const history = new History(driver, "postgresql");
    history.migrations.push(
      file("a", [], creation(before)),
      file("b", ["a"], [{ kind: "rename_table", from: "jobs", to: "tasks" }]),
    );
    await history.cli("upgrade");
    await history.add([...after]);
    await history.cli("upgrade");
    expect((await history.cli("check")).code).toBe(0);
    expect(
      await firstColumn(
        driver,
        "SELECT conname::text FROM pg_constraint WHERE conrelid = 'tasks'::regclass AND contype = 'u'",
      ),
    ).toEqual(["uq_tasks_size"]);
    await history.cli("downgrade", "3");
  });

  describe("turning a text with conditions over it into an enum", () => {
    const jobs = (state: () => Columns[string]): Models => [
      table(
        "jobs",
        () => ({ ...id(), state: state() }),
        () => [
          check(col("state").ne("x"), { name: "ck_state" }),
          index(["id"], { name: "ix_new", where: { state: "new" } }),
        ],
      ),
    ];
    const before = jobs(() => column.text());
    const after = jobs(() => column.enum("new", "x"));
    const second = [change(before, after, "jobs", "state")];

    it("writes the conditions again", () => upAndDown(before, after, second));

    it("is repaired where 0.11.3 left the text", async () => {
      const history = new History(driver, "postgresql");
      history.migrations.push(file("a", [], creation(before)), file("b", ["a"], second));
      history.models = [...after];
      await driver.execute(
        "CREATE TABLE jobs (id serial PRIMARY KEY, state text, CONSTRAINT ck_state CHECK (state <> 'x'))",
        [],
      );
      await driver.execute("CREATE INDEX ix_new ON jobs (id) WHERE state = 'new'", []);
      await driver.execute("INSERT INTO jobs (state) VALUES ('new')", []);
      await driver.execute(
        "CREATE TABLE tempest_db_js_migrations (revision TEXT PRIMARY KEY, applied_at TEXT NOT NULL, down_revision TEXT NOT NULL)",
        [],
      );
      await driver.execute(
        "INSERT INTO tempest_db_js_migrations VALUES ('a', '2026-01-01', ''), ('b', '2026-01-01', 'a')",
        [],
      );
      expect((await history.cli("check")).code).toBe(1);
      const { lines } = await history.cli("revision", "-m", "fix", "--repair");
      history.migrations.push(await loadMigration(lines.join("\n")));
      await history.cli("upgrade");
      expect((await history.cli("check")).code).toBe(0);
      await history.cli("downgrade", "3");
    });
  });
});
