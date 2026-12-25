/**
 * An `up()` or `down()` that is async records after the runner stopped listening, so
 * it has to be refused: it used to be stored as applied without running.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeSqliteDriver } from "../src/index.js";
import {
  type Migration,
  MigrationFailed,
  MigrationRunner,
  type Op,
  replaySchema,
  runMigrationCli,
} from "../src/migrations/index.js";

const AT = "2026-01-01T00:00:00.000Z";

/** Record nothing. */
const nothing = (): void => undefined;

/** Create a table, after waiting for something. */
const late = async (op: Op): Promise<void> => {
  await Promise.resolve();
  op.execute("CREATE TABLE late (id INTEGER)");
};

const first: Migration = {
  revision: "a",
  downRevision: [],
  up: (op) => op.execute("CREATE TABLE first (id INTEGER)"),
  down: (op) => op.execute("DROP TABLE first"),
};

describe("a migration with an async up() or down()", () => {
  let driver: NodeSqliteDriver;
  let runner: MigrationRunner;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    runner = new MigrationRunner(driver, "sqlite");
  });
  afterEach(() => driver.close());

  /** The names of the tables. */
  const tables = (): unknown[] =>
    driver
      .execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name", [])
      .rows.map((row) => (row as { name: string }).name);

  it("is refused by upgrade before any migration runs", () => {
    const second: Migration = {
      revision: "b",
      downRevision: ["a"],
      up: late,
      down: nothing,
    };
    let error: unknown;
    try {
      runner.upgrade([first, second], AT);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(MigrationFailed);
    expect(error).toMatchObject({ revision: "b", state: "untouched", completed: [] });
    expect((error as Error).message).toMatch(/up\(\) of migration b returns a promise/);
    expect((error as Error).message).toMatch(/await readFile/);
    expect(tables()).toEqual([]);
  });

  it("is refused by downgrade before any migration is reverted", () => {
    const second: Migration = {
      revision: "b",
      downRevision: ["a"],
      up: (op) => op.execute("CREATE TABLE second (id INTEGER)"),
      down: nothing,
    };
    runner.upgrade([first, second], AT);
    const changed: Migration = {
      ...first,
      down: async () => {
        throw new Error("there is no way back");
      },
    };
    expect(() => runner.downgrade([changed, second], 2)).toThrow(
      /down\(\) of migration a returns a promise/,
    );
    expect(tables()).toEqual(["first", "second", "tempest_db_js_migrations"]);
  });

  it("is refused by the script and by the replay", async () => {
    const migrations: Migration[] = [
      { revision: "a", downRevision: [], up: late, down: nothing },
    ];
    await expect(
      runMigrationCli(["upgrade", "--sql"], { driver, dialect: "sqlite", migrations }),
    ).rejects.toThrow(/returns a promise/);
    expect(() => replaySchema(migrations)).toThrow(/returns a promise/);
  });

  it("does not leave the rejection of the promise unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const failing = async (): Promise<void> => {
      throw new Error("no such file");
    };
    const migrations: Migration[] = [
      { revision: "a", downRevision: [], up: failing, down: nothing },
    ];
    expect(() => runner.upgrade(migrations, AT)).toThrow(/returns a promise/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
