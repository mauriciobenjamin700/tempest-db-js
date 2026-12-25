/**
 * The migration runner against a real PostgreSQL: transactions, locks and the
 * statements that refuse both.
 *
 * Gated on `TEST_DATABASE_URL`, in a database of its own because the version table
 * and `check` belong to the whole schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AsyncDriver, type AsyncEngine, createEngine } from "../src/index.js";
import {
  AsyncMigrationRunner,
  type Migration,
  MigrationFailed,
  type Op,
} from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;
const DATABASE = `tempest_db_js_runner_test_${process.pid}`;
const AT = "2026-01-01T00:00:00.000Z";

/** Point a connection URL at a different database on the same server. */
function withDatabase(base: string, database: string): string {
  const parsed = new URL(base);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** Run one statement on the server's default database, then disconnect. */
async function onAdminConnection(statement: string): Promise<void> {
  const admin = createEngine(url as string);
  try {
    await admin.session().raw(statement).rowsAffected();
  } finally {
    await admin.close();
  }
}

/** The driver behind an engine. */
const driverOf = (engine: AsyncEngine): AsyncDriver =>
  (engine as unknown as { driver: AsyncDriver }).driver;

/** Build a migration that runs SQL. */
function migration(
  revision: string,
  up: string | ((op: Op) => void),
  extra: Partial<Migration> = {},
): Migration {
  return {
    revision,
    downRevision: [],
    up: typeof up === "string" ? (op) => op.execute(up) : up,
    down: () => undefined,
    ...extra,
  };
}

describe.skipIf(!url)("AsyncMigrationRunner — real PostgreSQL", () => {
  let engine: AsyncEngine;
  let other: AsyncEngine;
  let driver: AsyncDriver;
  let runner: AsyncMigrationRunner;

  /** Every value of the first column of a query. */
  const values = async (sql: string): Promise<unknown[]> =>
    (await driver.execute(sql, [])).rows.map((row) => Object.values(row)[0]);

  beforeAll(async () => {
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await onAdminConnection(`CREATE DATABASE ${DATABASE}`);
    engine = createEngine(withDatabase(url as string, DATABASE));
    other = createEngine(withDatabase(url as string, DATABASE));
    driver = driverOf(engine);
    runner = new AsyncMigrationRunner(driver, "postgresql");
  });
  beforeEach(async () => {
    await driver.execute("DROP SCHEMA public CASCADE", []);
    await driver.execute("CREATE SCHEMA public", []);
    await driver.execute("CREATE TABLE counters (n integer)", []);
    await driver.execute("INSERT INTO counters VALUES (0)", []);
  });
  afterEach(async () => {
    expect(
      await values(
        "SELECT count(*)::int FROM pg_locks JOIN pg_database d ON d.oid = database WHERE locktype = 'advisory' AND datname = current_database()",
      ),
    ).toEqual([0]);
  });
  afterAll(async () => {
    await engine.close();
    await other.close();
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  it("rolls back a migration that fails half way", async () => {
    const failing = migration("001", (op) => {
      op.execute("CREATE TABLE half (id integer)");
      op.execute("INSERT INTO missing VALUES (1)");
    });
    const error = await runner.upgrade([failing], AT).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MigrationFailed);
    expect((error as MigrationFailed).state).toBe("rolled back");
    expect(await values("SELECT to_regclass('half') IS NULL")).toEqual([true]);
    expect(await runner.applied()).toEqual(new Set());
  });

  it("runs a migration once when two processes start together", async () => {
    const slow = migration("001", "SELECT pg_sleep(0.4); UPDATE counters SET n = n + 1");
    const next = migration("002", "UPDATE counters SET n = n + 10", {
      downRevision: ["001"],
    });
    const second = new AsyncMigrationRunner(driverOf(other), "postgresql");
    const ran = await Promise.all([
      runner.upgrade([slow, next], AT),
      second.upgrade([slow, next], AT),
    ]);
    expect(ran.flat().sort()).toEqual(["001", "002"]);
    expect(await values("SELECT n FROM counters")).toEqual([11]);
  });

  it("points at the opt-out, and runs CREATE INDEX CONCURRENTLY with it", async () => {
    const concurrent = migration(
      "001",
      "CREATE INDEX CONCURRENTLY by_n ON counters (n); CREATE INDEX CONCURRENTLY by_n2 ON counters (n)",
    );
    await expect(runner.upgrade([concurrent], AT)).rejects.toThrow(
      /cannot run inside a transaction block[\s\S]*add `transaction: false`/,
    );
    expect(await runner.applied()).toEqual(new Set());
    const outside: Migration = { ...concurrent, transaction: false };
    const second = new AsyncMigrationRunner(driverOf(other), "postgresql");
    const ran = await Promise.all([
      runner.upgrade([outside], AT),
      second.upgrade([outside], AT),
    ]);
    expect(ran.flat()).toEqual(["001"]);
    expect(await values("SELECT to_regclass('by_n2') IS NOT NULL")).toEqual([true]);
  });

  it("keeps semicolons inside function bodies, and refuses a COMMIT of its own", async () => {
    const body = migration(
      "001",
      "CREATE FUNCTION bump() RETURNS void LANGUAGE plpgsql AS $$ BEGIN UPDATE counters SET n = 7; END; $$; SELECT bump();",
    );
    await runner.upgrade([body], AT);
    expect(await values("SELECT n FROM counters")).toEqual([7]);
    const own = migration("002", "BEGIN; UPDATE counters SET n = 1; COMMIT;", {
      downRevision: ["001"],
    });
    await expect(runner.upgrade([body, own], AT)).rejects.toThrow(
      /Remove the BEGIN\/COMMIT/,
    );
    expect(await values("SELECT n FROM counters")).toEqual([7]);
    await runner.upgrade([body, { ...own, transaction: false }], AT);
    expect(await values("SELECT n FROM counters")).toEqual([1]);
  });

  it("releases its lock when a migration without a transaction fails", async () => {
    const failing = migration("001", "CREATE TABLE stays (id integer); SELECT 1/0", {
      transaction: false,
    });
    const error = await runner.upgrade([failing], AT).catch((reason: unknown) => reason);
    expect((error as MigrationFailed).state).toBe("partly applied");
    expect(await values("SELECT to_regclass('stays') IS NOT NULL")).toEqual([true]);
  });

  it("works in a schema other than public", async () => {
    await driver.execute("CREATE SCHEMA tenant", []);
    const inTenant = createEngine(withDatabase(url as string, DATABASE), {
      driverOptions: { connection: { search_path: "tenant" } },
    });
    try {
      const tenant = new AsyncMigrationRunner(driverOf(inTenant), "postgresql");
      const create = migration("001", "CREATE TABLE mine (id integer)");
      await tenant.upgrade([create], AT);
      expect(await tenant.applied()).toEqual(new Set(["001"]));
      expect(await runner.applied()).toEqual(new Set());
      expect(await values("SELECT to_regclass('tenant.mine') IS NOT NULL")).toEqual([
        true,
      ]);
    } finally {
      await inTenant.close();
    }
  });
});
