/**
 * What the migration commands do with an argument they do not know: nothing.
 *
 * `downgrade base` used to revert one revision, `downgrade -1` and `downgrade 1.5`
 * reverted the wrong number, and `upgrade head` or a mistyped `--sql` ran the upgrade.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Model, type ModelClass, NodeSqliteDriver, column } from "../src/index.js";
import { UsageError, parseArgs } from "../src/migrations/cli-args.js";
import {
  type CliConfig,
  type CliResult,
  type Migration,
  runMigrationCli,
} from "../src/migrations/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
}

const migrations: Migration[] = ["1", "2", "3"].map((id, at) => ({
  revision: id,
  downRevision: at === 0 ? [] : [String(at)],
  up: (op) => op.execute(`CREATE TABLE t${id} (id INTEGER)`),
  down: (op) => op.execute(`DROP TABLE t${id}`),
}));

let driver: NodeSqliteDriver;
const config = (): CliConfig => ({
  driver,
  dialect: "sqlite",
  migrations,
  models: [User as unknown as ModelClass],
});
const cli = (...argv: string[]): Promise<CliResult> => runMigrationCli(argv, config());

/** The tables there are. */
const tables = (): string[] =>
  driver
    .execute("SELECT name FROM sqlite_master WHERE name LIKE 't_' ORDER BY name", [])
    .rows.map((row) => String((row as { name: unknown }).name));

beforeEach(() => {
  driver = NodeSqliteDriver.open(":memory:");
});
afterEach(() => driver.close());

describe("downgrade", () => {
  it("reverts one revision, or as many as it is told", async () => {
    await cli("upgrade");
    expect(await cli("downgrade")).toEqual({ code: 0, lines: ["reverted 3"] });
    expect(await cli("downgrade", "2")).toEqual({
      code: 0,
      lines: ["reverted 2", "reverted 1"],
    });
    expect(await cli("downgrade")).toEqual({ code: 0, lines: ["nothing to downgrade"] });
  });

  it.each(["base", "2", "-1", "0", "1.5", "1e0", "", "head", "0x1", " 1"])(
    "with %j only runs when it is a whole number from 1 up",
    async (steps) => {
      await cli("upgrade");
      const { code, lines } = await cli("downgrade", steps);
      const valid = steps === "2";
      expect(code).toBe(valid ? 0 : 1);
      expect(tables()).toEqual(valid ? ["t1"] : ["t1", "t2", "t3"]);
      if (!valid) expect(lines[0]).toContain("a whole number from 1 up");
    },
  );
});

describe("the usage", () => {
  it("names every option the documentation does", async () => {
    const usage = (await cli("nothing")).lines[1] ?? "";
    for (const option of [
      "upgrade [--sql]",
      "downgrade [N]",
      "--autogenerate",
      "--autorename",
      "--rename-table",
      "--rename-column",
      "--repair",
    ]) {
      expect(usage).toContain(option);
    }
  });
});

describe("check", () => {
  it("reports the drift also when the models cannot be migrated to", async () => {
    class Nothing extends Model {
      static override tablename = "nothing";
    }
    const { code, lines } = await runMigrationCli(["check"], {
      ...config(),
      models: [User, Nothing] as unknown as ModelClass[],
    });
    expect(code).toBe(1);
    expect(lines).toContain('drift: table "users" is missing from the database');
    expect(lines.join("\n")).toMatch(/uncaptured: .*table "nothing" has no columns/);
  });
});

describe("arguments nobody asked for", () => {
  it.each([
    ["upgrade", "head"],
    ["upgrade", "+1"],
    ["upgrade", "--slq"],
    ["upgrade", "--sql=1"],
    ["downgrade", "1", "2"],
    ["downgrade", "--sql"],
    ["downgrade", "--steps", "1"],
  ])("%s %s is an error and changes nothing", async (...argv) => {
    await cli("upgrade");
    await cli("downgrade");
    const { code, lines } = await cli(...argv);
    expect(code).toBe(1);
    expect(lines[0]).toMatch(new RegExp(`^${argv[0]}: `));
    expect(lines[1]).toContain("commands: ");
    expect(tables()).toEqual(["t1", "t2"]);
  });

  it.each([
    ["current", "all"],
    ["history", "--verbose"],
    ["heads", "x"],
    ["check", "--fix"],
    ["revision", "add users"],
    ["revision", "-m"],
    ["revision", "-m", "--autogenerate"],
    ["revision", "-m", "a", "-m", "b"],
    ["revision", "--autogenrate"],
    ["revision", "--autorename"],
    ["revision", "--rename-table", "a:b"],
    ["revision", "--autogenerate", "--rename-table", "a"],
    ["revision", "--autogenerate", "--rename-table", "a:b:c"],
    ["revision", "--autogenerate", "--rename-column", "a:b"],
    ["revision", "--autogenerate", "--rename-column", "t.a"],
    ["revision", "--repair"],
  ])("%s %s is an error", async (...argv) => {
    const { code, lines } = await cli(...argv);
    expect(code).toBe(1);
    expect(lines[0]).toMatch(new RegExp(`^${argv[0]}: `));
  });

  it("names an unknown command, and says when there is none", async () => {
    expect((await cli("upgarde")).lines[0]).toBe('unknown command "upgarde"');
    expect((await cli()).lines[0]).toBe("no command given");
  });
});

describe("runMigrationCli", () => {
  it("leaves the driver open", async () => {
    await cli("upgrade");
    await cli("downgrade", "base");
    expect(tables()).toEqual(["t1", "t2", "t3"]);
  });

  it("only looks, for every command that only looks", async () => {
    for (const argv of [["current"], ["history"], ["heads"], ["upgrade", "--sql"]]) {
      await cli(...argv);
    }
    const { rows } = driver.execute("SELECT name FROM sqlite_master", []);
    expect(rows).toEqual([]);
  });

  it("records when a revision was applied", async () => {
    const before = Date.now();
    await cli("upgrade");
    const { rows } = driver.execute(
      "SELECT DISTINCT applied_at AS at FROM tempest_db_js_migrations",
      [],
    );
    const at = Date.parse(String((rows[0] as { at: unknown }).at));
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});

describe("parseArgs", () => {
  it("reads flags, values, lists and plain arguments", () => {
    const args = parseArgs(["a", "--flag", "-m", "text", "--on=1", "--on", "2"], {
      flags: ["--flag", "--other"],
      values: ["-m"],
      lists: ["--on"],
      positionals: 1,
    });
    expect(args.positionals).toEqual(["a"]);
    expect([args.has("--flag"), args.has("--other")]).toEqual([true, false]);
    expect(args.value("-m")).toBe("text");
    expect(args.list("--on")).toEqual(["1", "2"]);
    expect(args.list("--never")).toEqual([]);
  });

  it("does not take the next option for a value", () => {
    expect(() =>
      parseArgs(["-m", "--sql"], { values: ["-m"], flags: ["--sql"] }),
    ).toThrow(UsageError);
  });
});
