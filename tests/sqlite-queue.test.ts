import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  type SyncEngine,
  type SyncSession,
  TransactionError,
  column,
  createEngine,
  createSyncEngine,
  insert,
  select,
} from "../src/index.js";

class Row extends Model {
  static override tablename = "rows";
  id = column.integer().primaryKey();
  label = column.text();
}

const DDL = "CREATE TABLE rows (id INTEGER PRIMARY KEY, label TEXT)";
const DRIVERS = ["node:sqlite", "better-sqlite3"] as const;
const dir = mkdtempSync(join(tmpdir(), "tdbjs-scope-"));

/** Let other callers run for a while. */
function pause(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fail instead of hanging when a promise never settles. */
async function within<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function ids(engine: AsyncEngine): Promise<number[]> {
  const rows = await engine.session().execute(select(Row).orderBy("id")).all();
  return rows.map((row) => row.id);
}

function add(session: AsyncSession, id: number): Promise<number> {
  return session.execute(insert(Row).values({ id })).rowsAffected();
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.each(DRIVERS)(
  "concurrent work on one async SQLite connection (%s)",
  (driver) => {
    let engine: AsyncEngine;

    beforeEach(async () => {
      engine = createEngine("sqlite://:memory:", { driver });
      await engine.session().raw(DDL).all();
    });

    afterEach(async () => {
      await engine.close();
    });

    it("keeps a write of another caller out of a block that rolls back", async () => {
      const failed = engine.transaction(async (tx) => {
        await add(tx, 1);
        await pause();
        throw new Error("boom");
      });
      const outcome = expect(failed).rejects.toThrow("boom");
      await pause(1);
      expect(await within(add(engine.session(), 2))).toBe(1);
      await outcome;
      expect(await ids(engine)).toEqual([2]);
    });

    it("runs two transactions one after the other", async () => {
      const order: string[] = [];
      await within(
        Promise.all(
          [1, 2, 3].map((id) =>
            engine.transaction(async (tx) => {
              order.push(`begin ${id}`);
              await add(tx, id);
              await pause(1);
              order.push(`end ${id}`);
            }),
          ),
        ),
      );
      expect(order).toEqual(["begin 1", "end 1", "begin 2", "end 2", "begin 3", "end 3"]);
      expect(await ids(engine)).toEqual([1, 2, 3]);
    });

    it("does not let two callers of one session join each other", async () => {
      const session = engine.session();
      const failed = session.transaction(async (tx) => {
        await add(tx, 1);
        await pause();
        throw new Error("boom");
      });
      const outcome = expect(failed).rejects.toThrow("boom");
      await pause(1);
      expect(session.inTransaction).toBe(false);
      await within(session.transaction(async (tx) => add(tx, 2)));
      await outcome;
      expect(await ids(engine)).toEqual([2]);
    });

    it("lets the block use any other session of the engine", async () => {
      const other = new BaseRepository(Row, engine.session());
      await expect(
        within(
          engine.transaction(async (tx) => {
            await add(tx, 1);
            await other.create({ id: 2 });
            expect(await other.count()).toBe(2);
            throw new Error("boom");
          }),
        ),
      ).rejects.toThrow("boom");
      expect(await ids(engine)).toEqual([]);
    });

    it("refuses an independent transaction inside a block instead of hanging", async () => {
      const nested = within(
        engine.transaction(async (tx) => {
          await add(tx, 1);
          await engine.transaction(async (inner) => add(inner, 2));
        }),
      );
      await expect(nested).rejects.toThrow(TransactionError);
      await expect(nested).rejects.toThrow(/already holds a transaction/);
      expect(await ids(engine)).toEqual([]);
    });

    it("gives the connection back when BEGIN or COMMIT fails", async () => {
      const session = engine.session();
      await session.raw("BEGIN").all();
      await expect(within(engine.transaction(async () => 1))).rejects.toThrow(
        /within a transaction/,
      );
      await session.raw("COMMIT").all();

      await session.raw("CREATE TABLE parents (id INTEGER PRIMARY KEY)").all();
      await session
        .raw(
          "CREATE TABLE children (id INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)",
        )
        .all();
      await expect(
        within(
          engine.transaction(async (tx) => tx.raw("INSERT INTO children VALUES (9)")),
        ),
      ).rejects.toThrow(/FOREIGN KEY/);
      await within(engine.transaction(async (tx) => add(tx, 1)));
      expect(await ids(engine)).toEqual([1]);
      expect(await session.raw("SELECT * FROM children").all()).toEqual([]);
    });

    it("closes after the callers that were already waiting", async () => {
      const other = createEngine(
        `sqlite:///${join(dir, `${driver.replace(":", "-")}.db`)}`,
        {
          driver,
        },
      );
      await other.session().raw(DDL).all();
      const running = other.transaction(async (tx) => {
        await add(tx, 1);
        await pause();
        await add(tx, 2);
      });
      await pause(1);
      const waiting = add(other.session(), 3);
      const closing = other.close();
      const late = add(other.session(), 4);
      const refused = expect(late).rejects.toThrow(/not open/);
      await within(Promise.all([running, waiting, closing, refused]));
      await other.close();
    });

    it("does not hang when the block closes the engine", async () => {
      const other = createEngine("sqlite://:memory:", { driver });
      await other.session().raw(DDL).all();
      const running = other.transaction(async () => {
        await pause(2);
        await other.close();
      });
      const outcome = expect(within(running)).rejects.toThrow(/not open/);
      await pause(1);
      await expect(within(add(other.session(), 1))).rejects.toThrow(/not open/);
      await outcome;
    });
  },
);

it("reads a stream around the transactions of other callers (node:sqlite)", async () => {
  const engine = createEngine("sqlite://:memory:");
  await engine.session().raw(DDL).all();
  await engine
    .session()
    .execute(insert(Row).values([{ id: 1 }, { id: 2 }, { id: 3 }]))
    .rowsAffected();
  const seen: number[] = [];
  const rows = engine.session().stream(select(Row).orderBy("id"));
  const first = await rows.next();
  seen.push((first.value as { id: number }).id);
  let ended = false;
  const running = engine
    .transaction(async () => {
      await pause();
      ended = true;
      throw new Error("boom");
    })
    .catch(() => undefined);
  for await (const row of rows) {
    expect(ended).toBe(true);
    seen.push(row.id);
  }
  await running;
  expect(seen).toEqual([1, 2, 3]);
  await engine.close();
});

it("lets the body of a stream open a transaction (node:sqlite)", async () => {
  const engine = createEngine("sqlite://:memory:");
  await engine.session().raw(DDL).all();
  await engine
    .session()
    .execute(insert(Row).values([{ id: 1 }, { id: 2 }]))
    .rowsAffected();
  for await (const row of engine
    .session()
    .stream(select(Row).where({ id: { lt: 10 } }))) {
    await within(engine.transaction(async (tx) => add(tx, row.id + 10)));
  }
  expect(await ids(engine)).toEqual([1, 2, 11, 12]);
  await engine.close();
});

describe.each(DRIVERS)("streams of the same query (%s)", (driver) => {
  it("do not disturb each other nor the query run on its own", async () => {
    const engine = createEngine("sqlite://:memory:", { driver });
    const session = engine.session();
    await session.raw(DDL).all();
    await session
      .execute(insert(Row).values([1, 2, 3, 4].map((id) => ({ id, label: `${id % 2}` }))))
      .rowsAffected();
    const read = async (label: string): Promise<number[]> => {
      const seen: number[] = [];
      for await (const row of session.stream(select(Row).where({ label }))) {
        seen.push(row.id);
        expect(await session.execute(select(Row).where({ label })).all()).toHaveLength(2);
        await pause(1);
      }
      return seen;
    };
    expect(await Promise.all([read("1"), read("0")])).toEqual([
      [1, 3],
      [2, 4],
    ]);
    await engine.close();
  });
});

describe("close()", () => {
  it.each(DRIVERS)("is harmless the second time (%s)", async (driver) => {
    const sync = createSyncEngine("sqlite://:memory:", { driver });
    sync.close();
    expect(() => sync.close()).not.toThrow();
    const engine = createEngine("sqlite://:memory:", { driver });
    await engine.close();
    await engine.close();
  });
});
