/**
 * Two processes on one SQLite file, in the default journal mode: whoever comes second
 * waits, whatever statement it is at.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeSqliteDriver } from "../src/index.js";
import {
  AsyncMigrationRunner,
  type Migration,
  MigrationRunner,
} from "../src/migrations/index.js";

const AT = "2026-01-01T00:00:00.000Z";

/** How long the other connection keeps its lock. */
const HELD_MS = 400;

const migrations: Migration[] = ["a", "b"].map((revision, at) => ({
  revision,
  downRevision: at === 0 ? [] : ["a"],
  up: (op) => op.execute(`CREATE TABLE t_${revision} (id INTEGER)`),
  down: (op) => op.execute(`DROP TABLE t_${revision}`),
}));

describe("a SQLite database another process is using", () => {
  let directory: string;
  let file: string;
  let driver: NodeSqliteDriver;
  let worker: Worker | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "tempest-db-js-lock-"));
    file = join(directory, "app.db");
    const setup = new DatabaseSync(file);
    setup.exec("CREATE TABLE other (id INTEGER); INSERT INTO other VALUES (1), (2)");
    setup.close();
    driver = NodeSqliteDriver.open(file);
  });
  afterEach(async () => {
    driver.close();
    await worker?.terminate();
    worker = undefined;
    rmSync(directory, { recursive: true, force: true });
  });

  /** Hold a lock from another thread, and answer when it has it. */
  const hold = (...statements: string[]): Promise<void> => {
    worker = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(workerData.file);
       for (const sql of workerData.statements) db.prepare(sql).all();
       parentPort.postMessage("held");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, workerData.ms);`,
      { eval: true, workerData: { file, statements, ms: HELD_MS } },
    );
    const held = worker;
    return new Promise((resolve, reject) => {
      held.once("message", () => resolve());
      held.once("error", reject);
    });
  };

  const locks: [string, string[]][] = [
    ["a writer", ["BEGIN IMMEDIATE", "INSERT INTO other VALUES (3)"]],
    ["a writer that lets nobody read", ["BEGIN EXCLUSIVE"]],
    ["a reader, which only stops the commit", ["BEGIN", "SELECT * FROM other"]],
  ];

  it.each(locks)("waits for %s", async (_, statements) => {
    await hold(...statements);
    const runner = new MigrationRunner(driver, "sqlite");
    expect(runner.upgrade(migrations, AT)).toEqual(["a", "b"]);
    expect([...runner.applied()]).toEqual(["a", "b"]);
  });

  it.each(locks)("waits for %s without stopping this process", async (_, statements) => {
    const other = new DatabaseSync(file);
    for (const sql of statements) other.prepare(sql).all();
    setTimeout(() => {
      other.exec("COMMIT");
      other.close();
    }, HELD_MS);
    const runner = new AsyncMigrationRunner(driver, "sqlite");
    expect(await runner.upgrade(migrations, AT)).toEqual(["a", "b"]);
    expect([...(await runner.applied())]).toEqual(["a", "b"]);
  });

  it("leaves the timeout of the connection as it was", async () => {
    driver.execute("PRAGMA busy_timeout = 25", []);
    await hold("BEGIN EXCLUSIVE");
    new MigrationRunner(driver, "sqlite").upgrade(migrations, AT);
    const [row] = driver.execute("PRAGMA busy_timeout", []).rows;
    expect(row).toEqual({ timeout: 25 });
  });
});
