/**
 * The script of `upgrade --sql` on SQLite: what it leaves is what the command leaves,
 * and a client that goes on after an error loses nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ModelClass, NodeSqliteDriver, column } from "../src/index.js";
import type { Migration, Op } from "../src/migrations/index.js";
import { type Columns, History, table } from "./support/migration-history.js";
import { runBlindly, runStrictly, statementsOf } from "./support/script-client.js";

/** A table `users` with an integer key and these columns. */
const users = (
  columns: () => Columns,
  key: () => Columns = () => ({ id: column.integer().primaryKey() }),
): ModelClass => table("users", () => ({ ...key(), ...columns() }));

const optional = users(() => ({ name: column.text() }));
const required = users(() => ({ name: column.text().notNull() }));
const posts = table("posts", () => ({ id: column.integer().primaryKey() }));

describe("the script of upgrade --sql on SQLite", () => {
  let driver: NodeSqliteDriver;
  let history: History;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    driver.execute("PRAGMA foreign_keys = ON", []);
    history = new History(driver, "sqlite");
  });
  afterEach(() => driver.close());

  /** Send one statement. */
  const send = (sql: string): unknown => driver.execute(sql, []);

  /** Run statements one by one. */
  const run = (...statements: string[]): void => statements.forEach(send);

  /** Every row of a query, as plain objects. */
  const rows = (sql: string, from = driver): Record<string, unknown>[] =>
    from.execute(sql, []).rows.map((row) => ({ ...(row as object) }));

  /** The revisions that are recorded, in the order of the files. */
  const recorded = (): number[] => {
    const found = rows("SELECT revision FROM tempest_db_js_migrations").map(
      ({ revision }) => revision,
    );
    return history.migrations.flatMap(({ revision }, at) =>
      found.includes(revision) ? [at] : [],
    );
  };

  /** The script of what is pending. */
  const script = async (): Promise<string[]> => {
    const before = rows("SELECT * FROM sqlite_master");
    const { lines } = await history.cli("upgrade", "--sql");
    expect(rows("SELECT * FROM sqlite_master")).toEqual(before);
    return lines;
  };

  /** Add a migration written by hand. */
  const write = (up: (op: Op) => void, extra: Partial<Migration> = {}): void => {
    const last = history.migrations.at(-1);
    history.migrations.push({
      revision: `hand-${history.migrations.length}`,
      downRevision: last ? [last.revision] : [],
      up,
      down: () => undefined,
      ...extra,
    });
  };

  it("keeps the rows of a table that has no column left", async () => {
    await history.add([table("users", () => ({ id: column.integer().primaryKey() }))]);
    await history.cli("upgrade");
    run("INSERT INTO users (id) VALUES (3), (8)");
    await history.add([table("users", () => ({ key: column.integer().primaryKey() }))]);
    await runStrictly(await script(), send);
    expect(rows("SELECT * FROM users")).toEqual([{ key: 3 }, { key: 8 }]);
    expect(recorded()).toEqual([0, 1]);
  });

  it("does not lose the rows a new required column has no value for", async () => {
    await history.add([table("users", () => ({ id: column.integer().primaryKey() }))]);
    await history.cli("upgrade");
    run("INSERT INTO users (id) VALUES (3), (8)");
    await history.add([table("users", () => ({ uid: column.text().primaryKey() }))]);
    const errors = await runBlindly(await script(), send);
    expect(errors[0]).toMatch(/NOT NULL constraint failed: __new_users.uid/);
    expect(rows("SELECT * FROM users")).toEqual([{ id: 3 }, { id: 8 }]);
    expect(recorded()).toEqual([0]);
  });

  it("tells the shell to stop at the first error", async () => {
    await history.add([optional]);
    const lines = await script();
    const [first] = statementsOf(lines);
    expect(lines.slice(0, lines.indexOf(first as string))).toEqual([
      expect.stringMatching(/^-- Run this file with: sqlite3/),
      expect.stringMatching(/^-- Another client/),
      ".bail on",
      ".timeout 10000",
    ]);
  });

  it("loses no row and records nothing when a copy fails and nobody stops", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    run("INSERT INTO users VALUES (1, 'ana'), (2, NULL), (3, 'bia')");
    await history.add([required]);
    await history.add([required, posts]);
    const errors = await runBlindly(await script(), send);
    expect(errors[0]).toMatch(/NOT NULL constraint failed: __new_users.name/);
    expect(errors[1]).toMatch(/tempest_db_js_checks.every_row_was_copied/);
    expect(errors.join("\n")).toMatch(
      /tempest_db_js_checks.the_migration_before_it_is_applied/,
    );
    expect(rows("SELECT * FROM users")).toHaveLength(3);
    expect(rows("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([
      { name: "tempest_db_js_migrations" },
      { name: "users" },
    ]);
    expect(recorded()).toEqual([0]);
  });

  it("loses no row when the error of a copy ends the transaction as well", async () => {
    for (const extra of [{}, { transaction: false }]) {
      history = new History(driver, "sqlite");
      run("DROP TABLE IF EXISTS users", "DROP TABLE IF EXISTS tempest_db_js_migrations");
      await history.add([optional]);
      await history.cli("upgrade");
      run("INSERT INTO users VALUES (1, 'ana'), (2, 'bia')");
      await history.add([required]);
      const last = history.migrations.pop() as Migration;
      history.migrations.push({ ...last, ...extra });
      const errors = await runBlindly(await script(), (sql) => {
        if (!sql.startsWith(`INSERT INTO "__new_users"`)) return send(sql);
        send("ROLLBACK");
        throw new Error("database or disk is full");
      });
      expect(errors[0]).toBe("database or disk is full");
      expect(rows("SELECT * FROM users")).toHaveLength(2);
      expect(recorded()).toEqual([0]);
    }
  });

  it("records nothing when a change of the schema fails and nobody stops", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    run("CREATE TABLE posts (other INTEGER)");
    await history.add([optional, posts]);
    const errors = await runBlindly(await script(), send);
    expect(errors.join("\n")).toMatch(/tempest_db_js_checks.the_tables_are_as_described/);
    expect(recorded()).toEqual([0]);
  });

  it("refuses to run twice, and then changes nothing", async () => {
    write((op) => op.execute("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1)"));
    write((op) => op.execute("INSERT INTO t VALUES (2)"));
    const lines = await script();
    await runStrictly(lines, send);
    const errors = await runBlindly(lines, send);
    expect(errors.join("\n")).toMatch(/tempest_db_js_checks.it_was_not_applied_before/);
    expect(rows("SELECT n FROM t")).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("does not leave a row without its parent", async () => {
    const children = table("children", () => ({
      id: column.integer().primaryKey(),
      user: column.integer().references("users.id"),
    }));
    await history.add([optional, children]);
    await history.cli("upgrade");
    run("INSERT INTO users VALUES (1, 'ana')", "INSERT INTO children VALUES (1, 1)");
    await history.add([required, children]);
    const last = history.migrations.pop() as Migration;
    history.migrations.push({
      ...last,
      up: (op) => {
        op.execute("DELETE FROM users");
        last.up(op);
      },
    });
    const errors = await runBlindly(await script(), send);
    expect(errors[0]).toMatch(/tempest_db_js_checks.no_row_lost_its_parent/);
    expect(rows("SELECT id FROM users")).toEqual([{ id: 1 }]);
    expect(recorded()).toEqual([0]);
  });

  it("leaves what the command leaves", async () => {
    const codes = (columns: () => Columns): ModelClass =>
      users(columns, () => ({ code: column.text().primaryKey() }));
    const twin = new History(NodeSqliteDriver.open(":memory:"), "sqlite");
    await history.add([codes(() => ({ name: column.text() })), posts]);
    twin.migrations.push(...history.migrations);
    for (const each of [history, twin]) {
      await each.cli("upgrade");
      for (const sql of [
        "INSERT INTO users (rowid, code, name) VALUES (4, 'a', 'ana'), (9, 'b', 'bia')",
        "CREATE TABLE log (t)",
        "CREATE TRIGGER of_users AFTER INSERT ON users BEGIN INSERT INTO log VALUES (new.name); END",
        "CREATE INDEX by_hand ON users (lower(name))",
        "CREATE VIEW names AS SELECT name FROM users",
        "CREATE VIEW broken AS SELECT x FROM missing",
        "CREATE TRIGGER fails AFTER INSERT ON posts BEGIN INSERT INTO missing VALUES (1); END",
      ]) {
        await each.driver.execute(sql, []);
      }
    }
    const size = (value: number) => (): Columns => ({
      name: column.text().notNull(),
      size: column.integer().default(value),
    });
    await history.add([codes(size(3)), posts]);
    write((op) =>
      op.execute(
        "CREATE TRIGGER late AFTER DELETE ON users BEGIN DELETE FROM log; END; DROP INDEX by_hand; CREATE INDEX by_size ON users (size)",
      ),
    );
    await history.add([codes(size(4)), posts]);
    twin.migrations.push(...history.migrations.slice(1));

    await runStrictly(await script(), send);
    await twin.cli("upgrade");
    const contents = (from: NodeSqliteDriver): unknown[] => [
      ...rows("SELECT type, name, sql FROM sqlite_master ORDER BY name", from),
      ...rows("SELECT rowid, * FROM users", from),
      ...rows("SELECT revision, down_revision FROM tempest_db_js_migrations", from),
    ];
    const left = contents(driver);
    expect(left).toEqual(contents(twin.driver as NodeSqliteDriver));
    expect(left).toContainEqual({ rowid: 9, code: "b", name: "bia", size: 3 });
    expect((await history.cli("upgrade")).lines).toEqual(["nothing to upgrade"]);
    (twin.driver as NodeSqliteDriver).close();
  });

  it("refuses what the command would refuse", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    await history.add([required], "--autorename");
    run("ALTER TABLE users ADD COLUMN phone TEXT");
    await expect(script()).rejects.toThrow(
      /columns the migrations do not know \(phone\)/,
    );
    run(
      "DROP TABLE users",
      "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT COLLATE NOCASE)",
    );
    await expect(script()).rejects.toThrow(
      'mayLose: { "users": ["AUTOINCREMENT","COLLATE NOCASE on name"] }',
    );
    run(
      "DROP TABLE users",
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)",
      `CREATE TABLE "__new_users" (id INTEGER PRIMARY KEY, name TEXT)`,
      `INSERT INTO "__new_users" VALUES (1, 'ana')`,
    );
    await expect(script()).rejects.toThrow(/has 1 row that users does not have/);
    run("INSERT INTO users VALUES (1, 'ana')");
    await runStrictly(await script(), send);
    expect(rows("SELECT name FROM sqlite_master WHERE name LIKE '__new%'")).toEqual([]);
    expect(recorded()).toEqual([0, 1]);
  });

  it("follows a table through the renames that come first", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    run("INSERT INTO users VALUES (1, 'ana')");
    const people = (columns: () => Columns): ModelClass =>
      table("people", () => ({ id: column.integer().primaryKey(), ...columns() }));
    await history.add(
      [people(() => ({ label: column.text() }))],
      "--rename-table",
      "users:people",
      "--rename-column",
      "people.name:label",
    );
    await history.add([people(() => ({ label: column.text().notNull() }))]);
    run("ALTER TABLE users ADD COLUMN phone TEXT");
    await expect(script()).rejects.toThrow(
      /columns the migrations do not know \(phone\)/,
    );
    run("ALTER TABLE users DROP COLUMN phone");
    run("CREATE TRIGGER t AFTER INSERT ON users BEGIN SELECT 1; END");
    await expect(script()).rejects.toThrow(/the trigger t is about/);
    run("DROP TRIGGER t");
    await runStrictly(await script(), send);
    expect(rows("SELECT * FROM people")).toEqual([{ id: 1, label: "ana" }]);
    expect((await history.cli("check")).code).toBe(0);
  });

  it("stops when a rebuild breaks a view or a trigger", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    await history.add([users(() => ({ size: column.integer() }))]);
    run("CREATE VIEW names AS SELECT name FROM users");
    await expect(script().then((lines) => runStrictly(lines, send))).rejects.toThrow(
      /no such column: name/,
    );
    run("ROLLBACK", "DROP VIEW names", "CREATE TABLE log (t)");
    run(
      "CREATE TRIGGER t AFTER INSERT ON users BEGIN INSERT INTO log VALUES (new.name); END",
    );
    await expect(script().then((lines) => runStrictly(lines, send))).rejects.toThrow(
      /no such column: new.name/,
    );
  });

  it("gives a rebuild outside a transaction one of its own", async () => {
    await history.add([optional]);
    await history.cli("upgrade");
    run("INSERT INTO users VALUES (1, 'ana'), (2, NULL)");
    await history.add([required]);
    const last = history.migrations.pop() as Migration;
    history.migrations.push({ ...last, transaction: false });
    const errors = await runBlindly(await script(), send);
    expect(errors.join("\n")).toMatch(/tempest_db_js_migrations.applied_at/);
    expect(rows("SELECT * FROM users")).toHaveLength(2);
    expect(recorded()).toEqual([0]);

    run("UPDATE users SET name = 'bia' WHERE id = 2");
    await runStrictly(await script(), send);
    expect(recorded()).toEqual([0, 1]);
    expect(rows("SELECT name FROM sqlite_temp_master")).toEqual([]);
    expect(rows("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
  });

  it("can be run on a database whose foreign keys cannot be checked", async () => {
    run(
      "CREATE TABLE parents (a INTEGER)",
      "CREATE TABLE odd (a INTEGER REFERENCES parents (a))",
    );
    await history.add([optional]);
    await history.cli("upgrade");
    await history.add([required]);
    run("PRAGMA foreign_keys = OFF", "INSERT INTO odd VALUES (1)");
    await runStrictly(await script(), send);
    expect(recorded()).toEqual([0, 1]);
  });
});
