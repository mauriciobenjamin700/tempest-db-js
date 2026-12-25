/** Prepared statements hold native memory, some 60 bytes for each character of SQL. */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { BetterSqliteDriver, NodeSqliteDriver, type SyncDriver } from "../src/index.js";
import { collectGarbage } from "./support/garbage.js";

type Handle = { prepare(sql: string): object };

const nodeRequire = createRequire(import.meta.url);

/** Open a database that remembers, weakly, every statement it prepared. */
function open(name: string): { driver: SyncDriver; prepared: WeakRef<object>[] } {
  const prepared: WeakRef<object>[] = [];
  const watch = <T extends Handle>(database: T): T => {
    const prepare = database.prepare.bind(database);
    database.prepare = (sql: string) => {
      const statement = prepare(sql);
      prepared.push(new WeakRef(statement));
      return statement;
    };
    return database;
  };
  if (name === "better-sqlite3") {
    const Database = nodeRequire("better-sqlite3") as new (path: string) => Handle;
    return {
      driver: new BetterSqliteDriver(watch(new Database(":memory:"))),
      prepared,
    };
  }
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (path: string) => Handle;
  };
  return { driver: new NodeSqliteDriver(watch(new DatabaseSync(":memory:"))), prepared };
}

/** A query with its own text and as many parameters as asked for. */
function inList(length: number): [sql: string, params: number[]] {
  const params = Array.from({ length }, (_, index) => index);
  return [
    `SELECT id FROM marks WHERE id IN (${params.map(() => "?").join(", ")})`,
    params,
  ];
}

describe.each(["node:sqlite", "better-sqlite3"])("prepared statements (%s)", (name) => {
  it("are kept from the second use on, and forgotten when there are too many", async () => {
    const { driver, prepared } = open(name);
    driver.execute("CREATE TABLE marks (id INTEGER PRIMARY KEY)", []);
    driver.execute("INSERT INTO marks (id) VALUES (1), (2), (3)", []);
    const before = prepared.length;
    for (let round = 0; round < 5; round += 1) driver.execute(...inList(10));
    expect(prepared.length - before).toBe(2);

    const reading = driver.iterate?.("SELECT id FROM marks ORDER BY id", []);
    expect(reading?.next().value).toEqual({ id: 1 });
    for (let length = 1; length <= 1_000; length += 1) {
      driver.execute(...inList(length));
      driver.execute(...inList(length));
    }
    const alive = (): number =>
      prepared.filter((statement) => statement.deref() !== undefined).length;
    await collectGarbage(() => alive() < 500);
    expect(alive()).toBeLessThan(500);
    expect(reading?.next().value).toEqual({ id: 2 });
    expect(reading?.next().value).toEqual({ id: 3 });
    expect(driver.execute(...inList(3)).rows).toHaveLength(2);
    driver.close();
  });
});
