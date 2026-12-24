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

describe("a transaction handle after its block ended", () => {
  it("refuses to run on async SQLite", async () => {
    const engine = createEngine("sqlite://:memory:");
    await engine.session().raw(DDL).all();
    let kept: AsyncSession | undefined;
    await engine.transaction(async (tx) => {
      kept = tx;
    });
    const tx = kept as AsyncSession;
    await expect(add(tx, 1)).rejects.toThrow(TransactionError);
    await expect(tx.raw("SELECT 1").all()).rejects.toThrow(/has ended/);
    await expect(tx.transaction(async () => 1)).rejects.toThrow(/has ended/);
    await expect(tx.beginNested(async () => 1)).rejects.toThrow(/has ended/);
    await expect(tx.stream(select(Row)).next()).rejects.toThrow(/has ended/);
    expect(tx.inTransaction).toBe(false);
    expect(await ids(engine)).toEqual([]);
    await engine.close();
  });

  it("does not commit what a sibling writes after the rollback", async () => {
    const engine = createEngine("sqlite://:memory:");
    await engine.session().raw(DDL).all();
    let sibling: Promise<number> | undefined;
    await expect(
      engine.transaction(async (tx) => {
        sibling = pause().then(() => add(tx, 2));
        sibling.catch(() => undefined);
        await add(tx, 1);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(sibling).rejects.toThrow(/has ended/);
    expect(await ids(engine)).toEqual([]);
    await engine.close();
  });

  it("falls back to autocommit through the session the block came from", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session.raw(DDL).all();
    let later: Promise<number> | undefined;
    await session.transaction(async () => {
      later = pause().then(() => {
        expect(session.inTransaction).toBe(false);
        return add(session, 1);
      });
    });
    await later;
    expect(await ids(engine)).toEqual([1]);
    await engine.close();
  });

  it("leaves the connection open when closed", async () => {
    const engine = createEngine("sqlite://:memory:");
    await engine.session().raw(DDL).all();
    await engine.transaction(async (tx) => {
      await add(tx, 1);
      await tx.close();
    });
    expect(await ids(engine)).toEqual([1]);
    await engine.close();
  });

  it("refuses to run on sync SQLite", () => {
    const engine = createSyncEngine("sqlite://:memory:");
    const session = engine.session();
    session.raw(DDL);
    let kept: SyncSession | undefined;
    session.transaction((tx) => {
      kept = tx;
    });
    const tx = kept as SyncSession;
    expect(() => tx.execute(insert(Row).values({ id: 1 }))).toThrow(TransactionError);
    expect(() => tx.transaction(() => 1)).toThrow(/has ended/);
    expect(() => [...tx.stream(select(Row))]).toThrow(/has ended/);
    session.execute(insert(Row).values({ id: 2 }));
    expect(session.execute(select(Row)).all()).toHaveLength(1);
    engine.close();
  });
});

describe("beginNested outside a transaction", () => {
  it("throws on async SQLite, leaving the connection usable", async () => {
    const path = join(dir, "nested.db");
    const engine = createEngine(`sqlite:///${path}`);
    const session = engine.session();
    await session.raw(DDL).all();
    const nested = session.beginNested(async (sp) => add(sp, 1));
    await expect(nested).rejects.toThrow(TransactionError);
    await expect(nested).rejects.toThrow(/open transaction/);
    await add(session, 2);
    await engine.close();

    const reopened = createEngine(`sqlite:///${path}`);
    expect(await ids(reopened)).toEqual([2]);
    await reopened.close();
  });

  it("throws on sync SQLite", () => {
    const engine = createSyncEngine("sqlite://:memory:");
    expect(() => engine.session().beginNested(() => 1)).toThrow(TransactionError);
    engine.close();
  });
});

describe("savepoints", () => {
  let sync: SyncEngine;
  let statements: string[];

  beforeEach(() => {
    statements = [];
    sync = createSyncEngine("sqlite://:memory:", {
      onQuery: ({ sql }) => statements.push(sql),
    });
    sync.session().raw(DDL);
  });

  afterEach(() => {
    sync.close();
  });

  it("are released after being rolled back", () => {
    statements.length = 0;
    sync.transaction((tx) => {
      expect(() =>
        tx.beginNested(() => {
          throw new Error("boom");
        }),
      ).toThrow("boom");
    });
    expect(statements).toEqual([
      "BEGIN",
      "SAVEPOINT qsp_1",
      "ROLLBACK TO SAVEPOINT qsp_1",
      "RELEASE SAVEPOINT qsp_1",
      "COMMIT",
    ]);
  });

  it("have distinct names while open and reuse them afterwards", () => {
    statements.length = 0;
    sync.transaction((tx) => {
      for (let i = 0; i < 100; i++) {
        tx.beginNested((sp) => sp.beginNested(() => i));
      }
    });
    expect(new Set(statements)).toEqual(
      new Set([
        "BEGIN",
        "SAVEPOINT qsp_1",
        "SAVEPOINT qsp_2",
        "RELEASE SAVEPOINT qsp_2",
        "RELEASE SAVEPOINT qsp_1",
        "COMMIT",
      ]),
    );
  });
});

describe("a sync transaction given an async function", () => {
  it("throws instead of committing the first half", () => {
    const engine = createSyncEngine("sqlite://:memory:");
    const session = engine.session();
    session.raw(DDL);
    expect(() =>
      session.transaction(async (tx) => {
        tx.execute(insert(Row).values({ id: 1 }));
        await pause(1);
        tx.execute(insert(Row).values({ id: 2 }));
      }),
    ).toThrow(/synchronous/);
    expect(session.execute(select(Row)).all()).toEqual([]);
    engine.close();
  });
});
