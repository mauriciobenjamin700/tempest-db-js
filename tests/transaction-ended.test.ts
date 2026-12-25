/**
 * SQLite ends a transaction on its own for some errors: `ON CONFLICT ROLLBACK`, a
 * full disk, an I/O error. The connection is then back in autocommit, and whatever
 * the block runs next would be saved by itself.
 */
import { describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  NodeSqliteDriver,
  type SyncSession,
  TransactionError,
  createEngine,
  createSyncEngine,
} from "../src/index.js";

const DRIVERS = ["node:sqlite", "better-sqlite3"] as const;
const DDL = "CREATE TABLE marks (id INTEGER PRIMARY KEY)";
const ENDS_IT = "INSERT OR ROLLBACK INTO marks (id) VALUES (1)";

/** What a promise rejected with. */
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** The error, checked to say that the database ended the transaction. */
function expectEnded(error: unknown): void {
  expect(error).toBeInstanceOf(TransactionError);
  expect((error as Error).message).toMatch(/already ended this transaction/);
  expect(((error as Error).cause as Error).message).toMatch(/UNIQUE/);
}

describe.each(DRIVERS)("a transaction SQLite ended by itself (%s)", (driver) => {
  async function open(): Promise<AsyncEngine> {
    const engine = createEngine("sqlite://:memory:", { driver });
    await engine.session().raw(DDL).all();
    return engine;
  }

  async function ids(engine: AsyncEngine): Promise<unknown[]> {
    const rows = await engine.session().raw("SELECT id FROM marks ORDER BY id").all();
    return rows.map((row) => row.id);
  }

  const add = (session: AsyncSession, id: number): Promise<unknown> =>
    session.raw(`INSERT INTO marks (id) VALUES (${id})`).all();

  it("takes no more statements and is not reported as committed", async () => {
    await using engine = await open();
    let next: unknown;
    let other: unknown;
    const whole = engine.transaction(async (tx) => {
      await add(tx, 1);
      await expect(tx.raw(ENDS_IT).all()).rejects.toThrow(/UNIQUE/);
      next = await rejection(add(tx, 2));
      other = await rejection(add(engine.session(), 3));
    });
    expectEnded(await rejection(whole));
    expectEnded(next);
    expectEnded(other);
    expect(await ids(engine)).toEqual([]);
    await engine.transaction((tx) => add(tx, 4));
    expect(await ids(engine)).toEqual([4]);
  });

  it("refuses what was sent together with the statement that failed", async () => {
    await using engine = await open();
    const whole = engine.transaction(async (tx) => {
      await add(tx, 1);
      await Promise.allSettled([tx.raw(ENDS_IT).all(), add(tx, 2)]);
    });
    expectEnded(await rejection(whole));
    expect(await ids(engine)).toEqual([]);
  });

  it("is over even when it happens inside of a savepoint", async () => {
    await using engine = await open();
    const whole = engine.transaction(async (tx) => {
      await add(tx, 1);
      await expect(tx.beginNested((sp) => sp.raw(ENDS_IT).all())).rejects.toThrow(
        /UNIQUE/,
      );
      expectEnded(await rejection(add(tx, 2)));
    });
    expectEnded(await rejection(whole));
    expect(await ids(engine)).toEqual([]);
  });

  it("goes on after a failure that ended nothing", async () => {
    await using engine = await open();
    await engine.transaction(async (tx) => {
      await add(tx, 1);
      await expect(add(tx, 1)).rejects.toThrow(/UNIQUE/);
      await add(tx, 2);
    });
    expect(await ids(engine)).toEqual([1, 2]);
  });

  it("behaves the same on a sync session", () => {
    using engine = createSyncEngine("sqlite://:memory:", { driver });
    const session = engine.session();
    session.raw(DDL);
    const attempt = (work: () => unknown): unknown => {
      try {
        work();
        return undefined;
      } catch (error) {
        return error;
      }
    };
    const whole = (body: (tx: SyncSession) => void): unknown =>
      attempt(() => session.transaction(body));
    const first = whole((tx) => {
      tx.raw("INSERT INTO marks (id) VALUES (1)");
      expect(() => tx.raw(ENDS_IT)).toThrow(/UNIQUE/);
      expectEnded(attempt(() => tx.raw("INSERT INTO marks (id) VALUES (2)")));
      expectEnded(attempt(() => session.raw("INSERT INTO marks (id) VALUES (3)")));
    });
    expectEnded(first);
    const second = whole((tx) => {
      tx.raw("INSERT INTO marks (id) VALUES (1)");
      expect(() => tx.beginNested((sp) => sp.raw(ENDS_IT))).toThrow(/UNIQUE/);
    });
    expectEnded(second);
    expect(session.raw("SELECT id FROM marks").all()).toEqual([]);
  });
});

it("tells it on a Node whose node:sqlite does not say it", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const older = new Proxy(database, {
    get(target, name) {
      if (name === "isTransaction") return undefined;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const driver = new NodeSqliteDriver(older);
  expect(driver.inTransaction()).toBe(false);
  driver.execute("BEGIN", []);
  expect(driver.inTransaction()).toBe(true);
  driver.execute("ROLLBACK", []);
  expect(driver.inTransaction()).toBe(false);
  driver.close();
});
