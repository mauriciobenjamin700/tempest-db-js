/** Closing a SQLite engine, or dropping an iterator, while a stream is open. */
import { describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  Model,
  type SyncEngine,
  column,
  createEngine,
  createSyncEngine,
  insert,
  select,
} from "../src/index.js";
import { collectGarbage } from "./support/garbage.js";

const DRIVERS = ["node:sqlite", "better-sqlite3"] as const;

class Mark extends Model {
  static override tablename = "marks";
  id = column.integer().primaryKey();
}

const DDL = "CREATE TABLE marks (id INTEGER PRIMARY KEY)";
const FIVE = insert(Mark).values([1, 2, 3, 4, 5].map((id) => ({ id })));

async function open(driver: string): Promise<AsyncEngine> {
  const engine = createEngine("sqlite://:memory:", { driver });
  await engine.session().raw(DDL).all();
  await engine.session().execute(FIVE).rowsAffected();
  return engine;
}

function openSync(driver: string): SyncEngine {
  const engine = createSyncEngine("sqlite://:memory:", { driver });
  engine.session().raw(DDL);
  engine.session().execute(FIVE);
  return engine;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.concurrent.each(DRIVERS)("close() with a stream open (%s)", (driver) => {
  it("does not wait for ever for the loop that calls it", async ({ expect }) => {
    const engine = await open(driver);
    const seen: number[] = [];
    const loop = async (): Promise<void> => {
      for await (const row of engine.session().stream(select(Mark))) {
        seen.push(row.id);
        await engine.close();
      }
    };
    await expect(loop()).rejects.toThrow(/went 5 seconds without being asked for a row/);
    expect(seen).toEqual([1]);
  }, 10_000);

  it("waits for a loop that keeps reading", async ({ expect }) => {
    const engine = await open(driver);
    const seen: number[] = [];
    const loop = (async () => {
      for await (const row of engine.session().stream(select(Mark))) {
        seen.push(row.id);
        await pause(10);
      }
    })();
    await pause(5);
    await engine.close();
    expect(seen).toHaveLength(5);
    await loop;
    await expect(engine.session().raw("SELECT 1").all()).rejects.toThrow(/closed/);
    await expect(engine.session().stream(select(Mark)).next()).rejects.toThrow(/closed/);
    await expect(engine.transaction(async () => 1)).rejects.toThrow(/closed/);
  });

  it("ends the streams of others when a transaction calls it", async ({ expect }) => {
    const engine = await open(driver);
    if (driver === "better-sqlite3") return;
    const rows = engine.session().stream(select(Mark));
    await rows.next();
    await engine.transaction(() => engine.close()).catch(() => undefined);
    await expect(rows.next()).rejects.toThrow(/closed/);
  });

  it("ends the streams of a sync engine", ({ expect }) => {
    const engine = openSync(driver);
    const rows = engine.session().stream(select(Mark));
    expect(rows.next().value).toEqual({ id: 1 });
    engine.close();
    expect(() => rows.next()).toThrow(/closed before the last row/);
    engine.close();
  });
});

describe.each(DRIVERS)("a stream that was dropped halfway (%s)", (driver) => {
  it("stops blocking the async engine", async () => {
    await using engine = await open(driver);
    const drop = async (): Promise<void> => {
      await engine.session().stream(select(Mark)).next();
    };
    await drop();
    const write = (): Promise<boolean> =>
      engine
        .transaction((tx) => tx.execute(insert(Mark).values({ id: 6 })).rowsAffected())
        .then(
          () => true,
          () => false,
        );
    await collectGarbage(write);
    expect(await engine.session().execute(select(Mark)).all()).toHaveLength(6);
  });

  it("stops blocking the sync engine", async () => {
    using engine = openSync(driver);
    const drop = (): void => {
      engine.session().stream(select(Mark)).next();
    };
    drop();
    await collectGarbage(() => {
      try {
        engine.session().execute(insert(Mark).values({ id: 6 }));
        return true;
      } catch {
        return false;
      }
    });
    expect(engine.session().execute(select(Mark)).all()).toHaveLength(6);
  });
});

it.each(DRIVERS)("refuses work after a close that came first (%s)", async (driver) => {
  const engine = createEngine("sqlite://:memory:", { driver });
  await engine.close();
  await expect(engine.session().raw("SELECT 1").all()).rejects.toThrow(/closed/);
  await engine.close();
  const sync = createSyncEngine("sqlite://:memory:", { driver });
  sync.close();
  expect(() => sync.session().raw("SELECT 1")).toThrow(/not open/);
});
