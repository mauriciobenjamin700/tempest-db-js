/**
 * The script of `upgrade --sql` on a real PostgreSQL, run by clients that stop at the
 * first error and by clients that do not.
 *
 * Gated on `TEST_DATABASE_URL`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AsyncDriver, column } from "../src/index.js";
import type { Migration, Op } from "../src/migrations/index.js";
import { History, table } from "./support/migration-history.js";
import { PostgresDatabase, firstColumn } from "./support/postgres-database.js";
import {
  type Send,
  runBlindly,
  runStrictly,
  statementsOf,
} from "./support/script-client.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("the script of upgrade --sql on PostgreSQL", () => {
  let database: PostgresDatabase;
  let driver: AsyncDriver;
  let send: Send;
  let history: History;

  beforeAll(async () => {
    database = await PostgresDatabase.create(
      url as string,
      `tempest_db_js_script_test_${process.pid}`,
    );
    driver = database.connect("tenant, public");
    send = database.session();
  });
  afterAll(() => database.drop());

  beforeEach(async () => {
    await send("DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS tenant CASCADE");
    await send("CREATE SCHEMA public; CREATE SCHEMA tenant");
    history = new History(driver, "postgresql");
  });

  /** Add a migration written by hand. */
  const write = (up: (op: Op) => void, extra: Partial<Migration> = {}): void => {
    const last = history.migrations.at(-1);
    history.migrations.push({
      revision: `m${history.migrations.length + 1}`,
      downRevision: last ? [last.revision] : [],
      up,
      down: () => undefined,
      ...extra,
    });
  };

  /** The script of what is pending. */
  const script = async (): Promise<string[]> =>
    (await history.cli("upgrade", "--sql")).lines;

  /** The revisions that are recorded. */
  const recorded = (schema = "tenant"): Promise<unknown[]> =>
    firstColumn(
      driver,
      `SELECT revision FROM ${schema}.tempest_db_js_migrations ORDER BY revision`,
    );

  it("tells psql to stop at the first error, and where to create", async () => {
    write((op) => op.execute("SELECT 1"));
    const lines = await script();
    expect(lines.slice(0, 4)).toEqual([
      expect.stringMatching(/^-- Run this file with: psql/),
      expect.stringMatching(/^-- Another client/),
      "\\set ON_ERROR_STOP on",
      "SET search_path TO tenant, public;",
    ]);
    expect(statementsOf(lines).every((line) => line.endsWith(";"))).toBe(true);
  });

  it("does not record what comes after a migration that failed", async () => {
    write((op) => op.execute("CREATE TABLE a (n INTEGER)"));
    write((op) => op.execute("INSERT INTO a VALUES (1); INSERT INTO nowhere VALUES (1)"));
    write((op) => op.execute("CREATE TABLE c (n INTEGER)"));
    write((op) => op.execute("CREATE TABLE d (n INTEGER)"), { transaction: false });
    const errors = await runBlindly(await script(), send);
    expect(errors).toContain('relation "nowhere" does not exist');
    expect(errors).toContain("migration m3 comes after m2, and that is not applied");
    expect(errors).toContain("migration m4 comes after m3, and that is not applied");
    expect(await recorded()).toEqual(["m1"]);
    expect(await firstColumn(driver, "SELECT count(*)::int FROM a")).toEqual([0]);
    expect(await firstColumn(driver, "SELECT to_regclass('tenant.c') IS NULL")).toEqual([
      true,
    ]);
  });

  it("refuses to run twice, and then changes nothing", async () => {
    write((op) => op.execute("CREATE TABLE a (n INTEGER); INSERT INTO a VALUES (1)"));
    write((op) => op.execute("INSERT INTO a VALUES (2)"));
    const lines = await script();
    await runStrictly(lines, send);
    const errors = await runBlindly(lines, send);
    expect(errors).toContain("migration m1 is already applied");
    expect(errors).toContain("migration m2 is already applied");
    expect(await firstColumn(driver, "SELECT n FROM a ORDER BY n")).toEqual([1, 2]);
  });

  it("does not run next to an upgrade", async () => {
    write((op) => op.execute("CREATE TABLE a (n INTEGER)"));
    const lines = await script();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    write((op) => op.execute("SELECT pg_sleep(0.6)"));
    const upgrade = history.cli("upgrade").then(release);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(runStrictly(lines, send)).rejects.toThrow(
      /another migration is running on this database/,
    );
    await send("ROLLBACK");
    await Promise.all([held, upgrade]);
    expect(await recorded()).toEqual(["m1", "m2"]);
  });

  it("leaves what the command leaves, in the schema of the connection", async () => {
    const users = (role: () => ReturnType<typeof column.enum>) =>
      table("users", () => ({
        id: column.integer().primaryKey(),
        role: role(),
      }));
    await history.add([users(() => column.enum("a", "b"))]);
    await history.add([users(() => column.enum("a", "b", "c").default("c"))]);
    write((op) => op.execute("CREATE INDEX CONCURRENTLY by_role ON users (role)"), {
      transaction: false,
    });
    await runStrictly(await script(), send);
    expect(await recorded()).toEqual(history.migrations.map((m) => m.revision).sort());
    expect((await history.cli("upgrade")).lines).toEqual(["nothing to upgrade"]);
    expect(
      await firstColumn(
        driver,
        "SELECT schemaname || '.' || indexname FROM pg_indexes WHERE tablename = 'users' ORDER BY 1",
      ),
    ).toEqual(["tenant.by_role", "tenant.users_pkey"]);
    expect(
      await firstColumn(
        driver,
        "SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory'",
      ),
    ).toEqual([0]);
  });
});
