/** A SQLite table keeps its rows when a migration replaces every column it has. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BetterSqliteDriver,
  type ModelClass,
  NodeSqliteDriver,
  column,
} from "../src/index.js";
import type { Migration } from "../src/migrations/index.js";
import { type Columns, History, table } from "./support/migration-history.js";

const items = (columns: () => Columns): ModelClass => table("items", columns);
const numbered = items(() => ({ id: column.integer().primaryKey() }));
const text = items(() => ({ a: column.text() }));

describe.each([
  ["node:sqlite", NodeSqliteDriver],
  ["better-sqlite3", BetterSqliteDriver],
] as const)("replacing every column on %s", (_name, Driver) => {
  let driver: NodeSqliteDriver | BetterSqliteDriver;
  let history: History;

  beforeEach(() => {
    driver = Driver.open(":memory:");
    history = new History(driver, "sqlite");
  });
  afterEach(() => driver.close());

  const rows = (): Record<string, unknown>[] =>
    driver
      .execute("SELECT * FROM items ORDER BY 1", [])
      .rows.map((row) => ({ ...(row as object) }));

  /** Create the table with some rows, then generate and apply the change. */
  const change = async (from: ModelClass, to: ModelClass, seed: string) => {
    await history.add([from]);
    await history.cli("upgrade");
    if (seed) driver.execute(`INSERT INTO items ${seed}`, []);
    await history.add([to]);
    await history.cli("upgrade");
  };

  it("gives a new integer key the numbers of the old one", async () => {
    const renamed = items(() => ({ key: column.integer().primaryKey() }));
    await change(numbered, renamed, "(id) VALUES (3), (8)");
    expect(rows()).toEqual([{ key: 3 }, { key: 8 }]);
  });

  it("does the same when other columns stay", async () => {
    const before = items(() => ({ id: column.integer().primaryKey(), a: column.text() }));
    const after = items(() => ({ key: column.integer().primaryKey(), a: column.text() }));
    await change(before, after, "(id, a) VALUES (3, 'x'), (8, 'y')");
    expect(rows()).toEqual([
      { key: 3, a: "x" },
      { key: 8, a: "y" },
    ]);
  });

  it("fills the other columns with their default", async () => {
    const other = items(() => ({
      key: column.integer().primaryKey(),
      state: column.text().notNull().default("new"),
    }));
    await change(numbered, other, "(id) VALUES (3), (8)");
    expect(rows()).toEqual([
      { key: 3, state: "new" },
      { key: 8, state: "new" },
    ]);
  });

  it("keeps the rows when the table is rebuilt for a constraint", async () => {
    const unique = items(() => ({ c: column.text().unique() }));
    await change(text, unique, "(a) VALUES ('x'), ('y')");
    expect(rows()).toEqual([{ c: null }, { c: null }]);
  });

  it("replaces the only column without a rebuild", async () => {
    await change(
      text,
      items(() => ({ b: column.text() })),
      "(a) VALUES ('x'), ('y')",
    );
    expect(rows()).toEqual([{ b: null }, { b: null }]);
    await history.cli("downgrade");
    expect(rows()).toEqual([{ a: null }, { a: null }]);
  });

  it("refuses when a row has no value for a required column, and keeps the table", async () => {
    const uuid = items(() => ({ uid: column.text().primaryKey() }));
    await expect(change(numbered, uuid, "(id) VALUES (3), (8)")).rejects.toThrow(
      /items has rows with no value for uid.*--rename-column/s,
    );
    expect(rows()).toEqual([{ id: 3 }, { id: 8 }]);
  });

  it("goes on when the table is empty, or the migration empties it", async () => {
    const uuid = items(() => ({ uid: column.text().primaryKey() }));
    await change(numbered, uuid, "");
    expect(rows()).toEqual([]);
    driver.execute("INSERT INTO items (uid) VALUES ('x')", []);
    await history.add([items(() => ({ code: column.text().primaryKey() }))]);
    const last = history.migrations.pop() as Migration;
    history.migrations.push({
      ...last,
      up: (op) => {
        op.execute("DELETE FROM items");
        last.up(op);
      },
    });
    await history.cli("upgrade");
    expect(rows()).toEqual([]);
  });

  it("keeps the rows of a table without a rowid", async () => {
    await history.add([items(() => ({ code: column.text().primaryKey() }))]);
    const [first] = history.migrations as [Migration];
    history.migrations[0] = {
      ...first,
      up: (op) =>
        op.execute(
          "CREATE TABLE items (code TEXT NOT NULL PRIMARY KEY) WITHOUT ROWID; INSERT INTO items VALUES ('x'), ('y')",
        ),
    };
    await history.cli("upgrade");
    history.migrations[0] = first;
    await history.add([items(() => ({ c: column.text().unique() }))]);
    const last = history.migrations.pop() as Migration;
    history.migrations.push({ ...last, mayLose: { items: ["WITHOUT ROWID"] } });
    await history.cli("upgrade");
    expect(rows()).toEqual([{ c: null }, { c: null }]);
  });
});
