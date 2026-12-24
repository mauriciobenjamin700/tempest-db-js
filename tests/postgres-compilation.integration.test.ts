/**
 * PostgreSQL integration for SQL compilation — statements whose text is only proven
 * right by the server that has to parse it, resolve its names and type its parameters.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own tables so it can run in parallel with the
 * other integration files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  Model,
  caseWhen,
  col,
  column,
  count,
  createEngine,
  cte,
  cteRecursive,
  customType,
  del,
  escapeLike,
  exists,
  fn,
  insert,
  join,
  max,
  select,
  sql,
  sum,
  union,
  unionAll,
  update,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

/** Domain cents, stored ten times as large, so a conversion that is missed shows. */
const money = customType<{ cents: number }, number>({
  base: () => column.integer(),
  toDb: (value) => value.cents * 10,
  fromDb: (value) => ({ cents: value / 10 }),
});

const cents = (value: number): { cents: number } => ({ cents: value });

class Account extends Model {
  static override tablename = "compile_accounts";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  ownerName = column.text().notNull();
  openBalance = money().notNull();
  hits = column.integer().notNull();
}

class Entry extends Model {
  static override tablename = "compile_entries";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  accountId = column.integer().notNull();
  entryAmount = money().notNull();
  createdAt = column.timestamp().notNull();
}

class Defaults extends Model {
  static override tablename = "compile_defaults";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey().identity();
  label = column.text().notNull().default("none");
  amount = money();
  touchedAt = column.timestamp().onUpdate(sql.now());
}

const MODELS = [Account, Entry, Defaults];

describe.skipIf(!url)("PostgreSQL — SQL compilation", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;

  const drop = async (): Promise<void> => {
    for (const model of MODELS) {
      await driver.execute(`DROP TABLE IF EXISTS "${model.tablename}" CASCADE`, []);
    }
  };

  beforeAll(async () => {
    engine = createEngine(url as string);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    session = engine.session();
    await drop();
    for (const model of MODELS) {
      for (const stmt of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        "postgresql",
      )) {
        await driver.execute(stmt, []);
      }
    }
  });

  beforeEach(async () => {
    for (const model of MODELS) {
      await session.execute(del(model).unguarded()).rowsAffected();
    }
    await session
      .execute(
        insert(Account).values([
          { id: 1, ownerName: "ana", openBalance: cents(5), hits: 1 },
          { id: 2, ownerName: "bia", openBalance: cents(9), hits: 2 },
        ]),
      )
      .rowsAffected();
    await session
      .execute(
        insert(Entry).values([
          { id: 1, accountId: 1, entryAmount: cents(5), createdAt: new Date(1000) },
          { id: 2, accountId: 1, entryAmount: cents(7), createdAt: new Date(2000) },
          { id: 3, accountId: 2, entryAmount: cents(9), createdAt: new Date(3000) },
        ]),
      )
      .rowsAffected();
  });

  afterAll(async () => {
    await drop();
    await engine.close();
  });

  describe("names, codecs and fragments", () => {
    it("reaches a renamed, converted column of the outer table", async () => {
      const rows = await session
        .execute(
          select(Account, ["id"])
            .where(
              exists(
                select(Entry).where({
                  accountId: col("compile_accounts.id") as never,
                  entryAmount: col("compile_accounts.openBalance") as never,
                }),
              ),
            )
            .where(col("openBalance").eq(cents(9))),
        )
        .all();
      expect(rows).toEqual([{ id: 2 }]);
    });

    it("filters groups by a converted value", async () => {
      const rows = await session
        .execute(
          select(Entry)
            .aggregate(["accountId"], {
              top: max("entryAmount"),
              n: count().filter({ entryAmount: { gt: cents(4) } as never }),
            })
            .having({ top: cents(7), n: { gte: 1, lt: 3 } }),
        )
        .all();
      expect(rows).toEqual([{ accountId: 1, top: cents(7), n: 2 }]);
    });

    it("compares with a fragment", async () => {
      const rows = await session
        .execute(
          select(Entry, ["id"]).where({
            createdAt: { lt: sql.now(), gt: sql.expr`to_timestamp(${2})` },
          }),
        )
        .all();
      expect(rows).toEqual([{ id: 3 }]);
    });

    it("tells the stored row from the incoming one in an upsert", async () => {
      const upsert = (hits: number, open: number) =>
        insert(Account)
          .values({ id: 1, ownerName: "new", openBalance: cents(open), hits })
          .onConflictDoUpdate(
            ["id"],
            { hits: sql.expr`${col("hits")} + ${sql.excluded("hits")}` },
            {
              updateWhere: {
                openBalance: { gt: sql.excluded("openBalance") } as never,
              },
            },
          );
      expect(await session.execute(upsert(10, 4)).rowsAffected()).toBe(1);
      expect(await session.execute(upsert(100, 6)).rowsAffected()).toBe(0);
      const row = await session
        .execute(select(Account, ["hits", "ownerName"]).where({ id: 1 }))
        .one();
      expect(row).toEqual({ hits: 11, ownerName: "ana" });
    });

    it("joins a second table into an update and a delete", async () => {
      const updated = await session
        .execute(
          update(Entry)
            .set({ entryAmount: col("acc.openBalance") })
            .from(Account, "acc")
            .where({ accountId: col("acc.id") as never, id: { gt: 1 } })
            .where({ "acc.ownerName": "ana" } as never),
        )
        .rowsAffected();
      expect(updated).toBe(1);
      const removed = await session
        .execute(
          del(Entry)
            .using(Account, "acc")
            .where({ accountId: col("acc.id") as never })
            .where({ "acc.openBalance": cents(5) } as never),
        )
        .rowsAffected();
      expect(removed).toBe(2);
    });
  });

  describe("projection", () => {
    it("combines branches by name, each with its own order, limit and CTE", async () => {
      const late = cte(
        "late",
        Entry,
        select(Entry).where({ createdAt: { gte: new Date(2000) } }),
      );
      const query = union(
        late.select(["id", "accountId"]).orderBy("createdAt").limit(1),
        select(Entry, ["accountId", "id"]).orderBy("id").limit(1),
        late.select(["accountId", "id"]).where({ id: 3 }),
      ).orderBy("accountId", "desc");
      const rows = await session.execute(query.orderBy("id")).all();
      expect(rows).toEqual([
        { id: 3, accountId: 2 },
        { id: 1, accountId: 1 },
        { id: 2, accountId: 1 },
      ]);
    });

    it("types the aggregates of a combined query", async () => {
      const perAccount = select(Entry).aggregate(["accountId"], {
        n: count(),
        top: max("entryAmount"),
      });
      const rows = await session
        .execute(union(perAccount, perAccount).orderBy("accountId"))
        .all();
      expect(rows).toEqual([
        { accountId: 1, n: 2, top: cents(7) },
        { accountId: 2, n: 1, top: cents(9) },
      ]);
    });

    it("reads a picked join like its table, also inside a recursive CTE", async () => {
      const chain = cteRecursive("chain", Entry, (self) =>
        unionAll(
          select(Entry).where({ id: 1 }),
          join(Entry, "e")
            .innerJoin(self, "c", { "e.accountId": "c.accountId" })
            .where(col("e.id").gt(col("c.id")))
            .pick("e"),
        ),
      );
      const rows = await session.execute(chain.select().orderBy("id")).all();
      expect(rows).toEqual([
        { id: 1, accountId: 1, entryAmount: cents(5), createdAt: new Date(1000) },
        { id: 2, accountId: 1, entryAmount: cents(7), createdAt: new Date(2000) },
      ]);
    });

    it("narrows a grouped query to one column", async () => {
      const busiest = select(Entry)
        .aggregate(["accountId"], { n: count().filter({ id: { gt: 0 } }) })
        .orderBy("n", "desc")
        .limit(1)
        .asSubquery("accountId");
      const rows = await session
        .execute(select(Account, ["id"]).where({ id: { in: busiest } }))
        .all();
      expect(rows).toEqual([{ id: 1 }]);
    });
  });

  describe("dialect forms", () => {
    it("types the numbers of a CASE with no column in it", async () => {
      const first = caseWhen([[{ id: 1 }, 1]], 0);
      const row = await session
        .execute(select(Entry).aggregate([], { ones: sum(first) }))
        .one();
      expect(row).toEqual({ ones: 1 });
      const rows = await session
        .execute(
          select(Entry, ["id"])
            .compute({
              first,
              half: caseWhen([[{ id: 1 }, 0.5]], 2),
              total: caseWhen([[{ id: 1 }, col("accountId")]], 0),
              label: caseWhen([[{ id: 1 }, "x"]], "y"),
              one: val(1),
            })
            .orderBy("id")
            .limit(2),
        )
        .all();
      expect(rows).toEqual([
        { id: 1, first: 1, half: 0.5, total: 1, label: "x", one: 1 },
        { id: 2, first: 0, half: 2, total: 0, label: "y", one: 1 },
      ]);
    });

    it("escapes a wildcard in like and ilike", async () => {
      const text = sql.raw("'50% off'");
      const matching = (pattern: string) =>
        session.execute(select(Entry, ["id"]).where(fn.lower(text).ilike(pattern))).all();
      expect(await matching(`${escapeLike("50%")}%`)).toHaveLength(3);
      expect(await matching(`${escapeLike("5_")}%`)).toHaveLength(0);
    });
  });

  describe("writes", () => {
    it("returns the written row, not the one of the second table", async () => {
      const query = update(Entry)
        .set({ entryAmount: cents(1) })
        .from(Account, "acc")
        .where({ accountId: col("acc.id") as never, id: 3 });
      expect(await session.execute(query.returning()).all()).toEqual([
        { id: 3, accountId: 2, entryAmount: cents(1), createdAt: new Date(3000) },
      ]);
      expect(await session.execute(query.returning(["id"])).all()).toEqual([{ id: 3 }]);
    });

    it("converts and refreshes in the patch of an upsert", async () => {
      const query = insert(Defaults)
        .values({ id: 1, amount: cents(1) })
        .onConflictDoUpdate(["id"], { amount: cents(2), label: undefined as never });
      await session.execute(query).rowsAffected();
      await session.execute(query).rowsAffected();
      const row = await session.execute(select(Defaults)).one();
      expect(row).toMatchObject({ id: 1, amount: cents(2), label: "none" });
      expect(row.touchedAt).toBeInstanceOf(Date);
    });

    it("inserts a row of defaults", async () => {
      const row = await session
        .execute(
          insert(Defaults)
            .values({ id: undefined as never })
            .returning(),
        )
        .one();
      expect(row).toMatchObject({ label: "none", amount: null, touchedAt: null });
    });

    it("copies by column name, resolving a conflict", async () => {
      const copy = insert(Entry).fromSelect(
        ["createdAt", "entryAmount", "accountId", "id"],
        select(Entry),
      );
      expect(await session.execute(copy.onConflictDoNothing(["id"])).rowsAffected()).toBe(
        0,
      );
      const rewritten = await session
        .execute(
          copy
            .onConflictDoUpdate(
              ["id"],
              { accountId: sql.excluded("accountId") },
              { updateWhere: { id: 3 } },
            )
            .returning(),
        )
        .all();
      expect(rewritten).toEqual([
        { id: 3, accountId: 2, entryAmount: cents(9), createdAt: new Date(3000) },
      ]);
    });
  });
});
