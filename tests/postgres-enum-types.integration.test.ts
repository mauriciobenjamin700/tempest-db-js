/**
 * The type behind an enum column, against a real PostgreSQL: whose it is, what it is
 * called, and what happens when that is not what the migrations would call it.
 *
 * Gated on `TEST_DATABASE_URL`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AsyncDriver, check, col, column, index } from "../src/index.js";
import {
  type Columns,
  History,
  loadMigration,
  table,
} from "./support/migration-history.js";
import { PostgresDatabase, firstColumn } from "./support/postgres-database.js";

const url = process.env.TEST_DATABASE_URL;
const id = (): Columns => ({ id: column.integer().primaryKey() });
const withRole = (name: string, ...roles: [string, ...string[]]) =>
  table(name, () => ({ ...id(), role: column.enum(...roles).notNull() }));

describe.skipIf(!url)("PostgreSQL enum types", () => {
  let database: PostgresDatabase;
  let driver: AsyncDriver;
  let history: History;

  const run = async (...statements: string[]): Promise<void> => {
    for (const statement of statements) await driver.execute(statement, []);
  };
  /** Every enum type with its values. */
  const types = (): Promise<unknown[]> =>
    firstColumn(
      driver,
      "SELECT n.nspname || '.' || t.typname || ' (' || (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) || ')' FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' ORDER BY 1",
    );
  const migrateTo = async (...models: Parameters<History["add"]>[0]): Promise<void> => {
    await history.add(models);
    await history.cli("upgrade");
    expect((await history.cli("check")).lines).toEqual([
      "no drift; models match migrations",
    ]);
  };

  beforeAll(async () => {
    database = await PostgresDatabase.create(
      url as string,
      `tempest_db_js_enum_types_test_${process.pid}`,
    );
    driver = database.connect();
  });
  beforeEach(async () => {
    await run("DROP SCHEMA IF EXISTS tenant CASCADE", "DROP SCHEMA public CASCADE");
    await run("CREATE SCHEMA public", "CREATE SCHEMA tenant");
    history = new History(driver, "postgresql");
  });
  afterAll(() => database?.drop());

  it("leaves the types of another schema alone", async () => {
    await run("CREATE TYPE public.users_role AS ENUM ('hand', 'made')");
    const here = new History(database.connect("tenant, public"), "postgresql");
    await here.add([withRole("users", "x", "y")]);
    await here.cli("upgrade");
    expect(await types()).toEqual([
      "public.users_role (hand,made)",
      "tenant.users_role (x,y)",
    ]);
    await here.add([withRole("users", "y", "x")]);
    await here.add([withRole("people", "y", "x", "z")], "--rename-table", "users:people");
    await here.cli("upgrade");
    expect(await types()).toEqual([
      "public.users_role (hand,made)",
      "tenant.people_role (y,x,z)",
    ]);
    expect((await here.cli("check")).code).toBe(0);
    await here.cli("downgrade", "3");
    expect(await types()).toEqual(["public.users_role (hand,made)"]);
  });

  it("replaces a type an earlier version left behind, but not one in use", async () => {
    await run("CREATE TYPE users_role AS ENUM ('old')");
    await migrateTo(withRole("users", "a"));
    await run(
      "CREATE TYPE teams_role AS ENUM ('old')",
      "CREATE TABLE other (r teams_role)",
    );
    await history.add([withRole("users", "a"), withRole("teams", "a")]);
    await expect(history.cli("upgrade")).rejects.toThrow(
      /cannot drop type teams_role because other objects depend on it/,
    );
  });

  describe("with the name an earlier version left it", () => {
    beforeEach(async () => {
      await migrateTo(withRole("users", "a", "b"));
      await run("ALTER TYPE users_role RENAME TO accounts_role");
      await run("INSERT INTO users (role) VALUES ('b')");
    });

    it("is reported by check and renamed by --repair", async () => {
      const { code, lines, warnings } = await history.cli("check");
      expect(code).toBe(1);
      expect(lines).toEqual([
        'drift: column "users.role" uses the enum type "accounts_role", which should be called "users_role"',
      ]);
      expect(warnings?.join()).toContain("--repair");
      const repaired = await history.cli("revision", "-m", "names", "--repair");
      expect(repaired.lines.join("\n")).toContain('"kind":"repair"');
      history.migrations.push(await loadMigration(repaired.lines.join("\n")));
      await history.cli("upgrade");
      expect(await types()).toEqual(["public.users_role (a,b)"]);
      expect((await history.cli("check")).code).toBe(0);
    });

    it("gains a value", async () => {
      await history.add([withRole("users", "a", "b", "c")]);
      await history.cli("upgrade");
      await run("INSERT INTO users (role) VALUES ('c')");
      expect(await types()).toEqual(["public.accounts_role (a,b,c)"]);
    });

    it("is replaced when a value goes, and follows a rename", async () => {
      await history.add([withRole("users", "b", "a")]);
      await history.cli("upgrade");
      expect(await types()).toEqual(["public.users_role (b,a)"]);
      await run("ALTER TYPE users_role RENAME TO accounts_role");
      await history.add([withRole("people", "b", "a")], "--autorename");
      await history.cli("upgrade");
      expect(await types()).toEqual(["public.people_role (b,a)"]);
    });

    it("goes with its table, its column, or the enum", async () => {
      await history.add([
        table("users", () => ({ ...id(), role: column.text().notNull() })),
      ]);
      await history.cli("upgrade");
      expect(await types()).toEqual([]);
      await history.cli("downgrade");
      expect(await types()).toEqual(["public.users_role (a,b)"]);
      await run("ALTER TYPE users_role RENAME TO accounts_role");
      await history.cli("downgrade");
      expect(await types()).toEqual([]);
    });

    it("stays when another table uses it", async () => {
      await run("CREATE TABLE audit (role accounts_role)");
      await history.add([table("users", id)]);
      await history.cli("upgrade");
      expect(await types()).toEqual(["public.accounts_role (a,b)"]);
    });
  });

  describe("names PostgreSQL has no room for", () => {
    const LONG = "integration_webhook_delivery_attempt_configurations";
    const model = (first: [string, ...string[]], second: [string, ...string[]]) =>
      table(
        LONG,
        () => ({
          ...id(),
          retry_strategy_on_timeout: column.enum(...first).notNull(),
          retry_strategy_on_failure: column.enum(...second).notNull(),
        }),
        () => [
          index(["retry_strategy_on_timeout"]),
          index(["retry_strategy_on_failure"]),
          check(col("retry_strategy_on_timeout").ne("x")),
          check(col("retry_strategy_on_failure").ne("x")),
        ],
      );
    const bare = table(LONG, () => ({
      ...id(),
      retry_strategy_on_timeout: column.enum("fixed", "x").notNull(),
      retry_strategy_on_failure: column.enum("drop", "x").notNull(),
    }));

    it("keep the columns, indexes and checks of one table apart", async () => {
      await migrateTo(model(["fixed", "x"], ["drop", "x"]));
      expect(
        (await types()).map((line) => String(line).replace(/^.* /, "")).sort(),
      ).toEqual(["(drop,x)", "(fixed,x)"]);
      await migrateTo(bare);
      await migrateTo(model(["fixed", "x", "more"], ["drop", "x"]));
      expect((await history.cli("downgrade", "3")).code).toBe(0);
      expect(await types()).toEqual([]);
    });

    it("may be the ones an earlier version had cut", async () => {
      const one = table(
        LONG,
        () => ({ ...id(), retry_strategy_on_timeout: column.enum("a", "x").notNull() }),
        () => [
          index(["retry_strategy_on_timeout"]),
          check(col("retry_strategy_on_timeout").ne("x")),
        ],
      );
      const cut = (name: string): string => name.slice(0, 63);
      await migrateTo(one);
      for (const [query, prefix, rename] of [
        [
          "SELECT typname::text FROM pg_type WHERE typtype = 'e'",
          "",
          "ALTER TYPE %n RENAME TO %c",
        ],
        [
          "SELECT conname::text FROM pg_constraint WHERE contype = 'c' AND conrelid <> 0",
          "ck_",
          `ALTER TABLE ${LONG} RENAME CONSTRAINT %n TO %c`,
        ],
        [
          "SELECT relname::text FROM pg_class WHERE relname LIKE 'ix%'",
          "ix_",
          "ALTER INDEX %n RENAME TO %c",
        ],
      ] as const) {
        const [name] = await firstColumn(driver, query);
        const before = cut(`${prefix}${LONG}_retry_strategy_on_timeout`);
        expect(name).not.toBe(before);
        await run(rename.replace("%n", `"${name}"`).replace("%c", `"${before}"`));
      }
      expect((await history.cli("check")).lines).toEqual([
        "no drift; models match migrations",
      ]);
      await migrateTo(
        table(LONG, () => ({
          ...id(),
          retry_strategy_on_timeout: column.enum("a", "x", "y").notNull(),
        })),
      );
      expect(await types()).toEqual([
        `public.${cut(`${LONG}_retry_strategy_on_timeout`)} (a,x,y)`,
      ]);
    });
  });

  it("works for names that look like the quotes of a block", async () => {
    const odd = (...values: [string, ...string[]]) => named("t$tempest$x", ...values);
    const named = (name: string, ...values: [string, ...string[]]) =>
      table(name, () => ({ ...id(), c$tempest$y: column.enum(...values) }));
    await migrateTo(odd("$tempest$"));
    await migrateTo(odd("$tempest$", "$tempest_$"));
    await migrateTo(odd("$tempest_$"));
    await history.add([named("z$tempest$x", "$tempest_$")], "--autorename");
    await history.cli("upgrade");
    await migrateTo();
    expect(await types()).toEqual([]);
  });
});
