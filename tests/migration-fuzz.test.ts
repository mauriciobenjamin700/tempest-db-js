/**
 * Random migrations on SQLite: `migrated(A → B)` is `created(B)`.
 *
 * `MIGRATION_FUZZ_SEED` and `MIGRATION_FUZZ_RUNS` start it elsewhere and make it
 * longer; every failure names the seed that brings it back.
 */
import { afterAll, describe, expect, it } from "vitest";
import { NodeSqliteDriver, type SyncDriver } from "../src/index.js";
import { type Playground, series } from "./support/migration-round-trip.js";

const FIRST = Number(process.env.MIGRATION_FUZZ_SEED ?? 1);
const RUNS = Number(process.env.MIGRATION_FUZZ_RUNS ?? 150);

let driver: SyncDriver = NodeSqliteDriver.open(":memory:");

/** Run a query. */
const rowsOf = (sql: string): Record<string, unknown>[] =>
  driver.execute(sql, []).rows as Record<string, unknown>[];

/**
 * Split what is between the parentheses of a `CREATE TABLE`, and sort it.
 *
 * The order of the columns is the one thing that may differ: `ALTER TABLE` can only
 * add one at the end.
 */
function definitions(sql: string): string[] {
  const body: string = sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")"));
  const parts: string[] = [""];
  let depth = 0;
  let quoted = "";
  for (const char of body) {
    if (quoted) quoted = char === quoted ? "" : quoted;
    else if (char === "'" || char === '"') quoted = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (char === "," && depth === 0 && !quoted) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).sort();
}

const playground: Playground = {
  dialect: "sqlite",
  async empty() {
    driver.close();
    driver = NodeSqliteDriver.open(":memory:");
    return driver;
  },
  async load(statements) {
    const [{ foreign_keys: enforced } = { foreign_keys: 1 }] =
      rowsOf("PRAGMA foreign_keys");
    driver.execute("PRAGMA foreign_keys=OFF", []);
    for (const statement of statements) driver.execute(statement, []);
    driver.execute(`PRAGMA foreign_keys=${enforced}`, []);
  },
  send: (sql) => driver.execute(sql, []),
  async catalog() {
    const objects = rowsOf(
      "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '%tempest%'",
    ) as { type: string; name: string; sql: string }[];
    return objects.flatMap(({ type, name, sql }) =>
      type === "table"
        ? definitions(sql).map((line) => `${name}: ${line}`)
        : [sql.replace(/\s+/g, " ")],
    );
  },
};

describe("random migrations on SQLite", () => {
  afterAll(() => driver.close());

  it(
    "leave the database as if it had been created that way, and go back",
    async () => {
      const result = await series(playground, FIRST, RUNS);
      if (RUNS > 150) console.log(RUNS, "pairs", result.withRowsUp, result.withRowsDown);
      expect(result.failures).toEqual([]);
      expect(result.withRowsDown).toBeGreaterThan(RUNS / 5);
    },
    1_000 * Math.max(30, RUNS),
  );
});
