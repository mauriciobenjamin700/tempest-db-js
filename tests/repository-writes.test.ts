/**
 * Batches, pages and keys that used to lose rows, on every database the package
 * focuses on. PostgreSQL runs when `TEST_DATABASE_URL` is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  type ModelClass,
  RecordNotFound,
  TenantScopedRepository,
  clearSignals,
  column,
  createEngine,
  onSignal,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class Member extends Model {
  static override tablename = "write_members";
  id = column.integer().primaryKey();
  tenantId = column.integer().notNull().default(1);
  email = column.text().unique();
  name = column.text();
  age = column.integer();
  role = column.text().default("user");
  status = column.text().notNull().default("open");
}

class Link extends Model {
  static override tablename = "write_links";
  left = column.integer().primaryKey();
  right = column.integer().primaryKey();
}

class Wide extends Model {
  static override tablename = "write_wides";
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

/** `count` ids, from 1. */
const ids = (count: number): number[] => Array.from({ length: count }, (_, i) => i + 1);

describe.each(targets)("repository writes on $name", ({ url, dialect }) => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;
  let members: BaseRepository<typeof Member>;
  const statements: string[] = [];
  const models: readonly ModelClass[] = [Member, Link, Wide];

  beforeAll(async () => {
    engine = createEngine(url, {
      onQuery: ({ sql }) => {
        statements.push(sql);
      },
    });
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
    members = new BaseRepository(Member, session);
  });

  beforeEach(async () => {
    clearSignals();
    for (const { tablename } of models)
      await driver.execute(`DELETE FROM ${tablename}`, []);
    statements.length = 0;
  });

  afterAll(async () => {
    clearSignals();
    for (const { tablename } of models) {
      await driver.execute(`DROP TABLE IF EXISTS ${tablename}`, []);
    }
    await engine.close();
  });

  describe("bulkUpsert", () => {
    const onId = { conflictColumns: ["id"] } as const;

    it("overwrites only what each row carries", async () => {
      await members.createMany([
        { id: 1, name: "ana", age: 30, role: "admin" },
        { id: 2, name: "beto", age: 40, role: "admin" },
      ]);
      const written = await members.bulkUpsert(
        [
          { id: 1, name: "Ana" },
          { id: 2, age: 41 },
          { id: 3, name: "Cris" },
        ],
        onId,
      );
      expect(written.map((row) => [row.id, row.name, row.age, row.role])).toEqual([
        [1, "Ana", 30, "admin"],
        [2, "beto", 41, "admin"],
        [3, "Cris", null, "user"],
      ]);
    });

    it("treats an undefined value as one the row does not carry", async () => {
      await members.create({ id: 1, name: "ana", age: 30 });
      const patch = { id: 1, name: undefined, age: 31 } as never;
      const [row] = await members.bulkUpsert([patch], onId);
      expect([row?.name, row?.age]).toEqual(["ana", 31]);
    });

    it("applies `update` to the rows that carry the column", async () => {
      await members.createMany([
        { id: 1, name: "ana", age: 30 },
        { id: 2, name: "beto", age: 40 },
      ]);
      await members.bulkUpsert(
        [
          { id: 1, name: "Ana", age: 31 },
          { id: 2, name: "Beto" },
        ],
        { ...onId, update: ["age"] },
      );
      expect((await members.list()).map((row) => [row.name, row.age]).sort()).toEqual([
        ["ana", 31],
        ["beto", 40],
      ]);
    });

    it("resets a column no row carries when `update` names it", async () => {
      await members.create({ id: 1, name: "ana", role: "admin" });
      const [row] = await members.bulkUpsert([{ id: 1, name: "Ana" }], {
        ...onId,
        update: ["role"],
      });
      expect([row?.name, row?.role]).toEqual(["ana", "user"]);
    });

    it("returns the stored row when there is nothing to overwrite", async () => {
      await members.create({ id: 1, name: "ana" });
      expect((await members.bulkUpsert([{ id: 1 }], onId))[0]?.name).toBe("ana");
      const links = new BaseRepository(Link, session);
      const both = { conflictColumns: ["left", "right"], update: [] } as const;
      await links.bulkUpsert([{ left: 1, right: 2 }], both);
      expect(await links.bulkUpsert([{ left: 1, right: 2 }], both)).toEqual([
        { left: 1, right: 2 },
      ]);
    });

    it("stores every group or none", async () => {
      await members.create({ id: 9, email: "taken" });
      await expect(
        members.bulkUpsert(
          [
            { id: 1, name: "a" },
            { id: 2, email: "taken" },
          ],
          onId,
        ),
      ).rejects.toThrow();
      expect(await members.count()).toBe(1);
    });

    it("splits a batch over the parameter limit", async () => {
      const rows = ids(25_000).map((id) => ({ id, name: "n", age: id }));
      const written = await members.bulkUpsert(rows, onId);
      expect(written.map((row) => row.id)).toEqual(ids(25_000));
      expect(statements.filter((text) => text.startsWith("INSERT"))).toHaveLength(3);
    });

    it("keeps the groups inside the tenant", async () => {
      await members.createMany([
        { id: 1, tenantId: 1, name: "mine", age: 1 },
        { id: 2, tenantId: 2, name: "theirs", age: 2 },
      ]);
      const mine = new TenantScopedRepository(Member, session, {
        column: "tenantId",
        id: 1,
      });
      const written = await mine.bulkUpsert(
        [
          { id: 1, age: 10 },
          { id: 2, name: "stolen" },
          { id: 3, name: "new" },
        ],
        onId,
      );
      expect(written.map((row) => [row.id, row.name, row.age])).toEqual([
        [1, "mine", 10],
        [3, "new", null],
      ]);
      expect((await members.getById(2)).name).toBe("theirs");
    });
  });

  it("createMany splits a batch, stores all of it or nothing, and signals each row", async () => {
    let signalled = 0;
    onSignal(Member, "postSave", () => {
      signalled += 1;
    });
    const rows = ids(25_000).map((id) => ({ id, name: "n", age: id }));
    const stored = await members.createMany(rows);
    expect(stored.map((row) => row.id)).toEqual(ids(25_000));
    expect(signalled).toBe(25_000);

    await driver.execute("DELETE FROM write_members", []);
    const broken = [...rows.slice(0, -1), { id: 1, name: "dup", age: 0 }];
    await expect(members.createMany(broken)).rejects.toThrow();
    expect(await members.count()).toBe(0);
  });

  it("deleteBatch splits a key list, in one transaction, inside the tenant", async () => {
    await members.createMany([
      { id: 1, tenantId: 1 },
      { id: 70_000, tenantId: 1 },
      { id: 2, tenantId: 2 },
    ]);
    const mine = new TenantScopedRepository(Member, session, {
      column: "tenantId",
      id: 1,
    });
    const gone: number[] = [];
    onSignal(Member, "postDelete", ({ row }) => {
      gone.push(row.id);
    });
    statements.length = 0;
    expect(await mine.deleteBatch(ids(70_000))).toBe(2);
    expect(gone).toEqual([1, 70_000]);
    expect(statements.filter((text) => text === "COMMIT")).toHaveLength(1);
    expect((await members.list()).map((row) => row.id)).toEqual([2]);
  });

  describe("paginate", () => {
    beforeEach(async () => {
      await members.createMany(ids(300).map((id) => ({ id })));
      statements.length = 0;
    });

    it.each([true, false, undefined])(
      "shows each row of a tie once, ascending=%s",
      async (ascending) => {
        for (const pageSize of [10, 30]) {
          const seen: number[] = [];
          for (let page = 1; page <= 300 / pageSize; page++) {
            const { items } = await members.paginate({
              page,
              pageSize,
              orderBy: "status",
              ...(ascending === undefined ? {} : { ascending }),
            });
            seen.push(...items.map((row) => row.id));
          }
          expect(seen).toEqual(ascending === false ? ids(300).reverse() : ids(300));
        }
      },
    );

    it("orders by the primary key when no column is given", async () => {
      await members.update({ id: 1 }, { name: "moved" });
      const { items } = await members.paginate({ pageSize: 2 });
      expect(items.map((row) => row.id)).toEqual([1, 2]);
    });

    it("leaves the key out when the column is unique and not null", async () => {
      await members.paginate({ orderBy: "id" });
      expect(statements[0]).toMatch(/ORDER BY "id" ASC LIMIT/);
      await members.paginate({ orderBy: "email" });
      expect(statements.at(-2)).toMatch(/ORDER BY "email" ASC, "id" ASC LIMIT/);
    });

    it.each([
      [{ page: Number.NaN, pageSize: Number.NaN }, 1, 20, 1],
      [{ page: Number.POSITIVE_INFINITY, pageSize: Number.POSITIVE_INFINITY }, 1, 20, 1],
      [{ page: 2.9, pageSize: 10.9 }, 2, 10, 11],
      [{ page: 0, pageSize: 0.5 }, 1, 1, 1],
      [{ page: -3, pageSize: -5 }, 1, 1, 1],
    ])("reads %o as whole numbers", async (asked, page, pageSize, firstId) => {
      const result = await members.paginate(asked);
      expect([result.page, result.pageSize]).toEqual([page, pageSize]);
      expect(result.items).toHaveLength(pageSize);
      expect(result.items[0]?.id).toBe(firstId);
    });

    it("answers an empty page far past the end", async () => {
      const result = await members.paginate({ page: 1e300, pageSize: 50 });
      expect([result.items.length, result.total]).toEqual([0, 300]);
    });

    it("falls back to the default cursor limit", async () => {
      const page = await members.cursorPaginate({ limit: Number.NaN });
      expect(page.items).toHaveLength(20);
    });
  });

  it("reports a missing bigInteger key as RecordNotFound", async () => {
    const wides = new BaseRepository(Wide, session);
    await expect(wides.getById(9n)).rejects.toThrow(RecordNotFound);
    await expect(wides.getById(9n)).rejects.toThrow(/not found for key \{"id":"9"\}/);
  });

  it("names the key, not the tenant's filter, when a row is missing", async () => {
    const mine = new TenantScopedRepository(Member, session, {
      column: "tenantId",
      id: 1,
    });
    await expect(mine.getById(9)).rejects.toThrow('not found for key {"id":9}');
  });
});
