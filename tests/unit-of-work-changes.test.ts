/**
 * What the unit of work notices, on every database the package focuses on.
 * PostgreSQL runs when `TEST_DATABASE_URL` is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  type ModelClass,
  clearSignals,
  column,
  createEngine,
  customType,
  onSignal,
  sql,
  withTimestamps,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

/** Money whose amount no `JSON.stringify` can see. */
class Money {
  readonly #cents: bigint;
  constructor(cents: bigint) {
    this.#cents = cents;
  }
  get cents(): bigint {
    return this.#cents;
  }
}

const money = customType<Money, bigint>({
  base: () => column.bigInteger(),
  toDb: (value) => value.cents,
  fromDb: (cents) => new Money(cents),
});

class Doc extends withTimestamps(Model) {
  static override tablename = "uow_docs";
  id = column.integer().primaryKey();
  title = column.text().notNull();
  meta = column.json<{ tags: string[] }>();
  seenAt = column.datetime();
  price = money();
  ratio = column.double();
  bytes = column.blob();
  views = column.integer().notNull().default(7);
}

class Ledger extends Model {
  static override tablename = "uow_ledgers";
  id = column.bigInteger().primaryKey();
  note = column.text();
}

const targets = [
  { name: "SQLite", url: "sqlite://:memory:", dialect: "sqlite" as const },
  ...(process.env.TEST_DATABASE_URL
    ? [
        {
          name: "PostgreSQL",
          url: process.env.TEST_DATABASE_URL,
          dialect: "postgresql" as const,
        },
      ]
    : []),
];

const nothing = { inserted: 0, updated: 0, deleted: 0 };

describe.each(targets)("what a flush writes on $name", ({ url, dialect }) => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;
  let docs: BaseRepository<typeof Doc>;
  const models: readonly ModelClass[] = [Doc, Ledger];

  beforeAll(async () => {
    engine = createEngine(url);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    for (const model of models) {
      await driver.execute(`DROP TABLE IF EXISTS ${model.tablename}`, []);
      for (const stmt of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        dialect,
      )) {
        await driver.execute(stmt, []);
      }
    }
    session = engine.session();
    docs = new BaseRepository(Doc, session);
  });

  beforeEach(async () => {
    clearSignals();
    for (const { tablename } of models)
      await driver.execute(`DELETE FROM ${tablename}`, []);
    await docs.create({
      id: 1,
      title: "one",
      meta: { tags: ["a"] },
      seenAt: new Date(0),
      price: new Money(100n),
      ratio: 1,
      bytes: new Uint8Array([1, 2]),
    });
  });

  afterAll(async () => {
    clearSignals();
    for (const { tablename } of models) {
      await driver.execute(`DROP TABLE IF EXISTS ${tablename}`, []);
    }
    await engine.close();
  });

  /** Load the document of the fixture. */
  const load = async (uow: ReturnType<AsyncSession["unitOfWork"]>, id = 1) => {
    const doc = await uow.get(Doc, id);
    if (!doc) throw new Error("missing fixture");
    return doc;
  };

  it("writes nothing for a row nobody touched", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.meta = { tags: ["a"] };
    doc.seenAt = new Date(0);
    doc.price = new Money(100n);
    doc.bytes = new Uint8Array([1, 2]);
    expect(await uow.flush()).toEqual(nothing);
  });

  it("notices a value changed in place", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.meta?.tags.push("b");
    doc.seenAt?.setTime(5_000);
    if (doc.bytes) doc.bytes[0] = 9;
    expect((await uow.flush()).updated).toBe(1);
    const stored = await docs.getById(1);
    expect(stored.meta).toEqual({ tags: ["a", "b"] });
    expect(stored.seenAt).toEqual(new Date(5_000));
    expect([...(stored.bytes ?? [])]).toEqual([9, 2]);
    expect(await uow.flush()).toEqual(nothing);
  });

  it("compares a custom type by what it stores", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.price = new Money(999n);
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).price?.cents).toBe(999n);
  });

  it("tells NaN, the infinities and null apart", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.ratio = Number.POSITIVE_INFINITY;
    expect((await uow.flush()).updated).toBe(1);
    expect(await uow.flush()).toEqual(nothing);
    doc.ratio = Number.NEGATIVE_INFINITY;
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).ratio).toBe(Number.NEGATIVE_INFINITY);
    doc.ratio = Number.NaN;
    expect((await uow.flush()).updated).toBe(1);
    expect(await uow.flush()).toEqual(nothing);
    doc.ratio = 2;
    await uow.flush();
    doc.ratio = null;
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).ratio).toBeNull();
  });

  it("writes null for a property set to undefined", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.ratio = undefined as never;
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).ratio).toBeNull();
  });

  it("returns one object from two loads running together", async () => {
    const uow = session.unitOfWork();
    const [first, second] = await Promise.all([load(uow), load(uow)]);
    expect(first).toBe(second);
    first.title = "changed";
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).title).toBe("changed");
  });

  it("does not bring back a row removed while it was loading", async () => {
    const row = await docs.getById(1);
    const uow = session.unitOfWork();
    const loading = uow.get(Doc, 1);
    uow.remove(Doc, row);
    expect(await loading).toBeNull();
    expect((await uow.flush()).deleted).toBe(1);
  });

  it("keeps a change made while the flush was running for the next one", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.title = "first";
    const running = uow.flush();
    doc.title = "second";
    await running;
    expect((await docs.getById(1)).title).toBe("first");
    expect(doc.title).toBe("second");
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(1)).title).toBe("second");
  });

  it("refuses a second flush while one is running", async () => {
    const uow = session.unitOfWork();
    (await load(uow)).title = "first";
    const running = uow.flush();
    await expect(uow.flush()).rejects.toThrow(/already running/);
    expect((await running).updated).toBe(1);
  });

  it("fills an inserted row with what the database stored", async () => {
    const uow = session.unitOfWork();
    const price = new Money(5n);
    const doc = uow.add(Doc, { id: 2, title: "two", price });
    await uow.flush();
    expect(doc.views).toBe(7);
    expect(doc.meta).toBeNull();
    expect(doc.createdAt).toBeInstanceOf(Date);
    expect(doc.price).toBe(price);
    expect(await uow.get(Doc, 2)).toBe(doc);
    expect(await uow.flush()).toEqual(nothing);
  });

  it("keeps an edit made to a new row while it was being inserted", async () => {
    const uow = session.unitOfWork();
    const doc = uow.add(Doc, { id: 2, title: "two" });
    const running = uow.flush();
    doc.title = "renamed";
    doc.views = 1;
    await running;
    expect(await uow.flush()).toEqual({ ...nothing, updated: 1 });
    expect(await docs.getById(2)).toMatchObject({ title: "renamed", views: 1 });
  });

  it("sees what a preSave handler put into a new row", async () => {
    onSignal(Doc, "preSave", ({ row }) => {
      row.title = row.title.toUpperCase();
    });
    const uow = session.unitOfWork();
    const doc = uow.add(Doc, { id: 2, title: "two" });
    await uow.flush();
    expect(doc.title).toBe("TWO");
  });

  it("reads back a SQL expression, and the updatedAt an update refreshed", async () => {
    const old = new Date("2020-01-01T00:00:00.000Z");
    await docs.update({ id: 1 }, { updatedAt: old });
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.views = sql.raw("views + 1") as never;
    expect((await uow.flush()).updated).toBe(1);
    expect(doc.views).toBe(8);
    expect(doc.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(await uow.flush()).toEqual(nothing);
  });

  it("moves a row to its new primary key", async () => {
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.id = 5;
    doc.title = "moved";
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.list()).map((row) => [row.id, row.title])).toEqual([[5, "moved"]]);
    expect(await uow.get(Doc, 5)).toBe(doc);
    expect(await uow.get(Doc, 1)).toBeNull();
    doc.title = "again";
    expect((await uow.flush()).updated).toBe(1);
    expect((await docs.getById(5)).title).toBe("again");
  });

  it("removes a row by the key it was loaded with", async () => {
    await docs.create({ id: 2, title: "bystander" });
    const uow = session.unitOfWork();
    const doc = await load(uow);
    doc.id = 2;
    uow.remove(Doc, doc);
    expect(await uow.flush()).toEqual({ ...nothing, deleted: 1 });
    expect((await docs.list()).map((row) => row.id)).toEqual([2]);
  });

  it("deletes a new row that was removed while it was being inserted", async () => {
    const uow = session.unitOfWork();
    const doc = uow.add(Doc, { id: 2, title: "two" });
    const running = uow.flush();
    uow.remove(Doc, doc);
    expect((await running).inserted).toBe(1);
    expect(await uow.get(Doc, 2)).toBeNull();
    expect(await uow.flush()).toEqual({ ...nothing, deleted: 1 });
    expect(await docs.getByIdOrNull(2)).toBeNull();
  });

  it("forgets a new row removed during an insert that failed", async () => {
    const uow = session.unitOfWork();
    const doc = uow.add(Doc, { id: 2, title: null as never });
    const running = uow.flush();
    uow.remove(Doc, doc);
    await expect(running).rejects.toThrow();
    expect(uow.size).toBe(0);
    expect(await uow.flush()).toEqual(nothing);
  });

  it("emits nothing for a row added and removed while a flush was running", async () => {
    await docs.create({ id: 2, title: "bystander" });
    const uow = session.unitOfWork();
    (await load(uow)).title = "changed";
    const running = uow.flush();
    uow.remove(Doc, uow.add(Doc, { id: 2, title: "never" }));
    await running;
    expect(await uow.flush()).toEqual(nothing);
    expect((await docs.getById(2)).title).toBe("bystander");
  });

  it("keeps the removal a dropped replacement stood for, after a failed flush", async () => {
    const uow = session.unitOfWork();
    uow.remove(Doc, await load(uow));
    const next = uow.add(Doc, { id: 1, title: null as never });
    const running = uow.flush();
    uow.remove(Doc, next);
    await expect(running).rejects.toThrow();
    expect(await uow.flush()).toEqual({ ...nothing, deleted: 1 });
    expect(await docs.count()).toBe(0);
  });

  it("inserts a row added while the old one under its key was being deleted", async () => {
    const uow = session.unitOfWork();
    uow.remove(Doc, await load(uow));
    const running = uow.flush();
    const again = uow.add(Doc, { id: 1, title: "again" });
    expect((await running).deleted).toBe(1);
    expect(await uow.get(Doc, 1)).toBe(again);
    expect(await uow.flush()).toEqual({ ...nothing, inserted: 1 });
    expect((await docs.getById(1)).title).toBe("again");
  });

  it("replaces a removed row by a new one under the same key", async () => {
    const uow = session.unitOfWork();
    uow.remove(Doc, await load(uow));
    const next = uow.add(Doc, { id: 1, title: "replacement" });
    expect(await uow.flush()).toEqual({ ...nothing, inserted: 1, deleted: 1 });
    expect((await docs.getById(1)).title).toBe("replacement");

    uow.remove(Doc, next);
    const dropped = uow.add(Doc, { id: 1, title: "dropped" });
    uow.remove(Doc, dropped);
    expect(await uow.flush()).toEqual({ ...nothing, deleted: 1 });
    expect(await docs.count()).toBe(0);
  });

  it("works with a bigInteger key, given as a number too", async () => {
    const uow = session.unitOfWork();
    const ledger = uow.add(Ledger, { id: 3n, note: "a" });
    await uow.flush();
    expect(await uow.get(Ledger, 3n)).toBe(ledger);
    expect(await uow.get(Ledger, 3)).toBe(ledger);
    ledger.note = "b";
    expect((await uow.flush()).updated).toBe(1);
    uow.remove(Ledger, ledger);
    expect((await uow.flush()).deleted).toBe(1);
  });
});
