/**
 * PostgreSQL integration for `session.stream()`: rows come in batches, from a cursor.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own tables so it can run in parallel with the
 * other integration files.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  Model,
  type PoolOptions,
  column,
  createEngine,
  insert,
  select,
  union,
} from "../src/index.js";

import { collectGarbage } from "./support/garbage.js";

const url = process.env.TEST_DATABASE_URL;

/** Marks the connections of these tests in `pg_stat_activity`. */
const NAME = `tempest-db-js-stream-${process.pid}`;

/** 5000 rows. Reading `risky` of the row 4000 divides by zero. */
class Item extends Model {
  static override tablename = "stream_items";
  id = column.integer().primaryKey();
  label = column.text().notNull();
  day = column.date().notNull();
  big = column.bigInteger().notNull();
  flag = column.boolean().notNull();
  risky = column.integer();
}

class Seen extends Model {
  static override tablename = "stream_seen";
  id = column.integer().primaryKey();
}

const safe = ["id", "label", "big"] as const;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!url)("PostgreSQL — stream()", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;

  /** Open an engine these tests can find in the server. */
  function open(pool: PoolOptions): AsyncEngine {
    return createEngine(url as string, {
      pool,
      driverOptions: { connection: { application_name: NAME } },
    });
  }

  /** The cursors open in the transaction of a session, without this statement's own. */
  async function cursors(inside: AsyncSession): Promise<number> {
    const rows = await inside
      .raw("SELECT name FROM pg_cursors WHERE name LIKE 'tdbjs%'")
      .all();
    return rows.length;
  }

  /** The connections of these tests that hold a transaction open. */
  async function openTransactions(): Promise<number> {
    const rows = await session
      .raw(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND state LIKE 'idle in transaction%'",
        [NAME],
      )
      .all();
    return rows.length;
  }

  beforeAll(async () => {
    engine = open({ size: 4 });
    session = engine.session();
    await session.raw("DROP VIEW IF EXISTS stream_items");
    await session.raw("DROP TABLE IF EXISTS stream_seen");
    await session.raw("CREATE TABLE stream_seen (id INTEGER PRIMARY KEY)");
    await session.raw(
      `CREATE VIEW stream_items AS
         SELECT id, 'n' || id AS label, DATE '2026-01-01' + id % 28 AS day,
                9007199254740993 + id AS big, id % 2 = 0 AS flag, 100 / (id - 4000) AS risky
           FROM generate_series(1, 5000) AS id`,
    );
  });

  afterAll(async () => {
    await session.raw("DROP VIEW IF EXISTS stream_items");
    await session.raw("DROP TABLE IF EXISTS stream_seen");
    await engine.close();
  });

  it("reads every row, in order, with the types of the model", async () => {
    const ids: number[] = [];
    let last: unknown;
    for await (const row of session.stream(
      select(Item, ["id", "label", "day", "big", "flag"]).orderBy("id"),
    )) {
      ids.push(row.id);
      last = row;
    }
    expect(ids).toEqual(Array.from({ length: 5000 }, (_, index) => index + 1));
    expect(last).toEqual({
      id: 5000,
      label: "n5000",
      day: new Date("2026-01-17T00:00:00.000Z"),
      big: 9_007_199_254_745_993n,
      flag: true,
    });
    expect(await openTransactions()).toBe(0);
  });

  it("binds every kind of parameter", async () => {
    const query = select(Item, ["id"])
      .where({
        id: { in: [1, 2, 3, 4] },
        label: { like: "n%" },
        day: { gte: new Date("2026-01-03T12:00:00.000Z") },
        big: { gt: 9_007_199_254_740_993n },
        flag: true,
      })
      .orderBy("id")
      .limit(10)
      .offset(0);
    const expected = await session.execute(query).all();
    const streamed: unknown[] = [];
    for await (const row of session.stream(query)) streamed.push(row);
    expect(expected.length).toBeGreaterThan(0);
    expect(streamed).toEqual(expected);
  });

  it("streams a union and an empty result", async () => {
    const one = select(Item, ["id"]).where({ id: 1 });
    const two = select(Item, ["id"]).where({ id: 2 });
    const ids: number[] = [];
    for await (const row of session.stream(union(one, two))) ids.push(row.id);
    expect(ids.sort()).toEqual([1, 2]);
    for await (const _ of session.stream(one.where({ id: -1 }))) throw new Error("a row");
  });

  it.each(["outside", "inside"] as const)(
    "gives the rows it has before the one that fails (%s a transaction)",
    async (where) => {
      const ids: number[] = [];
      const read = async (): Promise<void> => {
        for await (const row of session.stream(select(Item))) ids.push(row.id);
      };
      await expect(
        where === "inside" ? session.transaction(read) : read(),
      ).rejects.toThrow(/division by zero/);
      expect(ids.length).toBeGreaterThanOrEqual(3000);
      expect(ids.length).toBeLessThan(4000);
      expect(await openTransactions()).toBe(0);
      expect(await session.raw("SELECT 1 AS one").one()).toEqual({ one: 1 });
    },
  );

  it("frees the connection on an early break", async () => {
    for (let round = 0; round < 12; round += 1) {
      for await (const row of session.stream(select(Item))) {
        expect(row.id).toBe(1);
        break;
      }
    }
    expect(await openTransactions()).toBe(0);
  });

  it("frees the connection when the loop throws", async () => {
    const loop = async (): Promise<void> => {
      for await (const _ of session.stream(select(Item))) throw new Error("mine");
    };
    await expect(loop()).rejects.toThrow("mine");
    expect(await openTransactions()).toBe(0);
  });

  it("shares a transaction with other statements and other streams", async () => {
    await session.transaction(async (tx) => {
      let rows = 0;
      for await (const row of tx.stream(select(Item, safe).orderBy("id").limit(1200))) {
        if (rows === 0) expect(await cursors(tx)).toBe(1);
        if (rows % 600 === 0) {
          await tx.execute(insert(Seen).values({ id: row.id }));
          for await (const inner of tx.stream(select(Item, safe).orderBy("id"))) {
            expect(inner.id).toBe(1);
            break;
          }
        }
        rows += 1;
      }
      expect(rows).toBe(1200);
      expect(await cursors(tx)).toBe(0);
      expect(await tx.execute(select(Seen).orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 601 },
      ]);
    });
    await session.raw("DELETE FROM stream_seen");
  });

  it("sees what its transaction wrote, and keeps the first error", async () => {
    await expect(
      session.transaction(async (tx) => {
        await tx.execute(insert(Seen).values({ id: 7 }));
        for await (const row of tx.stream(select(Seen))) {
          expect(row).toEqual({ id: 7 });
          await tx.execute(insert(Seen).values({ id: 7 }));
        }
      }),
    ).rejects.toThrow(/duplicate key/);
    expect(await session.raw("SELECT count(*)::int AS n FROM stream_seen").one()).toEqual(
      {
        n: 0,
      },
    );
  });

  it("streams what a write returns, and commits it", async () => {
    const written: number[] = [];
    for await (const row of session.stream(
      insert(Seen)
        .values([{ id: 1 }, { id: 2 }])
        .returning(),
    )) {
      written.push(row.id);
    }
    expect(written).toEqual([1, 2]);
    expect((await session.raw("DELETE FROM stream_seen RETURNING id").all()).length).toBe(
      2,
    );
  });

  it.each([1, 2, 3])(
    "leaves a connection for the loop, in a pool of %i with 6 streams at once",
    async (size) => {
      await using small = open({ size });
      const own = small.session();
      const read = async (): Promise<number> => {
        let rows = 0;
        for await (const row of own.stream(select(Item, safe).orderBy("id").limit(3))) {
          expect(await own.raw("SELECT $1::int AS id", [row.id]).one()).toEqual({
            id: row.id,
          });
          rows += 1;
        }
        return rows;
      };
      expect(await Promise.all(Array.from({ length: 6 }, read))).toEqual([
        3, 3, 3, 3, 3, 3,
      ]);
    },
    10_000,
  );

  it("rejects when the connection dies midway, and the next one works", async () => {
    await using victim = open({ size: 2 });
    const own = victim.session();
    const loop = async (): Promise<void> => {
      let killed = false;
      for await (const _ of own.stream(select(Item, safe))) {
        if (killed) continue;
        killed = true;
        await session.raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE application_name = $1 AND state LIKE 'idle in transaction%'`,
          [NAME],
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    await expect(loop()).rejects.toThrow();
    expect(await own.raw("SELECT 1 AS one").one()).toEqual({ one: 1 });
  });

  /** Read one row and let go of the iterator without a word. */
  async function dropOne(from: AsyncSession): Promise<void> {
    await from.stream(select(Item, safe)).next();
  }

  it("holds no connection for rows that fit in one batch", async () => {
    await using single = open({ size: 2 });
    const rows = single.session().stream(select(Item, safe).orderBy("id").limit(3));
    expect((await rows.next()).value).toMatchObject({ id: 1 });
    const deadline = Date.now() + 2_000;
    while ((await openTransactions()) > 0 && Date.now() < deadline) await pause(5);
    expect(await openTransactions()).toBe(0);
    await single.close();
    expect((await rows.next()).value).toMatchObject({ id: 2 });
    expect((await rows.next()).value).toMatchObject({ id: 3 });
    expect((await rows.next()).done).toBe(true);
  });

  it("gives back the connection of an iterator that was dropped", async () => {
    await using other = open({ size: 2 });
    await dropOne(other.session());
    expect(await openTransactions()).toBe(1);
    await collectGarbage(async () => (await openTransactions()) === 0);
    expect(await openTransactions()).toBe(0);
  });

  it("does not wait for ever for the loop that closes the engine", async () => {
    const other = open({ size: 2 });
    const loop = async (): Promise<void> => {
      for await (const _ of other.session().stream(select(Item, safe))) {
        await other.close();
      }
    };
    await expect(loop()).rejects.toThrow(/went 5 seconds without being asked for a row/);
    expect(await openTransactions()).toBe(0);
  }, 15_000);

  it("closes after a loop that keeps reading, and not before", async () => {
    const other = open({ size: 2 });
    let rows = 0;
    const loop = (async () => {
      for await (const _ of other.session().stream(select(Item, safe))) {
        rows += 1;
        if (rows % 500 === 0) await pause(10);
      }
    })();
    await pause(5);
    await other.close();
    expect(rows).toBeGreaterThan(2_000);
    await loop;
    expect(rows).toBe(5_000);
  });

  it("does not hold the locks of a query that takes them", async () => {
    await using other = open({ size: 3 });
    const own = other.session();
    await own.raw("INSERT INTO stream_seen (id) SELECT generate_series(1, 1500)");
    let moved = 0;
    for await (const row of own.stream(select(Seen).orderBy("id").forUpdate())) {
      await own.raw("DELETE FROM stream_seen WHERE id = $1", [row.id]);
      moved += 1;
      if (moved === 3) break;
    }
    expect(moved).toBe(3);
    await own.raw("DELETE FROM stream_seen");
  });

  it("reports one statement to the hooks, the one that was written", async () => {
    const seen: string[] = [];
    const ended: number[] = [];
    await using logged = createEngine(url as string, {
      onQuery: ({ sql }) => seen.push(sql),
      onQueryEnd: ({ rowCount }) => ended.push(rowCount),
    });
    const query = select(Item, safe).limit(3);
    for await (const row of logged.session().stream(query))
      expect(row.id).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^SELECT/);
    expect(ended).toEqual([3]);
  });
});
