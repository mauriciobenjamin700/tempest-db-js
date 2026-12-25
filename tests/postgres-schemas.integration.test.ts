/**
 * Two schemas of one PostgreSQL database, both in the `search_path`.
 *
 * A name that is looked up through the path finds what belongs to the other schema:
 * its version table answers for a schema that has none, and its types are dropped.
 *
 * Gated on `TEST_DATABASE_URL`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AsyncDriver, column } from "../src/index.js";
import { AsyncMigrationRunner } from "../src/migrations/index.js";
import { History, table } from "./support/migration-history.js";
import { PostgresDatabase, firstColumn } from "./support/postgres-database.js";

const url = process.env.TEST_DATABASE_URL;

const users = table("users", () => ({ id: column.integer().primaryKey() }));
const extra = table("extra", () => ({ id: column.integer().primaryKey() }));

describe.skipIf(!url)("two schemas in the search_path", () => {
  let database: PostgresDatabase;
  let shared: AsyncDriver;
  let tenant: AsyncDriver;

  /** Every table and enum type outside the system schemas, with its schema. */
  const objects = async (): Promise<unknown[]> =>
    firstColumn(
      shared,
      "SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname IN ('public', 'tenant') UNION ALL SELECT n.nspname || '.' || t.typname || ' (' || (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) || ')' FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' ORDER BY 1",
    );

  beforeAll(async () => {
    database = await PostgresDatabase.create(
      url as string,
      `tempest_db_js_schemas_test_${process.pid}`,
    );
    shared = database.connect();
    tenant = database.connect("tenant, public");
  });
  beforeEach(async () => {
    await shared.execute("DROP SCHEMA IF EXISTS tenant CASCADE", []);
    await shared.execute("DROP SCHEMA public CASCADE", []);
    await shared.execute("CREATE SCHEMA public", []);
    await shared.execute("CREATE SCHEMA tenant", []);
  });
  afterAll(() => database?.drop());

  it("migrates the first one even when the other has every revision", async () => {
    const history = new History(shared, "postgresql");
    await history.add([users]);
    await history.add([users, extra]);
    await history.cli("upgrade");
    const revisions = history.migrations.map((m) => m.revision);

    const here = history.on(tenant);
    expect((await here.cli("current")).lines).toEqual(["(no migrations applied)"]);
    expect((await here.cli("upgrade")).lines).toEqual(
      revisions.map((id) => `applied ${id}`),
    );
    expect(await objects()).toEqual(
      ["public", "tenant"].flatMap((schema) => [
        `${schema}.extra`,
        `${schema}.tempest_db_js_migrations`,
        `${schema}.users`,
      ]),
    );
    expect((await here.cli("check")).code).toBe(0);
    await here.cli("downgrade", "2");
    expect((await history.cli("current")).lines).toEqual([...revisions].sort());
    expect(await objects()).toEqual([
      "public.extra",
      "public.tempest_db_js_migrations",
      "public.users",
      "tenant.tempest_db_js_migrations",
    ]);
  });

  it("records a revision where it started, whatever the migration does to the path", async () => {
    const runner = new AsyncMigrationRunner(tenant, "postgresql");
    const dump = {
      revision: "001",
      downRevision: [],
      up: (op: { execute(sql: string): void }) =>
        op.execute(
          "CREATE TABLE kept (id integer); SELECT pg_catalog.set_config('search_path', '', true)",
        ),
      down: () => undefined,
    };
    await runner.upgrade([dump], "2026-01-01T00:00:00.000Z");
    expect(await runner.applied()).toEqual(new Set(["001"]));
    expect(await objects()).toEqual(["tenant.kept", "tenant.tempest_db_js_migrations"]);
  });
});
