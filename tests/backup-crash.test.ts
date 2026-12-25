/** A SQLite restore that is cut in the middle leaves a whole database. */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSyncEngine, restoreDatabase } from "../src/index.js";

/** What happens in place of the rename that puts the new file there. */
const hook: { target: string; run: () => void } = { target: "", run: () => undefined };

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string): Promise<void> => {
      if (to === hook.target) hook.run();
      await real.rename(from, to);
    },
  };
});

describe("a SQLite restore that is cut", () => {
  let folder: string;
  let live: string;
  let backup: string;

  /** The numbers in a database. */
  const numbers = (path: string): unknown[] => {
    using engine = createSyncEngine(`sqlite:///${path}`);
    const { rows } = engine.driver.execute("SELECT n FROM t ORDER BY n", []);
    return rows.map((row) => (row as { n: unknown }).n);
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "tdbjs-crash-"));
    live = join(folder, "live.db");
    backup = join(folder, "backup.db");
    using other = createSyncEngine(`sqlite:///${backup}`);
    other.driver.execute("CREATE TABLE t (n INTEGER)", []);
    const source = join(folder, "source.db");
    using engine = createSyncEngine(`sqlite:///${source}`, {
      sqlite: { journalMode: "wal" },
    });
    engine.driver.execute("CREATE TABLE t (n INTEGER)", []);
    engine.driver.execute("INSERT INTO t VALUES (1)", []);
    for (const suffix of ["", "-wal", "-shm"]) {
      copyFileSync(source + suffix, live + suffix);
    }
  });
  afterEach(() => {
    hook.target = "";
    rmSync(folder, { recursive: true, force: true });
  });

  it("keeps the commits that were only in the log", async () => {
    hook.target = live;
    hook.run = () => {
      throw new Error("cut");
    };
    await expect(
      restoreDatabase(`sqlite:///${live}`, backup, { force: true }),
    ).rejects.toThrow("cut");
    expect(numbers(live)).toEqual([1]);
  });

  it("puts back the log when a connection keeps it from being merged", async () => {
    using reader = createSyncEngine(`sqlite:///${live}`);
    reader.driver.execute("BEGIN", []);
    reader.driver.execute("SELECT * FROM t", []);
    hook.target = live;
    hook.run = () => {
      expect(readdirSync(folder).some((name) => name.endsWith(".old-wal"))).toBe(true);
      throw new Error("cut");
    };
    await expect(
      restoreDatabase(`sqlite:///${live}`, backup, { force: true }),
    ).rejects.toThrow("cut");
    reader.close();
    expect(numbers(live)).toEqual([1]);
    hook.target = "";
    await restoreDatabase(`sqlite:///${live}`, backup, { force: true });
    expect(numbers(live)).toEqual([]);
    expect(readdirSync(folder).filter((name) => name.includes(".tmp"))).toEqual([]);
  });
});
