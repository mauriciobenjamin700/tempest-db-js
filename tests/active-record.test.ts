import { beforeEach, describe, expect, it } from "vitest";
import {
  ActiveRecord,
  type AsyncDriver,
  type AsyncSession,
  BaseRepository,
  Model,
  activeRecord,
  column,
  createEngine,
  sql,
  withTimestamps,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  age = column.integer().notNull();
  createdAt = column.datetime().notNull().default(sql.now());
}

const DDL = `CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  age INTEGER NOT NULL,
  createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

describe("active-record (opt-in) over async SQLite", () => {
  let session: AsyncSession;

  beforeEach(async () => {
    const engine = createEngine("sqlite://:memory:");
    // biome-ignore lint/suspicious/noExplicitAny: driver access for DDL in tests.
    await (engine as any).driver.execute(DDL, []);
    session = engine.session();
  });

  it("create + save persists and refreshes data (PK filled by RETURNING)", async () => {
    const users = activeRecord(User, session);
    const u = users.create({ id: 1, name: "Ana", age: 30 });
    await u.save();
    expect(u.data.id).toBe(1);
    expect(u.data.name).toBe("Ana");
    const again = await users.get(1);
    expect(again?.data.name).toBe("Ana");
  });

  it("update writes and merges into data", async () => {
    const users = activeRecord(User, session);
    const u = users.create({ id: 1, name: "Ana", age: 30 });
    await u.save();
    await u.update({ age: 31 });
    expect(u.data.age).toBe(31);
    const reloaded = await users.get(1);
    expect(reloaded?.data.age).toBe(31);
  });

  it("save upserts on primary-key conflict", async () => {
    const users = activeRecord(User, session);
    await users.create({ id: 1, name: "Ana", age: 30 }).save();
    // Second save with same PK overwrites (DO UPDATE).
    const u2 = users.create({ id: 1, name: "Ana II", age: 40 });
    await u2.save();
    const fetched = await users.get(1);
    expect(fetched?.data.name).toBe("Ana II");
    expect(fetched?.data.age).toBe(40);
  });

  it("delete removes the row", async () => {
    const users = activeRecord(User, session);
    const u = users.create({ id: 1, name: "Ana", age: 30 });
    await u.save();
    expect(await u.delete()).toBe(1);
    expect(await users.get(1)).toBeNull();
  });

  it("reload refreshes data from the database", async () => {
    const users = activeRecord(User, session);
    const u = users.create({ id: 1, name: "Ana", age: 30 });
    await u.save();
    // Change it through a separate wrapper, then reload the first.
    await users.wrap({ ...u.data }).update({ age: 99 });
    await u.reload();
    expect(u.data.age).toBe(99);
  });

  it("wrap returns an ActiveRecord instance", async () => {
    const users = activeRecord(User, session);
    const u = users.create({ id: 1, name: "Ana", age: 30 });
    await u.save();
    const wrapped = users.wrap(u.data);
    expect(wrapped).toBeInstanceOf(ActiveRecord);
    expect(wrapped.data.id).toBe(1);
  });

  it("get returns null for a missing id", async () => {
    const users = activeRecord(User, session);
    expect(await users.get(404)).toBeNull();
  });
});

class Account extends withTimestamps(Model) {
  static override tablename = "accounts";
  id = column.integer().primaryKey();
  email = column.text().unique();
  visits = column.integer().notNull().default(0);
}

class Tag extends Model {
  static override tablename = "tags";
  id = column.integer().primaryKey();
}

describe("active-record — what reaches the database is what `data` holds", () => {
  const loaded = new Date("2020-01-01T00:00:00.000Z");
  let session: AsyncSession;
  let accounts: BaseRepository<typeof Account>;

  beforeEach(async () => {
    const engine = createEngine("sqlite://:memory:");
    const { driver } = engine as unknown as { driver: AsyncDriver };
    for (const model of [Account, Tag]) {
      for (const stmt of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        "sqlite",
      )) {
        await driver.execute(stmt, []);
      }
    }
    session = engine.session();
    accounts = new BaseRepository(Account, session);
    await accounts.createMany([
      { id: 1, email: "ana@x", visits: 1, updatedAt: loaded },
      { id: 2, email: "beto@x", visits: 1, updatedAt: loaded },
    ]);
  });

  it("update rejects when the database refuses it, and leaves data alone", async () => {
    const ana = await activeRecord(Account, session).get(1);
    await expect(ana?.update({ email: "beto@x" })).rejects.toThrow(/UNIQUE/);
    expect(ana?.data.email).toBe("ana@x");
  });

  it("update holds the stored value of an expression, and of an onUpdate column", async () => {
    const ana = await activeRecord(Account, session).get(1);
    await ana?.update({ visits: sql.raw("visits + 1") as never });
    expect(ana?.data.visits).toBe(2);
    expect(ana?.data).toEqual(await accounts.getById(1));
    expect(ana?.data.updatedAt.getTime()).toBeGreaterThan(loaded.getTime());
  });

  it("update keeps an edit that was not saved yet", async () => {
    const ana = await activeRecord(Account, session).get(1);
    if (!ana) throw new Error("missing fixture");
    ana.data.email = "draft@x";
    await ana.update({ visits: 5 });
    expect(ana.data).toMatchObject({ email: "draft@x", visits: 5 });
  });

  it("update follows a new primary key", async () => {
    const ana = await activeRecord(Account, session).get(1);
    await ana?.update({ id: 7 });
    expect(ana?.data.id).toBe(7);
    expect((await accounts.list()).map((row) => row.id).sort()).toEqual([2, 7]);
  });

  it("update throws when the row is gone, like reload", async () => {
    const ana = await activeRecord(Account, session).get(1);
    await accounts.delete({ id: 1 });
    await expect(ana?.update({ visits: 9 })).rejects.toThrow(/not found on update/);
    expect(ana?.data.visits).toBe(1);
  });

  it("save does not write back the updatedAt it was loaded with", async () => {
    const ana = await activeRecord(Account, session).get(1);
    if (!ana) throw new Error("missing fixture");
    const newer = new Date("2024-05-05T00:00:00.000Z");
    await accounts.update({ id: 1 }, { updatedAt: newer });
    ana.data.visits = 3;
    await ana.save();
    expect(ana.data.updatedAt.getTime()).toBeGreaterThanOrEqual(newer.getTime());
    expect((await accounts.getById(1)).visits).toBe(3);
  });

  it("save writes an updatedAt the caller chose", async () => {
    const chosen = new Date("2021-01-01T00:00:00.000Z");
    const ana = await activeRecord(Account, session).get(1);
    if (!ana) throw new Error("missing fixture");
    ana.data.updatedAt = chosen;
    await ana.save();
    expect((await accounts.getById(1)).updatedAt).toEqual(chosen);

    const created = activeRecord(Account, session).create({ id: 2, updatedAt: chosen });
    await created.save();
    expect((await accounts.getById(2)).updatedAt).toEqual(chosen);
  });

  it("save works twice on a model that is only a key", async () => {
    const tag = activeRecord(Tag, session).create({ id: 1 });
    await tag.save();
    await tag.save();
    expect(tag.data).toEqual({ id: 1 });
  });
});
