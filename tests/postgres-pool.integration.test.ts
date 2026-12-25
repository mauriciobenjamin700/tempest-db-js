/**
 * PostgreSQL integration for the pool's connection health — the part only a real
 * server can show: a connection killed server-side, before and during a
 * transaction, and what the caller and the next transaction see.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own table and only kills connections it
 * opened, so it can run in parallel with the other integration files.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  BaseRepository,
  type EngineOptions,
  Model,
  type PoolOptions,
  column,
  createEngine,
  select,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

/** Marks the connections these tests are allowed to kill. */
const VICTIM = "tempest-db-js-pool-victim";

class PoolRow extends Model {
  static override tablename = "pool_rows";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  label = column.text().notNull();
}

/** Open an engine whose connections {@link killVictims} can find. */
function victimEngine(pool: PoolOptions, extra?: Partial<EngineOptions>): AsyncEngine {
  return createEngine(url as string, {
    ...extra,
    pool,
    driverOptions: { connection: { application_name: VICTIM } },
  });
}

/** Kill every connection opened by {@link victimEngine}. */
async function killVictims(driver: AsyncDriver): Promise<void> {
  await driver.execute(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = $1`,
    [VICTIM],
  );
}

/** Let the event loop deliver a close that is already on its way. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

describe.skipIf(!url)("PostgreSQL — pool health options", () => {
  let admin: AsyncEngine;
  let adminDriver: AsyncDriver;

  beforeAll(async () => {
    admin = createEngine(url as string);
    adminDriver = (admin as unknown as { driver: AsyncDriver }).driver;
    await adminDriver.execute("DROP TABLE IF EXISTS pool_rows CASCADE", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(PoolRow) },
      "postgresql",
    )) {
      await adminDriver.execute(stmt, []);
    }
  });

  afterAll(async () => {
    await adminDriver.execute("DROP TABLE IF EXISTS pool_rows CASCADE", []);
    await admin.close();
  });

  it("runs a transaction on a fresh connection after the old one was killed", async () => {
    const engine = victimEngine({ size: 1, prePing: true });
    try {
      const repo = new BaseRepository(PoolRow, engine.session());
      await engine.session().transaction(async (tx) => {
        await new BaseRepository(PoolRow, tx).create({ id: 1, label: "before" });
      });

      await killVictims(adminDriver);

      await engine.session().transaction(async (tx) => {
        await new BaseRepository(PoolRow, tx).update({ id: 1 }, { label: "after" });
      });
      expect((await repo.getById(1)).label).toBe("after");
    } finally {
      await engine.close();
    }
  });

  it("gets past a whole pool of dead connections", async () => {
    const engine = victimEngine({ size: 4, prePing: true });
    try {
      const open = async (): Promise<void> => {
        await engine.session().raw("SELECT pg_sleep(0.1)").all();
      };
      await Promise.all([open(), open(), open(), open()]);

      await killVictims(adminDriver);

      const outcomes = await Promise.all(
        [1, 2, 3, 4].map((n) => engine.session().transaction(async () => n)),
      );
      expect(outcomes).toEqual([1, 2, 3, 4]);
    } finally {
      await engine.close();
    }
  });

  it("rejects when the connection dies between two statements of a transaction", async () => {
    const engine = victimEngine({ size: 1 });
    try {
      const failed = engine.session().transaction(async (tx) => {
        const repo = new BaseRepository(PoolRow, tx);
        await repo.create({ id: 10, label: "lost" });
        await killVictims(adminDriver);
        await settle();
        await repo.create({ id: 11, label: "never sent" });
      });
      await expect(failed).rejects.toThrow(/CONNECTION_CLOSED[\s\S]*INSERT/);

      const repo = new BaseRepository(PoolRow, engine.session());
      expect(await repo.list({ label: { in: ["lost", "never sent"] } })).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("rejects when the connection dies under a running statement", async () => {
    const statements: string[] = [];
    const engine = victimEngine(
      { size: 1 },
      { onQueryEnd: ({ sql, error }) => error && statements.push(sql) },
    );
    try {
      const failed = engine.session().transaction(async (tx) => {
        setTimeout(() => void killVictims(adminDriver), 100);
        await tx.raw("SELECT pg_sleep(5)").all();
      });
      await expect(failed).rejects.toThrow(/pg_sleep/);
      expect(statements).toEqual(["SELECT pg_sleep(5)", "ROLLBACK"]);
      expect(await engine.session().transaction(async () => "alive")).toBe("alive");
    } finally {
      await engine.close();
    }
  });

  it("does not run a dead transaction's statements on somebody else's connection", async () => {
    const engine = victimEngine({ size: 1 });
    try {
      let reused: Promise<unknown> = Promise.resolve();
      const failed = engine.session().transaction(async (tx) => {
        await killVictims(adminDriver);
        await settle();
        reused = engine.session().raw("SELECT pg_sleep(0.3)").all();
        await settle();
        await new BaseRepository(PoolRow, tx).create({ id: 20, label: "stray" });
      });
      await expect(failed).rejects.toThrow(/CONNECTION_CLOSED/);
      await reused;
      const repo = new BaseRepository(PoolRow, engine.session());
      expect(await repo.list({ id: 20 })).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("does not hand the old error to the next statement", async () => {
    const engine = victimEngine({ size: 1 });
    try {
      const running = engine.session().raw("SELECT pg_sleep(5)").all();
      const failed = expect(running).rejects.toThrow(/pg_sleep/);
      await settle();
      await killVictims(adminDriver);
      await failed;
      for (const n of [1, 2, 3]) {
        const rows = await engine.session().raw<{ n: number }>(`SELECT ${n} AS n`).all();
        expect(rows).toEqual([{ n }]);
      }
    } finally {
      await engine.close();
    }
  });

  it("lets a healthy transaction finish when another connection dies", async () => {
    const engine = victimEngine({ size: 2 });
    const pidOf = "SELECT pg_backend_pid() AS pid";
    try {
      let dying = 0;
      const healthy = engine.session().transaction(async (tx) => {
        await tx.raw(pidOf).all();
        while (dying === 0) await settle();
        await adminDriver.execute("SELECT pg_terminate_backend($1)", [dying]);
        await settle();
        const rows = await tx.raw<{ n: number }>("SELECT 7 AS n").all();
        return rows[0]?.n;
      });
      const doomed = engine.session().transaction(async (tx) => {
        const rows = await tx.raw<{ pid: number }>(pidOf).all();
        dying = rows[0]?.pid as number;
        await tx.raw("SELECT pg_sleep(5)").all();
      });
      await expect(doomed).rejects.toThrow(/pg_sleep/);
      expect(await healthy).toBe(7);
      expect(await engine.session().transaction(async () => "next")).toBe("next");
    } finally {
      await engine.close();
    }
  });

  it("opens one pool when the first statements arrive together", async () => {
    const engine = victimEngine({ size: 1 });
    try {
      const pids = await Promise.all(
        [1, 2, 3, 4].map(() =>
          engine.session().raw<{ pid: number }>("SELECT pg_backend_pid() AS pid").all(),
        ),
      );
      expect(new Set(pids.map(([row]) => row?.pid)).size).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it("rejects the statements waiting behind the one the connection died under", async () => {
    const engine = victimEngine({ size: 1 });
    try {
      let statuses: string[] = [];
      const run = engine.session().transaction(async (tx) => {
        setTimeout(() => void killVictims(adminDriver), 100);
        const settled = await Promise.allSettled(
          [1, 2, 3].map((n) => tx.raw(`SELECT pg_sleep($1::int), ${n}`, [5]).all()),
        );
        statuses = settled.map(({ status }) => status);
      });
      await expect(run).rejects.toThrow(/COMMIT/);
      expect(statuses).toEqual(["rejected", "rejected", "rejected"]);
      expect(await engine.session().transaction(async () => "next")).toBe("next");
    } finally {
      await engine.close();
    }
  });

  it.each(["a statement", "a transaction"])(
    "closes while the connection of %s dies",
    async (kind) => {
      const engine = victimEngine({ size: 1 });
      const work =
        kind === "a statement"
          ? engine.session().raw("SELECT pg_sleep(5)").all()
          : engine.session().transaction(async (tx) => {
              await tx.raw("SELECT 1").all();
              await new Promise((resolve) => setTimeout(resolve, 400));
              await tx.raw("SELECT 1").all();
            });
      const failed = expect(work).rejects.toThrow();
      await settle();
      const closing = engine.close();
      await killVictims(adminDriver);
      await failed;
      await closing;
    },
  );

  it.each(["ttppp", "tpppp", "pppp", "ptppp"])(
    "answers everything queued behind the connection that died: %s",
    async (order) => {
      const engine = victimEngine({ size: 1 });
      await engine.session().raw("SELECT 1").all();
      const work = [...order].map((kind, index) => {
        const sql = `SELECT pg_sleep(${index === 0 ? 0.4 : 0}), $1::int AS x`;
        return kind === "p"
          ? engine.session().raw(sql, [index]).all()
          : engine.session().transaction((tx) => tx.raw(sql, [index]).all());
      });
      const settled = Promise.allSettled(work);
      await settle();
      await killVictims(adminDriver);

      const [running] = await settled;
      expect(running?.status).toBe("rejected");
      expect(await engine.session().raw("SELECT 1 AS x").all()).toEqual([{ x: 1 }]);
      await engine.close();
    },
  );

  it("closes once the transaction that is running ends, and twice is fine", async () => {
    const engine: AsyncEngine = victimEngine({ size: 2 });
    const session = engine.session();
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const work = session.transaction(async (tx) => {
      await tx.raw("SELECT 1");
      entered();
      await settle();
      return tx.raw("SELECT 2 AS two").one();
    });
    await inside;
    const closing = engine.close();
    await expect(session.raw("SELECT 1").all()).rejects.toThrow("CONNECTION_ENDED");
    expect(await work).toEqual({ two: 2 });
    await closing;
    await engine.close();
  }, 5_000);

  it("closes once the stream that is running ends", async () => {
    const engine: AsyncEngine = victimEngine({ size: 2 });
    await adminDriver.execute(
      "INSERT INTO pool_rows (id, label) VALUES (901, 'a'), (902, 'b') ON CONFLICT DO NOTHING",
      [],
    );
    const seen: number[] = [];
    let closing: Promise<void> | undefined;
    for await (const row of engine.session().stream(select(PoolRow))) {
      closing ??= engine.close();
      await settle();
      seen.push(row.id);
    }
    await closing;
    expect(seen).toEqual(expect.arrayContaining([901, 902]));
    await adminDriver.execute("DELETE FROM pool_rows WHERE id IN (901, 902)", []);
  }, 5_000);

  it("does not open a pool for work that arrives after close", async () => {
    const engine = victimEngine({ size: 1 });
    const running = engine.session().raw("SELECT pg_sleep(5)").all();
    const failed = expect(running).rejects.toThrow();
    await settle();
    await killVictims(adminDriver);
    await failed;
    await engine.close();
    await expect(engine.session().raw("SELECT 1").all()).rejects.toThrow(
      /CONNECTION_ENDED/,
    );
    await expect(engine.session().transaction(async () => 1)).rejects.toThrow(
      /CONNECTION_ENDED/,
    );
  });

  it("stays closed when nothing had run before", async () => {
    const engine = victimEngine({ size: 1 });
    await engine.close();
    const session = engine.session();
    await expect(session.raw("SELECT 1").all()).rejects.toThrow(/CONNECTION_ENDED/);
    await expect(session.stream(select(PoolRow)).next()).rejects.toThrow(
      /CONNECTION_ENDED/,
    );
    await engine.close();
  });

  it("answers what was sent before a close that comes while the pool opens", async () => {
    const engine = victimEngine({ size: 1 });
    const session = engine.session();
    const first = session.raw("SELECT 1 AS one").one();
    const block = session.transaction((tx) => tx.raw("SELECT 2 AS two").one());
    const closing = engine.close();
    const late = expect(session.raw("SELECT 1").all()).rejects.toThrow(
      /CONNECTION_ENDED/,
    );
    expect(await first).toEqual({ one: 1 });
    expect(await block).toEqual({ two: 2 });
    await closing;
    await late;
    await expect(session.raw("SELECT 1").all()).rejects.toThrow(/CONNECTION_ENDED/);
  });

  it("accepts recycleMs as a connection max lifetime", async () => {
    const engine = victimEngine({ size: 1, recycleMs: 60_000, prePing: true });
    try {
      const repo = new BaseRepository(PoolRow, engine.session());
      await repo.create({ id: 2, label: "recycled" });
      expect((await repo.getById(2)).label).toBe("recycled");
    } finally {
      await engine.close();
    }
  });
});
