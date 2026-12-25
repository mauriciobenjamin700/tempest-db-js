/**
 * Generated migrations against a real PostgreSQL, one behaviour at a time: what they
 * change, what they must leave alone, what `check` sees, and what `--repair` fixes.
 *
 * Gated on `TEST_DATABASE_URL`, in a database of its own because `check` looks at the
 * whole schema.
 */
import { stripTypeScriptTypes } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type Column,
  Model,
  type ModelClass,
  type TableConstraint,
  check,
  col,
  column,
  createEngine,
  index,
  unique,
} from "../src/index.js";
import {
  type CliResult,
  type Migration,
  checkDriftPostgres,
  introspectPostgres,
  runMigrationCli,
} from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;
const DATABASE = `tempest_db_js_schema_changes_test_${process.pid}`;

// biome-ignore lint/suspicious/noExplicitAny: a column of any type.
type Columns = Record<string, Column<any, any>>;

/** Build a model out of its parts. */
function table(
  name: string,
  columns: () => Columns,
  args: () => TableConstraint[] = () => [],
): ModelClass {
  class Generated extends Model {
    static override tablename = name;
    static override tableArgs = args;
    constructor() {
      super();
      Object.assign(this, columns());
    }
  }
  return Generated as unknown as ModelClass;
}

const id = (): Columns => ({ id: column.integer().primaryKey() });

/** Run one statement on the server's default database, then disconnect. */
async function onAdminConnection(statement: string): Promise<void> {
  const admin = createEngine(url as string);
  try {
    await admin.session().raw(statement).rowsAffected();
  } finally {
    await admin.close();
  }
}

describe.skipIf(!url)("schema changes on PostgreSQL", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let history: Migration[] = [];
  let models: ModelClass[] = [];

  const run = async (...statements: string[]): Promise<void> => {
    for (const statement of statements) await driver.execute(statement, []);
  };
  /** The first column of every row. */
  const values = async (query: string): Promise<unknown[]> =>
    (await driver.execute(query, [])).rows.map((row) => Object.values(row)[0]);
  const cli = (...argv: string[]): Promise<CliResult> =>
    runMigrationCli(argv, { driver, dialect: "postgresql", migrations: history, models });

  /** Generate a migration, add it to the history, and apply it. */
  const generate = async (...options: string[]): Promise<CliResult> => {
    const result = await cli("revision", "-m", `step ${history.length}`, ...options);
    expect(result.lines.join("\n")).toContain("export const up");
    const code = stripTypeScriptTypes(result.lines.join("\n"));
    const module = (await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
    )) as { default: Migration };
    history.push(module.default);
    await cli("upgrade");
    return result;
  };
  /** Bring the database to these models, and check that nothing is left to do. */
  const migrateTo = async (...next: ModelClass[]): Promise<void> => {
    models = next;
    await generate("--autogenerate");
    expect(await cli("check")).toEqual({
      code: 0,
      lines: ["no drift; models match migrations"],
    });
  };

  beforeAll(async () => {
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await onAdminConnection(`CREATE DATABASE ${DATABASE}`);
    const target = new URL(url as string);
    target.pathname = `/${DATABASE}`;
    engine = createEngine(target.toString());
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
  });
  beforeEach(async () => {
    await run("DROP SCHEMA public CASCADE", "CREATE SCHEMA public");
    history = [];
    models = [];
  });
  afterAll(async () => {
    await engine?.close();
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  describe("what a migration leaves alone", () => {
    it("keeps numbering the key when the key or another column changes", async () => {
      await migrateTo(table("jobs", () => ({ ...id(), note: column.varchar(5) })));
      await run("INSERT INTO jobs (note) VALUES ('a'), ('b')");
      await migrateTo(
        table("jobs", () => ({
          id: column.bigInteger().primaryKey(),
          note: column.varchar(9).notNull().default("-"),
        })),
      );
      await run("INSERT INTO jobs DEFAULT VALUES");
      expect(await values("SELECT id::text FROM jobs ORDER BY id")).toEqual([
        "1",
        "2",
        "3",
      ]);
    });

    it("keeps an identity when its column changes type", async () => {
      const seq = (type: () => Column<number>) =>
        table("jobs", () => ({ ...id(), seq: type().identity({ always: true }) }));
      await migrateTo(seq(() => column.smallInteger()));
      await run("INSERT INTO jobs DEFAULT VALUES");
      await migrateTo(seq(() => column.integer()));
      await run("INSERT INTO jobs DEFAULT VALUES");
      expect(await values("SELECT seq FROM jobs ORDER BY id")).toEqual([1, 2]);
    });
  });

  describe("constraints on a column that exists", () => {
    it("are enforced after they are added, and gone after they are removed", async () => {
      const users = table("users", id);
      const plain = table("jobs", () => ({ ...id(), owner: column.integer() }));
      await migrateTo(users, plain);
      await migrateTo(
        users,
        table("jobs", () => ({
          ...id(),
          owner: column
            .integer()
            .unique()
            .references("users.id", { onDelete: "cascade" }),
        })),
      );
      await run("INSERT INTO users VALUES (1)", "INSERT INTO jobs (owner) VALUES (1)");
      await expect(run("INSERT INTO jobs (owner) VALUES (1)")).rejects.toThrow(/unique/);
      await expect(run("INSERT INTO jobs (owner) VALUES (2)")).rejects.toThrow(/foreign/);
      await run("DELETE FROM users");
      expect(await values("SELECT id FROM jobs")).toEqual([]);
      await migrateTo(users, plain);
      await run("INSERT INTO jobs (owner) VALUES (7), (7)");
    });

    it("change the action of a foreign key", async () => {
      const users = table("users", id);
      const jobs = (onDelete: "cascade" | "set null") =>
        table("jobs", () => ({
          ...id(),
          owner: column.integer().references("users.id", { onDelete }),
        }));
      await migrateTo(users, jobs("cascade"));
      await run("INSERT INTO users VALUES (1)", "INSERT INTO jobs (owner) VALUES (1)");
      await migrateTo(users, jobs("set null"));
      await run("DELETE FROM users");
      expect(await values("SELECT owner FROM jobs")).toEqual([null]);
    });

    it("replace the primary key under a foreign key", async () => {
      const parents = (key: "id" | "code") =>
        table("parents", () => ({
          id: key === "id" ? column.integer().primaryKey() : column.integer().notNull(),
          code: key === "id" ? column.text().notNull() : column.text().primaryKey(),
        }));
      const child = (target: "id" | "code") =>
        table("children", () => ({
          ...id(),
          parent:
            target === "id"
              ? column.integer().references("parents.id")
              : column.text().references("parents.code"),
        }));
      await migrateTo(parents("id"), child("id"));
      await migrateTo(parents("code"), child("code"));
      await migrateTo(parents("id"), child("id"));
    });
  });

  describe("an enum column", () => {
    const jobs = (status: () => Columns[string]) =>
      table("jobs", () => ({ ...id(), status: status() }));

    it("gains and loses values, and keeps its rows and its default", async () => {
      await migrateTo(jobs(() => column.enum("new", "done").notNull().default("new")));
      await run("INSERT INTO jobs DEFAULT VALUES");
      await migrateTo(
        jobs(() => column.enum("new", "failed", "done").notNull().default("failed")),
      );
      await run("INSERT INTO jobs DEFAULT VALUES");
      expect(await values("SELECT status::text FROM jobs ORDER BY jobs.status")).toEqual([
        "new",
        "failed",
      ]);
      await migrateTo(jobs(() => column.enum("failed", "new").notNull().default("new")));
      expect(await values("SELECT status::text FROM jobs ORDER BY jobs.status")).toEqual([
        "failed",
        "new",
      ]);
      await expect(run("INSERT INTO jobs (status) VALUES ('done')")).rejects.toThrow();
    });

    it("refuses to lose a value that is in use, and changes nothing", async () => {
      await migrateTo(jobs(() => column.enum("new", "done")));
      await run("INSERT INTO jobs (status) VALUES ('done')");
      models = [jobs(() => column.enum("new"))];
      await expect(generate("--autogenerate")).rejects.toThrow(/it was rolled back/);
      expect(await values("SELECT status::text FROM jobs")).toEqual(["done"]);
    });

    it("comes from text and goes back to it", async () => {
      await migrateTo(jobs(() => column.text().default("new")));
      await run("INSERT INTO jobs DEFAULT VALUES");
      await migrateTo(jobs(() => column.enum("new", "done").default("new")));
      expect(await values("SELECT pg_typeof(status)::text FROM jobs")).toEqual([
        "jobs_status",
      ]);
      await cli("downgrade");
      expect(await values("SELECT pg_typeof(status)::text FROM jobs")).toEqual(["text"]);
      expect(
        await values("SELECT count(*)::int FROM pg_type WHERE typtype = 'e'"),
      ).toEqual([0]);
    });

    it("keeps its type through a rename of its table", async () => {
      const status = () => column.enum("new", "done").notNull().default("new");
      await migrateTo(jobs(status));
      await run("INSERT INTO jobs DEFAULT VALUES");
      models = [table("tasks", () => ({ ...id(), status: status() }))];
      await generate("--autogenerate", "--autorename");
      expect((await cli("check")).code).toBe(0);
      await migrateTo(
        table("tasks", () => ({ ...id(), status: status() })),
        jobs(status),
      );
      expect(await values("SELECT status::text FROM tasks")).toEqual(["new"]);
    });
  });

  it("numbers a key again although a renamed table still has the sequence", async () => {
    const plain = (name: string) =>
      table(name, () => ({
        id: column.integer().notNull(),
        code: column.text().primaryKey(),
      }));
    await migrateTo(table("jobs", id));
    models = [table("tasks", id)];
    await generate("--autogenerate", "--rename-table", "jobs:tasks");
    await migrateTo(table("tasks", id), plain("jobs"));
    await migrateTo(
      table("tasks", id),
      table("jobs", () => ({ ...id(), code: column.text() })),
    );
    await run("INSERT INTO tasks DEFAULT VALUES", "INSERT INTO jobs DEFAULT VALUES");
    expect(await values("SELECT id FROM jobs")).toEqual([1]);
  });

  describe("check", () => {
    it("looks at the table it was asked about, whatever its name or schema", async () => {
      await run(
        "CREATE SCHEMA other",
        "CREATE TABLE other.users (id text, extra text)",
        'CREATE TABLE "Users" (id serial PRIMARY KEY, email text UNIQUE)',
        "CREATE TABLE users (id serial PRIMARY KEY)",
      );
      const mixed = table("Users", () => ({ ...id(), email: column.text().unique() }));
      expect(await checkDriftPostgres(driver, [mixed, table("users", id)])).toEqual([]);
      expect(Object.keys((await introspectPostgres(driver)).tables)).toEqual([
        "Users",
        "users",
      ]);
      await run("DROP SCHEMA other CASCADE");
    });

    it("does not mistake a spelling for a difference", async () => {
      await migrateTo(
        table(
          "all_types",
          () => ({
            ...id(),
            at: column.datetime(),
            seen: column.timestamp({ timezone: true }),
            day: column.date(),
            fee: column.numeric(10, 2),
            any: column.numeric(),
            code: column.char(3),
            name: column.varchar(50),
            tags: column.array(column.varchar(10)),
            grid: column.array(column.array(column.integer())),
            kinds: column.array(column.enum("a", "b")),
            doc: column.jsonb(),
            raw: column.json(),
            key: column.uuid(),
            bytes: column.blob().default(new Uint8Array([1, 0, 255])),
            state: column.enum("a", "b"),
          }),
          () => [check(col("fee").gte(0))],
        ),
      );
      expect(await values("SELECT count(*)::int FROM all_types")).toEqual([0]);
      await run("INSERT INTO all_types DEFAULT VALUES");
      expect(await values("SELECT encode(bytes, 'hex') FROM all_types")).toEqual([
        "0100ff",
      ]);
    });

    it("sees a difference of the same family", async () => {
      await run(
        "CREATE TYPE mood AS ENUM ('sad')",
        "CREATE TABLE t (id serial PRIMARY KEY, name varchar(20), at timestamp, doc json, fee numeric(8, 2), mood mood, ip inet)",
      );
      const wanted = table("t", () => ({
        ...id(),
        name: column.varchar(50),
        at: column.timestamp({ timezone: true }),
        doc: column.jsonb(),
        fee: column.numeric(10, 2),
        mood: column.enum("sad", "happy"),
        ip: column.text(),
      }));
      expect(await checkDriftPostgres(driver, [wanted])).toEqual([
        'column "t.name" type differs: model varchar(50), db varchar(20)',
        'column "t.at" type differs: model timestamp with time zone, db timestamp',
        'column "t.doc" type differs: model jsonb, db json',
        'column "t.fee" type differs: model numeric(10, 2), db numeric(8, 2)',
        'column "t.mood" type differs: model enum(sad, happy), db enum(sad)',
        'column "t.ip" type differs: model text, db inet',
      ]);
    });

    it("sees extra constraints, other actions, and an index that is not there", async () => {
      await run(
        "CREATE TABLE users (id serial PRIMARY KEY)",
        "CREATE TABLE jobs (id serial PRIMARY KEY, owner integer REFERENCES users (id) ON DELETE CASCADE, a integer UNIQUE, CONSTRAINT positive CHECK (a > 0))",
        "CREATE INDEX by_owner ON jobs (owner) WHERE owner > 0",
      );
      const wanted = [
        table("users", id),
        table(
          "jobs",
          () => ({
            ...id(),
            owner: column.integer().references("users.id"),
            a: column.integer(),
          }),
          () => [index(["owner"], { name: "by_owner" })],
        ),
      ];
      expect(await checkDriftPostgres(driver, wanted)).toEqual([
        'foreign key "jobs: owner=>users(id)" is missing from the database',
        'foreign key "jobs: owner=>users(id) on delete cascade" exists in the database but not in the model',
        'unique constraint "jobs: (a)" exists in the database but not in the model',
        'index "jobs.by_owner" differs: model (owner), db (owner partial)',
        'check constraint "jobs.positive" exists in the database but not in the model',
      ]);
    });

    it("sees an index a failed CREATE INDEX CONCURRENTLY left behind", async () => {
      await run(
        "CREATE TABLE t (id serial PRIMARY KEY, a integer)",
        "INSERT INTO t (a) VALUES (1), (1)",
      );
      await expect(
        run("CREATE UNIQUE INDEX CONCURRENTLY by_a ON t (a)"),
      ).rejects.toThrow();
      const wanted = table(
        "t",
        () => ({ ...id(), a: column.integer() }),
        () => [index(["a"], { name: "by_a", unique: true })],
      );
      const issues = await checkDriftPostgres(driver, [wanted]);
      expect(issues.join("\n")).toContain('index "t.by_a" is invalid');
    });

    it("compares a name PostgreSQL had to cut", async () => {
      const long = "a_really_long_table_name_that_goes_on_and_on_for_a_while";
      await migrateTo(
        table(
          long,
          () => ({ ...id(), first_column: column.text(), second_column: column.text() }),
          () => [index(["first_column", "second_column"]), unique("second_column")],
        ),
      );
    });
  });

  describe("a database an earlier version left half migrated", () => {
    const users = table("users", id);
    const jobs = table(
      "jobs",
      () => ({
        ...id(),
        status: column.enum("new", "done").notNull().default("new"),
        owner: column.integer().references("users.id", { onDelete: "cascade" }),
        code: column.text().unique(),
        seq: column.bigInteger().identity(),
        area: column.text().notNull(),
      }),
      () => [unique("area", "code")],
    );

    beforeEach(async () => {
      await migrateTo(users, jobs);
      await run(
        "INSERT INTO users VALUES (1)",
        "INSERT INTO jobs (owner, code, area) VALUES (1, 'a', 'x'), (1, 'b', 'x')",
      );
    });

    it("is reported by check, and put right by revision --repair", async () => {
      await run(
        "ALTER TABLE jobs ALTER COLUMN status DROP DEFAULT",
        "ALTER TABLE jobs ALTER COLUMN status TYPE text",
        "ALTER TABLE jobs ALTER COLUMN status SET DEFAULT 'new'",
        "ALTER TABLE jobs ALTER COLUMN id DROP DEFAULT",
        "ALTER TABLE jobs ALTER COLUMN seq DROP IDENTITY",
        "ALTER TABLE jobs DROP CONSTRAINT jobs_code_key",
        "ALTER TABLE jobs DROP CONSTRAINT jobs_owner_fkey",
        "ALTER TABLE jobs ADD FOREIGN KEY (owner) REFERENCES users (id)",
        "ALTER TABLE jobs ADD CONSTRAINT stale UNIQUE (owner, code)",
        "ALTER TABLE jobs DROP CONSTRAINT jobs_pkey",
        "ALTER TABLE jobs ADD PRIMARY KEY (id, area)",
      );
      const found = await cli("check");
      expect(found.code).toBe(1);
      expect(found.lines).toContain(
        'drift: column "jobs.status" type differs: model enum(new, done), db text',
      );
      expect(found.lines).toContain(
        'drift: column "jobs.id" is not numbered by the database, so an insert without it fails',
      );
      expect(found.warnings?.join()).toContain("revision -m <msg> --repair");

      const { warnings } = await generate("--repair");
      expect(warnings?.join("\n")).toContain("drops the constraint stale of jobs");
      expect(await cli("check")).toEqual({
        code: 0,
        lines: ["no drift; models match migrations"],
      });
      await run("INSERT INTO jobs (owner, code, area) VALUES (1, 'c', 'x')");
      expect(await values("SELECT id FROM jobs ORDER BY id")).toEqual([1, 2, 3]);
      expect(await values("SELECT seq::int FROM jobs ORDER BY id")).toEqual([1, 2, 3]);
      expect(await values("SELECT status::text FROM jobs")).toEqual([
        "new",
        "new",
        "new",
      ]);

      await cli("downgrade");
      expect((await cli("check")).lines).toEqual([expect.stringMatching(/^pending: /)]);
    });

    it("repairs the values of an enum", async () => {
      await run("ALTER TYPE jobs_status ADD VALUE 'extra'");
      await generate("--repair");
      expect((await cli("check")).code).toBe(0);
    });

    it("needs nothing when nothing is wrong, and runs on such a database", async () => {
      const healthy = await cli("revision", "-m", "r", "--repair");
      expect(healthy.warnings).toEqual([
        "there is nothing to change; the generated migration is empty",
      ]);
      await run("ALTER TABLE jobs ALTER COLUMN id DROP DEFAULT");
      await generate("--repair");
      await cli("downgrade");
      await cli("upgrade");
      expect((await cli("check")).code).toBe(0);
    });

    it("is not compared while migrations are pending", async () => {
      history.push({
        revision: "later",
        downRevision: [history[0]?.revision ?? ""],
        up: () => undefined,
        down: () => undefined,
      });
      const { code, lines } = await cli("revision", "-m", "r", "--repair");
      expect(code).toBe(1);
      expect(lines[0]).toContain("pending: later");
    });
  });
});
