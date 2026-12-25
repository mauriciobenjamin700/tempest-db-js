/** What the commands say before they have a database: help, version, a wrong config. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/bin.js";
import { Model, NodeSqliteDriver, column } from "../src/index.js";
import {
  AsyncMigrationRunner,
  type CliConfig,
  MigrationRunner,
  reflectSchema,
  runMigrationCli,
} from "../src/migrations/index.js";

/** Run the executable, and return what it printed and its exit code. */
async function run(
  ...argv: string[]
): Promise<{ out: string; err: string; code: number }> {
  let out = "";
  let err = "";
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(argv);
    return { out, err, code: Number(process.exitCode ?? 0) };
  } finally {
    process.exitCode = before;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("the executable without a config", () => {
  const origin: string = process.cwd();
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "tdbjs-setup-"));
    process.chdir(folder);
  });
  afterEach(() => {
    process.chdir(origin);
    rmSync(folder, { recursive: true, force: true });
  });

  it.each([
    ["--help"],
    ["-h"],
    ["upgrade", "--help"],
    ["restore", "-h"],
    ["--config", "missing.ts", "--help"],
  ])("prints the usage for %s %s", async (...argv) => {
    const { out, err, code } = await run(...argv);
    expect({ err, code }).toEqual({ err: "", code: 0 });
    for (const command of ["upgrade [--sql]", "restore <file>", "--config <path>"]) {
      expect(out).toContain(command);
    }
  });

  it("prints the version of the package", async () => {
    const { version } = JSON.parse(readFileSync(join(origin, "package.json"), "utf8"));
    expect(await run("--version")).toEqual({ out: `${version}\n`, err: "", code: 0 });
  });

  it("prints the usage as an error when there is no command", async () => {
    const { out, err, code } = await run();
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toContain("no command given");
    expect(err).toContain("restore <file>");
  });
});

describe("a config that is wrong", () => {
  const wrong = "postgres" as unknown as "postgresql";
  const message = /unknown dialect "postgres"; use sqlite, postgresql, mysql/;

  it.each(["current", "history", "heads", "upgrade", "check"])(
    "refuses an unknown dialect in %s",
    async (command) => {
      const driver = NodeSqliteDriver.open(":memory:");
      const config: CliConfig = { driver, dialect: wrong, migrations: [], models: [] };
      await expect(runMigrationCli([command], config)).rejects.toThrow(message);
      driver.close();
    },
  );

  it("refuses it in both runners", () => {
    const driver = NodeSqliteDriver.open(":memory:");
    expect(() => new MigrationRunner(driver, wrong)).toThrow(message);
    expect(() => new AsyncMigrationRunner(driver, wrong)).toThrow(message);
    driver.close();
  });

  it("says where a directory of migrations can be given", async () => {
    const driver = NodeSqliteDriver.open(":memory:");
    const config = { driver, dialect: "sqlite", migrations: "./migrations" };
    await expect(
      runMigrationCli(["upgrade"], config as unknown as CliConfig),
    ).rejects.toThrow(/loadMigrations/);
    driver.close();
  });
});

describe("two models of one table", () => {
  class First extends Model {
    static override tablename = "things";
    id = column.integer().primaryKey();
  }
  class Second extends Model {
    static override tablename = "things";
    id = column.integer().primaryKey();
    name = column.text();
  }

  it("is an error that names both", () => {
    expect(() => reflectSchema([First, Second])).toThrow(
      /First and Second.*both.*"things"/,
    );
  });

  it("is fine to list the same model twice", () => {
    expect(Object.keys(reflectSchema([First, First]).tables)).toEqual(["things"]);
  });
});
