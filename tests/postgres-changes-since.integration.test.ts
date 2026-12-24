/**
 * PostgreSQL integration for the delta-sync watermark: `now()` is the instant the
 * transaction **started**, so a slow one commits rows older than a pull that ran
 * while it was open. SQLite has one writer at a time and cannot show it.
 *
 * Gated on `TEST_DATABASE_URL`, and uses its own table so it can run in parallel
 * with the other integration files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  BaseRepository,
  Model,
  column,
  createEngine,
  withTimestamps,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

class SyncItem extends withTimestamps(Model) {
  static override tablename = "sync_items";
  id = column.integer().primaryKey();
}

/** Start a transaction that inserted a row, and stays open until told to commit. */
async function openInsert(
  engine: AsyncEngine,
  id: number,
): Promise<{ commit(): Promise<void> }> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let written: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    written = resolve;
  });
  const running = engine.transaction(async (tx) => {
    await new BaseRepository(SyncItem, tx).create({ id });
    written();
    await gate;
  });
  await ready;
  return {
    async commit(): Promise<void> {
      release();
      await running;
    },
  };
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe.skipIf(!url)("PostgreSQL — changesSince", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let items: BaseRepository<typeof SyncItem>;

  beforeAll(async () => {
    engine = createEngine(url as string);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS sync_items", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(SyncItem) },
      "postgresql",
    )) {
      await driver.execute(stmt, []);
    }
    items = new BaseRepository(SyncItem, engine.session());
  });

  beforeEach(async () => {
    await driver.execute("DELETE FROM sync_items", []);
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS sync_items", []);
    await engine.close();
  });

  it("returns a row whose transaction was open during the last pull", async () => {
    const slow = await openInsert(engine, 1);
    await pause(20);
    const first = await items.changesSince({ since: null });
    expect(first.items).toEqual([]);
    await slow.commit();
    const second = await items.changesSince({ since: first.serverTime });
    expect(second.items.map((row) => row.id)).toEqual([1]);
  });

  it("returns a row committed while the client was between two pages", async () => {
    await items.createMany([{ id: 1 }, { id: 2 }]);
    await pause(5);
    const slow = await openInsert(engine, 3);
    await pause(20);
    const first = await items.changesSince({ since: null, limit: 1 });
    const last = await items.changesSince({ cursor: first.nextCursor, limit: 1 });
    expect([last.items.map((row) => row.id), last.nextCursor]).toEqual([[2], null]);
    await slow.commit();
    const next = await items.changesSince({ since: last.serverTime });
    expect(next.items.map((row) => row.id)).toContain(3);
  });

  it("takes the database's clock, not this process's", async () => {
    const [clock] = await engine
      .session()
      .raw<{ now: Date }>("SELECT clock_timestamp() AS now")
      .all();
    const { serverTime } = await items.changesSince({});
    expect(Math.abs(serverTime.getTime() - (clock?.now.getTime() ?? 0))).toBeLessThan(
      60_000,
    );
  });

  it("works inside a transaction, counting that transaction too", async () => {
    await engine.transaction(async (tx) => {
      const scoped = new BaseRepository(SyncItem, tx);
      await scoped.create({ id: 1 });
      await pause(20);
      const { serverTime } = await scoped.changesSince({});
      expect((await scoped.getById(1)).updatedAt.getTime()).toBeGreaterThan(
        serverTime.getTime(),
      );
    });
  });
});
