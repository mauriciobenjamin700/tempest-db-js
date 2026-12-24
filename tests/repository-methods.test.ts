import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  BaseRepository,
  InvalidCursor,
  Model,
  RecordNotFound,
  col,
  column,
  createEngine,
  getDialect,
  insert,
  sql,
  update,
  withSoftDelete,
  withTimestamps,
} from "../src/index.js";

class Item extends withSoftDelete(withTimestamps(Model)) {
  static override tablename = "items";
  id = column.integer().primaryKey();
  sku = column.varchar(40).notNull();
  qty = column.integer().notNull();
}

class Plain extends Model {
  static override tablename = "plains";
  id = column.integer().primaryKey();
  label = column.varchar(20).notNull();
}

class Composite extends Model {
  static override tablename = "composites";
  orderId = column.integer().primaryKey();
  lineNumber = column.integer().primaryKey();
}

const DDL = [
  `CREATE TABLE items (
    createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deletedAt TEXT,
    id INTEGER PRIMARY KEY,
    sku TEXT NOT NULL UNIQUE,
    qty INTEGER NOT NULL)`,
  "CREATE TABLE plains (id INTEGER PRIMARY KEY, label TEXT NOT NULL)",
  "CREATE TABLE composites (orderId INTEGER NOT NULL, lineNumber INTEGER NOT NULL, PRIMARY KEY (orderId, lineNumber))",
];

describe("BaseRepository — the methods that were missing", () => {
  let engine: AsyncEngine;
  let items: BaseRepository<typeof Item>;
  let plains: BaseRepository<typeof Plain>;
  const statements: { sql: string; params: readonly unknown[] }[] = [];

  beforeEach(async () => {
    statements.length = 0;
    engine = createEngine("sqlite://:memory:", {
      onQuery: (event) => {
        statements.push(event);
      },
    });
    for (const stmt of DDL) {
      // biome-ignore lint/suspicious/noExplicitAny: driver access for DDL in tests.
      await (engine as any).driver.execute(stmt, []);
    }
    items = new BaseRepository(Item, engine.session());
    plains = new BaseRepository(Plain, engine.session());
    await items.createMany([
      { id: 1, sku: "a", qty: 1 },
      { id: 2, sku: "b", qty: 2 },
      { id: 3, sku: "c", qty: 3 },
    ]);
  });

  it("existsExcluding ignores the row being edited", async () => {
    expect(await items.exists({ sku: "a" })).toBe(true);
    expect(await items.existsExcluding({ sku: "a" }, 1)).toBe(false);
    expect(await items.existsExcluding({ sku: "a" }, 2)).toBe(true);
  });

  it("bulkUpsert inserts and overwrites in one statement", async () => {
    const written = await items.bulkUpsert(
      [
        { id: 1, sku: "a", qty: 100 },
        { id: 9, sku: "z", qty: 9 },
      ],
      { conflictColumns: ["id"] },
    );
    expect(written.map((r) => r.qty).sort((a, b) => a - b)).toEqual([9, 100]);
    expect((await items.getById(1)).qty).toBe(100);
    expect(await items.count()).toBe(4);
  });

  it("bulkUpsert can restrict which columns are overwritten", async () => {
    await items.bulkUpsert([{ id: 1, sku: "a", qty: 500 }], {
      conflictColumns: ["id"],
      update: ["qty"],
    });
    expect((await items.getById(1)).qty).toBe(500);
  });

  it("bulkUpsert is a no-op for an empty list and rejects a missing target", async () => {
    expect(await items.bulkUpsert([], { conflictColumns: ["id"] })).toEqual([]);
    await expect(
      items.bulkUpsert([{ id: 5, sku: "e", qty: 1 }], { conflictColumns: [] }),
    ).rejects.toThrow(/at least one conflict column/);
  });

  it("softDelete and restore flip deletedAt", async () => {
    const deleted = await items.softDelete(1);
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    expect(await items.count()).toBe(3);

    const restored = await items.restore(1);
    expect(restored.deletedAt).toBeNull();
  });

  it("softDelete refuses a model without the column, and a missing row", async () => {
    await expect(plains.softDelete(1)).rejects.toThrow(/has no "deletedAt" column/);
    await expect(items.softDelete(999)).rejects.toThrow(RecordNotFound);
  });

  it("deleteBatch removes many keys and reports the count", async () => {
    expect(await items.deleteBatch([1, 2, 999])).toBe(2);
    expect(await items.count()).toBe(1);
    expect(await items.deleteBatch([])).toBe(0);
  });

  it("deleteBatch refuses a composite key instead of guessing", async () => {
    const composites = new BaseRepository(Composite, engine.session());
    await expect(composites.deleteBatch([1])).rejects.toThrow(
      /composite primary key.*single-column keys only/s,
    );
  });

  it("changesSince returns the delta, ordered oldest first, with a watermark", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const first = await items.changesSince({});
    expect(first.items.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(first.serverTime).toBeInstanceOf(Date);

    await items.update({ id: 2 }, { qty: 22 });

    const delta = await items.changesSince({ since: first.serverTime });
    expect(delta.items.map((r) => r.id)).toEqual([2]);
  });

  it("changesSince does not miss a row written in the same second as the pull", async () => {
    const first = await items.changesSince({});
    await items.create({ id: 4, sku: "d", qty: 4 });
    const delta = await items.changesSince({ since: first.serverTime });
    expect(delta.items.map((row) => row.id)).toContain(4);
  });

  it("changesSince walks rows whose instant is CURRENT_TIMESTAMP's text", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const page = await items.changesSince({ cursor, limit: 1 });
      seen.push(...page.items.map((row) => row.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([1, 2, 3]);
  });

  it("changesSince keeps the first page's serverTime to the last one", async () => {
    const first = await items.changesSince({ limit: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await items.changesSince({ limit: 5, cursor: first.nextCursor });
    expect(second.nextCursor).toBeNull();
    expect(second.serverTime).toEqual(first.serverTime);
  });

  it("changesSince still takes a cursor that carries no serverTime", async () => {
    const plain = await items.cursorPaginate({
      limit: 1,
      orderBy: "updatedAt",
      ascending: true,
    });
    const page = await items.changesSince({ cursor: plain.nextCursor });
    expect(page.items.map((row) => row.id)).toEqual([2, 3]);
    expect(Math.abs(page.serverTime.getTime() - Date.now())).toBeLessThan(5_000);
  });

  it("changesSince seeks an index on updatedAt instead of reading it whole", async () => {
    const session = engine.session();
    await session.raw("CREATE INDEX by_change ON items (updatedAt, id)").all();
    await items.changesSince({ since: new Date() });
    const { sql: text = "", params = [] } = statements.at(-1) ?? {};
    const plan = await session
      .raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
      .all();
    expect(plan.map((step) => step.detail).join()).toMatch(/SEARCH .*updatedAt>/);
  });

  it("changesSince takes its default for a limit that is not a number", async () => {
    await items.createMany(
      Array.from({ length: 60 }, (_, i) => ({ id: i + 10, sku: `s${i}`, qty: 0 })),
    );
    const page = await items.changesSince({ limit: Number.NaN });
    expect(page.items).toHaveLength(50);
  });

  it("changesSince refuses a cursor whose serverTime is not an instant", async () => {
    const { nextCursor } = await items.changesSince({ limit: 1 });
    const payload = JSON.parse(
      Buffer.from(nextCursor as string, "base64url").toString("utf8"),
    );
    const cursor = Buffer.from(JSON.stringify({ ...payload, s: "soon" })).toString(
      "base64url",
    );
    await expect(items.changesSince({ cursor })).rejects.toThrow(InvalidCursor);
  });

  it("changesSince includes soft-deleted rows as tombstones", async () => {
    const start = new Date(Date.now() - 60_000);
    await items.softDelete(3);
    const delta = await items.changesSince({ since: start });
    const tombstone = delta.items.find((r) => r.id === 3);
    expect(tombstone?.deletedAt).toBeInstanceOf(Date);
  });

  it("changesSince refuses a model with no updatedAt", async () => {
    await expect(plains.changesSince({})).rejects.toThrow(/has no "updatedAt" column/);
  });
});

describe("column names inside a written value", () => {
  class Renamed extends Model {
    static override tablename = "renamed";
    static override naming = "snake_case" as const;
    id = column.integer().primaryKey();
    lastSeen = column.integer().notNull();
    firstSeen = column.integer().notNull();
  }

  it("resolves sql.excluded and col() to the database name", () => {
    const upsert = insert(Renamed)
      .values({ id: 1, lastSeen: 1, firstSeen: 1 })
      .onConflictDoUpdate(["id"], { lastSeen: sql.excluded("lastSeen") });
    expect(getDialect("postgresql").compile(upsert.node).sql).toContain(
      'DO UPDATE SET "last_seen" = excluded."last_seen"',
    );
    const keep = insert(Renamed)
      .values({ id: 1, lastSeen: 1, firstSeen: 1 })
      .onConflictDoUpdate(["id"], { lastSeen: col("firstSeen") as never });
    const compiled = getDialect("postgresql").compile(keep.node);
    expect(compiled.sql).toContain('DO UPDATE SET "last_seen" = "renamed"."first_seen"');
    expect(compiled.params).toEqual([1, 1, 1]);
    const copy = update(Renamed)
      .set({ lastSeen: col("firstSeen") as never })
      .where({ id: 1 });
    expect(getDialect("postgresql").compile(copy.node).sql).toContain(
      'SET "last_seen" = "first_seen"',
    );
  });
});

describe("sql.excluded", () => {
  it("names the incoming row per dialect", () => {
    const builder = insert(Plain)
      .values({ id: 1, label: "a" })
      .onConflictDoUpdate(["id"], { label: sql.excluded("label") });
    const node = (builder as unknown as { node: never }).node;
    expect(getDialect("postgresql").compile(node).sql).toContain(
      'DO UPDATE SET "label" = excluded."label"',
    );
    expect(getDialect("sqlite").compile(node).sql).toContain(
      'DO UPDATE SET "label" = excluded."label"',
    );
    expect(getDialect("mysql").compile(node).sql).toContain("VALUES(label)");
  });
});
