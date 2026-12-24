/**
 * `check` on SQLite: silent about spelling, loud about anything that behaves
 * differently.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Model,
  type ModelClass,
  NodeSqliteDriver,
  type TableConstraint,
  col,
  column,
  foreignKey,
  index,
  sql,
  unique,
} from "../src/index.js";
import {
  type Migration,
  checkDrift,
  introspectSqlite,
  planMigration,
  reflectSchema,
  runMigrationCli,
} from "../src/migrations/index.js";

let driver: NodeSqliteDriver;
beforeEach(() => {
  driver = NodeSqliteDriver.open(":memory:");
});
afterEach(() => driver.close());

const run = (...statements: string[]): void => {
  for (const statement of statements) driver.execute(statement, []);
};
const model = (extra: Partial<Record<"tableArgs", () => TableConstraint[]>>) => {
  class Post extends Model {
    static override tablename = "posts";
    static override tableArgs = extra.tableArgs ?? (() => []);
    id = column.integer().primaryKey();
    author = column.integer().references("users.id", { onDelete: "cascade" });
    title = column.text();
  }
  class User extends Model {
    static override tablename = "users";
    id = column.integer().primaryKey();
  }
  return [Post, User] as unknown as ModelClass[];
};
const USERS = "CREATE TABLE users (id INTEGER PRIMARY KEY)";
const POSTS =
  "CREATE TABLE posts (id INTEGER PRIMARY KEY, author INTEGER REFERENCES users (id) ON DELETE CASCADE, title TEXT";

describe("constraints", () => {
  it("does not take a unique index for a unique constraint", () => {
    run(USERS, `${POSTS})`, "CREATE UNIQUE INDEX by_title ON posts (title)");
    const [table] = Object.values(introspectSqlite(driver).tables).filter(
      ({ name }) => name === "posts",
    );
    expect(table?.uniqueConstraints).toEqual([]);
    expect(table?.indexes.map(({ name, unique }) => [name, unique])).toEqual([
      ["by_title", true],
    ]);
    const declared = model({
      tableArgs: () => [index(["title"], { name: "by_title", unique: true })],
    });
    expect(checkDrift(driver, declared)).toEqual([]);
  });

  it("reports what is missing and what is left over", () => {
    run(USERS, `${POSTS}, UNIQUE (title))`);
    expect(checkDrift(driver, model({}))).toEqual([
      'unique constraint "posts: (title)" exists in the database but not in the model',
    ]);
    const other = model({
      tableArgs: () => [unique("title"), unique("author", "title")],
    });
    expect(checkDrift(driver, other)).toEqual([
      'unique constraint "posts: (author,title)" is missing from the database',
    ]);
  });

  it("compares what a foreign key does", () => {
    run(USERS, `${POSTS.replace("ON DELETE CASCADE", "ON DELETE SET NULL")})`);
    expect(checkDrift(driver, model({}))).toEqual([
      'foreign key "posts: author=>users(id) on delete cascade" is missing from the database',
      'foreign key "posts: author=>users(id) on delete set null" exists in the database but not in the model',
    ]);
  });

  it("knows which column a foreign key points at when it does not say", () => {
    run(USERS, `${POSTS.replace("users (id)", "users")})`);
    expect(checkDrift(driver, model({}))).toEqual([]);
  });

  it("compares composite keys as pairs, whatever the order", () => {
    class Parent extends Model {
      static override tablename = "parents";
      a = column.integer().primaryKey();
      b = column.integer().primaryKey();
    }
    class Child extends Model {
      static override tablename = "children";
      static override tableArgs = () => [foreignKey(["y", "x"], "parents", ["b", "a"])];
      id = column.integer().primaryKey();
      x = column.integer();
      y = column.integer();
    }
    run(
      "CREATE TABLE parents (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b))",
      "CREATE TABLE children (id INTEGER PRIMARY KEY, x INTEGER, y INTEGER, FOREIGN KEY (x, y) REFERENCES parents (a, b))",
    );
    const models = [Parent, Child] as unknown as ModelClass[];
    expect(checkDrift(driver, models)).toEqual([]);
  });
});

describe("indexes", () => {
  const declared = model({
    tableArgs: () => [
      index(["title"], { name: "by_title", where: col("title").eq("x") }),
    ],
  });

  it("tells a partial index from a full one", () => {
    run(USERS, `${POSTS})`, "CREATE INDEX by_title ON posts (title)");
    expect(checkDrift(driver, declared)).toEqual([
      'index "posts.by_title" differs: model (title partial), db (title)',
    ]);
    run(
      "DROP INDEX by_title",
      "CREATE INDEX by_title ON posts (title) WHERE title = 'x'",
    );
    expect(checkDrift(driver, declared)).toEqual([]);
  });

  it("leaves an index over an expression alone", () => {
    run(USERS, `${POSTS})`, "CREATE INDEX lowered ON posts (lower(title))");
    expect(checkDrift(driver, model({}))).toEqual([]);
  });
});

describe("names", () => {
  it("can hold a quote and a space", () => {
    class Odd extends Model {
      static override tablename = 'odd "table';
      static override tableArgs = () => [unique("a b")];
      id = column.integer().primaryKey();
      "a b" = column.text();
    }
    run(
      `CREATE TABLE "odd ""table" (id INTEGER PRIMARY KEY, "a b" TEXT, UNIQUE ("a b"))`,
    );
    expect(checkDrift(driver, [Odd as unknown as ModelClass])).toEqual([]);
  });
});

describe("a default that is the current moment", () => {
  class Event extends Model {
    static override tablename = "events";
    id = column.integer().primaryKey();
    at = column.timestamp().notNull().default(sql.now());
    day = column.date().notNull().default(sql.currentDate());
  }
  const models = [Event as unknown as ModelClass];
  const migrations: Migration[] = [
    {
      revision: "1",
      downRevision: [],
      up: (op) => {
        const [table] = Object.values(reflectSchema(models).tables);
        if (table) op.createTable(table);
      },
      down: () => undefined,
    },
  ];
  const config = { dialect: "sqlite" as const, migrations, models };

  it("is the same in a database an earlier version created", async () => {
    run(
      "CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, day TEXT NOT NULL DEFAULT CURRENT_DATE)",
      "CREATE TABLE tempest_db_js_migrations (revision TEXT PRIMARY KEY, applied_at TEXT NOT NULL, down_revision TEXT NOT NULL DEFAULT '')",
      "INSERT INTO tempest_db_js_migrations VALUES ('1', '2026-01-01', '')",
    );
    expect(await runMigrationCli(["check"], { driver, ...config })).toEqual({
      code: 0,
      lines: ["no drift; models match migrations"],
    });
    const schema = reflectSchema(models);
    expect(planMigration(schema, schema, { dialect: "sqlite" })).toEqual([]);
  });

  it("sorts with, and equals, what the query builder stores", async () => {
    await runMigrationCli(["upgrade"], { driver, ...config });
    run("INSERT INTO events (id) VALUES (1)");
    const { rows } = driver.execute("SELECT at, day FROM events", []);
    const { at, day } = rows[0] as { at: string; day: string };
    expect(new Date(at).toISOString()).toBe(at);
    expect(day).toBe(`${at.slice(0, 10)}T00:00:00.000Z`);
  });
});
