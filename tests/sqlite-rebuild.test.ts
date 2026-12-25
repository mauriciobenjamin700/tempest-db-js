/**
 * What a rebuild must not take from a SQLite table without saying so: things the
 * migrations cannot describe, rows an earlier version left behind, and the rowid.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Model,
  type ModelClass,
  NodeSqliteDriver,
  check,
  col,
  column,
  index,
} from "../src/index.js";
import type { Migration } from "../src/migrations/index.js";
import { History, table } from "./support/migration-history.js";

describe("rebuilding a SQLite table", () => {
  let driver: NodeSqliteDriver;
  let history: History;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    history = new History(driver, "sqlite");
  });
  afterEach(() => driver.close());

  /** Run statements one by one. */
  const run = (...statements: string[]): void => {
    for (const sql of statements) driver.execute(sql, []);
  };

  /** Every row of a query, as plain objects. */
  const rows = (sql: string): Record<string, unknown>[] =>
    driver.execute(sql, []).rows.map((row) => ({ ...(row as object) }));

  /** Take a table that is already there as the first migration. */
  const adopt = async (model: ModelClass, ...statements: string[]): Promise<void> => {
    run(...statements);
    await history.add([model]);
    const [first] = history.migrations as [Migration];
    history.migrations[0] = { ...first, transaction: false, up: () => undefined };
    await history.cli("upgrade");
    history.migrations[0] = first;
  };

  /** Say what the last migration may lose. */
  const accept = (...losses: string[]): void => {
    const last = history.migrations.pop() as Migration;
    history.migrations.push({ ...last, mayLose: { users: losses } });
  };

  describe("with something the migrations do not know about", () => {
    const users = (extra: () => { age: ReturnType<typeof column.integer> }): ModelClass =>
      table("users", () => ({
        id: column.integer().primaryKey(),
        email: column.text().notNull().unique(),
        ...extra(),
      }));
    const before = users(() => ({ age: column.integer() }));
    const after = users(() => ({ age: column.integer().default(0) }));
    const created =
      "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, age INTEGER CHECK (age >= 0)) STRICT";
    const losses = [
      "STRICT",
      "AUTOINCREMENT",
      "COLLATE NOCASE on email",
      "CHECK (age >= 0)",
    ];

    it("refuses, names it, and changes nothing", async () => {
      await adopt(before, created, "INSERT INTO users (email) VALUES ('ana@x')");
      await history.add([after]);
      await expect(history.cli("upgrade")).rejects.toThrow(
        `mayLose: { "users": ${JSON.stringify(losses)} }`,
      );
      expect(rows("SELECT sql FROM sqlite_master WHERE name = 'users'")).toEqual([
        { sql: created },
      ]);
    });

    it("goes on when the migration accepts every loss, and only then", async () => {
      await adopt(before, created, "INSERT INTO users (email) VALUES ('ana@x')");
      await history.add([after]);
      accept("strict", "AUTOINCREMENT", "CHECK(age>=0)");
      await expect(history.cli("upgrade")).rejects.toThrow(
        'mayLose: { "users": ["COLLATE NOCASE on email"] }',
      );
      accept(...losses);
      await history.cli("upgrade");
      expect(rows("SELECT * FROM users")).toEqual([{ id: 1, email: "ana@x", age: null }]);
    });

    it("does not stop for what the new version declares", async () => {
      await adopt(
        before,
        "CREATE TABLE users (id INTEGER PRIMARY KEY NOT NULL UNIQUE, email TEXT NOT NULL, age INTEGER, CHECK (age >= 0))",
        "CREATE UNIQUE INDEX by_email ON users (email)",
      );
      await history.add([
        table(
          "users",
          () => ({
            id: column.integer().primaryKey(),
            email: column.text().notNull(),
            age: column.integer().default(0),
          }),
          () => [
            check(col("age").gte(0), { name: "ck_age" }),
            index(["email"], { name: "by_email", unique: true }),
          ],
        ),
      ]);
      await history.cli("upgrade");
      expect((await history.cli("check")).lines).toEqual([
        "no drift; models match migrations",
      ]);
    });

    it("names a constraint, a default and a collated index nobody declared", async () => {
      await adopt(
        before,
        "CREATE TABLE teams (id INTEGER PRIMARY KEY)",
        "CREATE TABLE users (id INTEGER PRIMARY KEY NOT NULL, email TEXT NOT NULL UNIQUE, age INTEGER NOT NULL DEFAULT 1 REFERENCES teams (id) DEFERRABLE INITIALLY DEFERRED, UNIQUE (age, email) ON CONFLICT REPLACE)",
      );
      await history.add([after]);
      await expect(history.cli("upgrade")).rejects.toThrow(
        [
          "NOT NULL on age",
          "REFERENCES teams on age",
          "DEFERRABLE on age",
          "UNIQUE (age, email)",
          "ON CONFLICT REPLACE on age, email",
        ].join("; "),
      );
    });

    it("names what a declared index has in the database only", async () => {
      const indexed = (age: () => ReturnType<typeof column.integer>): ModelClass =>
        table(
          "users",
          () => ({ id: column.integer().primaryKey(), email: column.text(), age: age() }),
          () => [index(["email"], { name: "by_email" })],
        );
      await history.add([indexed(() => column.integer())]);
      await history.cli("upgrade");
      run(
        "DROP INDEX by_email",
        "CREATE UNIQUE INDEX by_email ON users (email COLLATE NOCASE DESC) WHERE age > 1",
      );
      await history.add([indexed(() => column.integer().default(0))]);
      await expect(history.cli("upgrade")).rejects.toThrow(
        ["UNIQUE", "COLLATE NOCASE", "DESC", "WHERE"]
          .map((trait) => `${trait} on index by_email`)
          .join("; "),
      );
    });

    it("copies the values of a generated column that may become a plain one", async () => {
      const model = (label: () => ReturnType<typeof column.text>): ModelClass =>
        table("users", () => ({
          id: column.integer().primaryKey(),
          name: column.text(),
          label: label(),
        }));
      await adopt(
        model(() => column.text()),
        "CREATE TABLE users (id INTEGER PRIMARY KEY NOT NULL, name TEXT, label TEXT AS (upper(name)) STORED)",
        "INSERT INTO users (id, name) VALUES (1, 'ana')",
      );
      await history.add([model(() => column.text().default(""))]);
      await expect(history.cli("upgrade")).rejects.toThrow(
        "GENERATED ALWAYS AS (upper(name)) on label",
      );
      accept("GENERATED ALWAYS AS (upper(name)) on label");
      await history.cli("upgrade");
      expect(rows("SELECT * FROM users")).toEqual([{ id: 1, name: "ana", label: "ANA" }]);
    });
  });

  it("keeps the rowid a full text index points at", async () => {
    const docs = (title: () => ReturnType<typeof column.text>): ModelClass =>
      table("docs", () => ({ id: column.uuid().primaryKey(), title: title() }));
    await history.add([docs(() => column.text())]);
    await history.cli("upgrade");
    run(
      "CREATE VIRTUAL TABLE docs_fts USING fts5(title, content='docs', content_rowid='rowid')",
      "CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO docs_fts(rowid, title) VALUES (new.rowid, new.title); END",
      "CREATE TRIGGER docs_ad AFTER DELETE ON docs BEGIN INSERT INTO docs_fts(docs_fts, rowid, title) VALUES ('delete', old.rowid, old.title); END",
      "INSERT INTO docs VALUES ('u0', 'apple pie'), ('u1', 'banana split'), ('u2', 'cherry cake')",
      "DELETE FROM docs WHERE id = 'u0'",
    );
    await history.add([docs(() => column.text().default(""))]);
    await history.cli("upgrade");
    expect(rows("SELECT rowid, id FROM docs")).toEqual([
      { rowid: 2, id: "u1" },
      { rowid: 3, id: "u2" },
    ]);
    expect(
      rows(
        "SELECT docs.id FROM docs_fts JOIN docs ON docs.rowid = docs_fts.rowid WHERE docs_fts MATCH 'cherry'",
      ),
    ).toEqual([{ id: "u2" }]);
    run("INSERT INTO docs_fts(docs_fts) VALUES ('integrity-check')");
  });

  it("copies the rowid by a name no column has", async () => {
    const model = (extra: () => ReturnType<typeof column.text>): ModelClass =>
      table("jobs", () => ({
        code: column.text().primaryKey(),
        rowid: column.text(),
        note: extra(),
      }));
    await history.add([model(() => column.text())]);
    await history.cli("upgrade");
    run("INSERT INTO jobs (_rowid_, code, rowid) VALUES (7, 'a', 'mine')");
    await history.add([model(() => column.text().default(""))]);
    await history.cli("upgrade");
    expect(rows("SELECT _rowid_ AS at, code, rowid FROM jobs")).toEqual([
      { at: 7, code: "a", rowid: "mine" },
    ]);
  });

  describe("under a trigger", () => {
    class Users extends Model {
      static override tablename = "users";
      id = column.integer().primaryKey();
      email = column.text().unique();
      name = column.text();
    }
    class WithoutEmail extends Model {
      static override tablename = "users";
      id = column.integer().primaryKey();
      name = column.text();
    }

    it.each([
      ["INSERT", "AFTER INSERT ON users BEGIN INSERT INTO log VALUES (new.email); END"],
      [
        "UPDATE",
        "AFTER UPDATE OF name ON users BEGIN DELETE FROM log WHERE t = old.email; END",
      ],
      [
        "DELETE",
        "AFTER DELETE ON users WHEN old.email IS NOT NULL BEGIN DELETE FROM log; END",
      ],
      ["INSERT", "AFTER INSERT ON log BEGIN UPDATE users SET email = new.t; END"],
    ])("refuses to leave the %s of a table broken", async (verb, trigger) => {
      await history.add([Users]);
      await history.cli("upgrade");
      run("CREATE TABLE log (t)", `CREATE TRIGGER tr ${trigger}`);
      await history.add([WithoutEmail]);
      await expect(history.cli("upgrade")).rejects.toThrow(
        new RegExp(`breaks a trigger.*${verb} on (users|log) \\(no such column`),
      );
      expect(rows("SELECT name FROM pragma_table_info('users')")).toHaveLength(3);
    });

    it("ignores one that was broken before", async () => {
      await history.add([Users]);
      await history.cli("upgrade");
      run(
        "CREATE TRIGGER tr AFTER INSERT ON users BEGIN INSERT INTO gone VALUES (1); END",
      );
      await history.add([WithoutEmail]);
      await history.cli("upgrade");
      expect(rows("SELECT name FROM sqlite_master WHERE type = 'trigger'")).toEqual([
        { name: "tr" },
      ]);
    });
  });

  describe("with a copy an interrupted rebuild left", () => {
    const users = (name: () => ReturnType<typeof column.text>): ModelClass =>
      table("users", () => ({ id: column.integer().primaryKey(), name: name() }));

    beforeEach(async () => {
      await history.add([users(() => column.text())]);
      await history.cli("upgrade");
      run(
        `CREATE TABLE "__new_users" ("id" INTEGER NOT NULL, "name" TEXT NOT NULL, PRIMARY KEY ("id"))`,
        `INSERT INTO "__new_users" VALUES (1, 'ana'), (2, 'bia')`,
      );
      await history.add([users(() => column.text().notNull())]);
    });

    it("refuses while it has rows the table does not have", async () => {
      run("INSERT INTO users VALUES (2, 'bia'), (3, 'eva'), (4, 'leo')");
      await expect(history.cli("upgrade")).rejects.toThrow(
        /__new_users was left by a migration that was interrupted, and has 1 row that users does not have/,
      );
      expect(rows(`SELECT count(*) AS n FROM "__new_users"`)).toEqual([{ n: 2 }]);
    });

    it("removes it when the table has them all", async () => {
      run("INSERT INTO users VALUES (1, 'ana'), (2, 'bia')");
      await history.cli("upgrade");
      expect(rows("SELECT name FROM sqlite_master WHERE name LIKE '__new%'")).toEqual([]);
    });
  });
});
