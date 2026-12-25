/** What `check` says of a database that is not where its migration files are. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeSqliteDriver, column } from "../src/index.js";
import type { Migration } from "../src/migrations/index.js";
import { History, table } from "./support/migration-history.js";

const users = table("users", () => ({ id: column.integer().primaryKey() }));

describe("check and the version table", () => {
  let driver: NodeSqliteDriver;
  let history: History;

  beforeEach(async () => {
    driver = NodeSqliteDriver.open(":memory:");
    history = new History(driver, "sqlite");
    await history.add([users]);
    await history.cli("upgrade");
  });
  afterEach(() => driver.close());

  /** Add a migration that changes data and no table. */
  const backfill = (label?: string): Migration => {
    const migration: Migration = {
      revision: "backfill",
      downRevision: history.migrations.map(({ revision }) => revision).slice(-1),
      up: (op) => op.execute("INSERT INTO users VALUES (1)"),
      down: () => undefined,
      ...(label ? { label } : {}),
    };
    history.migrations.push(migration);
    return migration;
  };

  it("reports a migration that is not applied", async () => {
    expect(await history.cli("check")).toMatchObject({ code: 0 });
    backfill("first user");
    expect(await history.cli("check")).toEqual({
      code: 1,
      lines: ["pending: backfill — first user; run upgrade"],
    });
    await history.cli("upgrade");
    expect(await history.cli("check")).toMatchObject({ code: 0 });
  });

  it("reports a recorded revision that no file has", async () => {
    backfill();
    await history.cli("upgrade");
    history.migrations.pop();
    expect(await history.cli("check")).toEqual({
      code: 1,
      lines: [
        "unknown: the database has the revision backfill, and no migration file does",
      ],
    });
  });
});
