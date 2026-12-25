/**
 * Every operand of a condition goes through the column it is compared with: its
 * database name, its codec, and the table it belongs to — wherever in the statement
 * the reference is written.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  Model,
  aliased,
  caseWhen,
  cast,
  col,
  column,
  count,
  createEngine,
  customType,
  del,
  exists,
  fn,
  getDialect,
  insert,
  join,
  max,
  min,
  over,
  rowNumber,
  scalar,
  select,
  sql,
  sum,
  update,
  val,
} from "../src/index.js";

/** Domain cents, stored as an integer ten times as large, so a miss is visible. */
const money = customType<{ cents: number }, number>({
  base: () => column.integer(),
  toDb: (value) => value.cents * 10,
  fromDb: (value) => ({ cents: value / 10 }),
});

const cents = (value: number): { cents: number } => ({ cents: value });

class Account extends Model {
  static override tablename = "accounts";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  ownerName = column.text();
  openBalance = money();
  hits = column.integer();
}

class Entry extends Model {
  static override tablename = "entries";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  accountId = column.integer();
  entryAmount = money();
  createdAt = column.datetime();
}

function compile(builder: unknown, dialect: "sqlite" | "postgresql" = "postgresql") {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

describe("column scope — codecs and names of every operand", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session
      .raw(
        "CREATE TABLE accounts (id INTEGER PRIMARY KEY, owner_name TEXT, open_balance INTEGER, hits INTEGER)",
      )
      .all();
    await session
      .raw(
        "CREATE TABLE entries (id INTEGER PRIMARY KEY, account_id INTEGER, entry_amount INTEGER, created_at TEXT)",
      )
      .all();
    await session
      .execute(
        insert(Account).values([
          { id: 1, ownerName: "ana", openBalance: cents(5), hits: 1 },
          { id: 2, ownerName: "bia", openBalance: cents(9), hits: 2 },
        ]),
      )
      .all();
    await session
      .execute(
        insert(Entry).values([
          {
            id: 1,
            accountId: 1,
            entryAmount: cents(5),
            createdAt: new Date("2026-01-01T00:00:00Z"),
          },
          {
            id: 2,
            accountId: 1,
            entryAmount: cents(7),
            createdAt: new Date("2026-02-01T00:00:00Z"),
          },
          {
            id: 3,
            accountId: 2,
            entryAmount: cents(9),
            createdAt: new Date("2026-03-01T00:00:00Z"),
          },
        ]),
      )
      .all();
  });

  describe("custom types", () => {
    it("encodes the value of a col() comparison, on either side", () => {
      expect(
        compile(select(Account).where(col("openBalance").eq(cents(5)))).params,
      ).toEqual([50]);
      expect(
        compile(select(Account).where(col("openBalance").in([cents(5), cents(9)])))
          .params,
      ).toEqual([50, 90]);
      expect(
        compile(select(Account).where(col("openBalance").between(cents(1), cents(2))))
          .params,
      ).toEqual([10, 20]);
      expect(
        compile(select(Account).where(val(cents(5)).lt(col("openBalance")))).params,
      ).toEqual([50]);
      expect(
        compile(select(Account).where({ openBalance: val(cents(5)) as never })).params,
      ).toEqual([50]);
    });

    it("leaves a value compared with a function of the column alone", () => {
      expect(compile(select(Account).where(fn.abs("openBalance").gt(50))).params).toEqual(
        [50],
      );
    });

    it("encodes inside CASE, an aggregate operand and a window", () => {
      const conditional = select(Entry).aggregate([], {
        n: sum(caseWhen([[{ entryAmount: { gt: cents(6) } }, val(1)]], val(0))),
      });
      expect(compile(conditional).params).toEqual([60, 1, 0]);
    });

    it("encodes HAVING over min, max and a grouped column", async () => {
      const grouped = select(Entry).aggregate(["accountId", "entryAmount"], {
        top: max("entryAmount"),
        low: min("entryAmount"),
        total: sum("entryAmount"),
        n: count(),
      });
      expect(
        compile(grouped.having({ top: cents(7), low: { gte: cents(1) } as never }))
          .params,
      ).toEqual([70, 10]);
      expect(compile(grouped.having({ entryAmount: cents(7) })).params).toEqual([70]);
      expect(compile(grouped.having({ total: { gt: 70 }, n: 1 })).params).toEqual([
        70, 1,
      ]);
      const rows = await engine
        .session()
        .execute(
          select(Entry)
            .aggregate(["accountId"], { top: max("entryAmount") })
            .having({ top: cents(7) }),
        )
        .all();
      expect(rows).toEqual([{ accountId: 1, top: cents(7) }]);
    });

    it("encodes a dotted key and a dotted col() through the table they name", () => {
      const correlated = select(Account).where(
        exists(select(Entry).where(col("accounts.openBalance").eq(cents(5)))),
      );
      expect(compile(correlated).sql).toContain('"accounts"."open_balance" = $1');
      expect(compile(correlated).params).toEqual([50]);
      const joined = join(Account, "a")
        .innerJoin(Entry, "e", { "a.id": "e.accountId" })
        .where(col("e.entryAmount").gte(cents(5)));
      expect(compile(joined).params).toEqual([50]);
    });

    it("encodes the predicates of an upsert", () => {
      const upsert = insert(Account)
        .values({ id: 1, ownerName: "ana", openBalance: cents(1), hits: 0 })
        .onConflictDoUpdate(
          ["id"],
          { hits: 1 },
          { updateWhere: { openBalance: { lt: cents(5) } as never } },
        );
      expect(compile(upsert).params).toEqual([1, "ana", 10, 0, 1, 50]);
    });
  });

  describe("names", () => {
    it("maps an outer column in a correlated subquery", async () => {
      const query = select(Account, ["id"]).where(
        exists(
          select(Entry).where({
            accountId: col("accounts.id") as never,
            entryAmount: col("accounts.openBalance") as never,
          }),
        ),
      );
      expect(compile(query).sql).toContain('"entry_amount" = "accounts"."open_balance"');
      expect(await engine.session().execute(query.orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
    });

    it("maps the outer column of an alias and of a join source", () => {
      const other = aliased(Account, "other");
      const query = select(other).where(
        scalar(
          select(Entry, ["id"])
            .where(col("accountId").eq(col("other.id")))
            .orderBy("createdAt")
            .limit(1)
            .asSubquery("id"),
        ).gt(col("other.openBalance")),
      );
      expect(compile(query).sql).toContain('> "other"."open_balance"');
      const joined = join(Account, "a")
        .innerJoin(Entry, "e", { "a.id": "e.accountId" })
        .where(exists(select(Entry).where(col("accountId").eq(col("a.openBalance")))));
      expect(compile(joined).sql).toContain('"account_id" = "a"."open_balance"');
    });

    it("maps the columns of UPDATE ... FROM and DELETE ... USING", async () => {
      const query = update(Entry)
        .set({ entryAmount: col("acc.openBalance") })
        .from(Account, "acc")
        .where({ accountId: col("acc.id"), "acc.ownerName": "bia" } as never);
      expect(compile(query).sql).toBe(
        'UPDATE "entries" SET "entry_amount" = "acc"."open_balance" FROM "accounts" AS "acc" WHERE "entries"."account_id" = "acc"."id" AND "acc"."owner_name" = $1',
      );
      expect(await engine.session().execute(query).rowsAffected()).toBe(1);
      const removal = del(Entry)
        .using(Account, "acc")
        .where({ accountId: col("acc.id"), "acc.openBalance": cents(5) } as never);
      expect(compile(removal).sql).toBe(
        'DELETE FROM "entries" USING "accounts" AS "acc" WHERE "entries"."account_id" = "acc"."id" AND "acc"."open_balance" = $1',
      );
      expect(compile(removal).params).toEqual([50]);
    });
  });

  describe("sql.* fragments", () => {
    it("renders a fragment used as an operand instead of binding it", async () => {
      const recent = select(Entry, ["id"]).where({
        createdAt: { lt: sql.expr`${"2026-02-15"}` },
      });
      expect(compile(recent).sql).toContain('"created_at" < $1');
      expect(compile(recent).params).toEqual(["2026-02-15"]);
      expect(await engine.session().execute(recent.orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
      expect(compile(select(Entry).where({ createdAt: sql.now() })).sql).toContain(
        '"created_at" = now()',
      );
      expect(
        compile(select(Entry).where(col("createdAt").between(sql.raw("a"), sql.now())))
          .sql,
      ).toContain('"created_at" BETWEEN a AND now()');
      expect(
        compile(select(Entry).where({ id: { in: [1, sql.raw("2")] } })).sql,
      ).toContain('"id" IN ($1, 2)');
    });

    it("renders a fragment inside val(), CASE, a function and sql.expr", () => {
      const query = select(Entry).compute({
        a: caseWhen([[{ id: 1 }, sql.now()]], val(sql.raw("NULL"))),
        b: fn.coalesce("createdAt", sql.now()),
      });
      expect(compile(query).sql).toContain(
        'CASE WHEN "id" = $1 THEN now() ELSE NULL END AS "a", coalesce("created_at", now()) AS "b"',
      );
      const bumped = update(Account)
        .set({ hits: sql.expr`${col("hits")} + ${1}` })
        .where({ id: 1 });
      expect(compile(bumped).sql).toBe(
        'UPDATE "accounts" SET "hits" = "hits" + $1 WHERE "id" = $2',
      );
      expect(compile(bumped).params).toEqual([1, 1]);
    });

    it("reads the incoming row in updateWhere", async () => {
      const upsert = insert(Account)
        .values({ id: 1, ownerName: "new", openBalance: cents(1), hits: 7 })
        .onConflictDoUpdate(
          ["id"],
          { hits: sql.excluded("hits"), ownerName: sql.excluded("ownerName") },
          { updateWhere: { openBalance: { gt: sql.excluded("openBalance") } as never } },
        );
      expect(compile(upsert).sql).toContain(
        'WHERE "accounts"."open_balance" > excluded."open_balance"',
      );
      expect(await engine.session().execute(upsert).rowsAffected()).toBe(1);
    });

    it("names the written table in the patch of an upsert", async () => {
      const upsert = insert(Account)
        .values({ id: 1, ownerName: "ana", openBalance: cents(1), hits: 7 })
        .onConflictDoUpdate(["id"], {
          hits: sql.expr`${col("hits")} + ${col("excluded.hits")}`,
          ownerName: col("ownerName"),
        });
      expect(compile(upsert).sql).toContain(
        'DO UPDATE SET "hits" = "accounts"."hits" + "excluded"."hits", "owner_name" = "accounts"."owner_name"',
      );
      await engine.session().execute(upsert).rowsAffected();
      const row = await engine
        .session()
        .execute(select(Account, ["hits"]).where({ id: 1 }))
        .one();
      expect(row.hits).toBe(8);
    });
  });

  describe("operands that cannot be compared", () => {
    it("refuses undefined, naming the column", () => {
      const missing = undefined as never;
      for (const where of [
        { ownerName: missing },
        { ownerName: { eq: missing } },
        { ownerName: { isNull: missing } },
        { ownerName: { in: ["a", missing] } },
        { ownerName: { in: missing } },
      ]) {
        expect(() => compile(select(Account).where(where))).toThrow(
          /"ownerName".*undefined/,
        );
      }
      expect(() => compile(select(Account).where(col("ownerName").eq(missing)))).toThrow(
        /"ownerName".*undefined/,
      );
      expect(() =>
        compile(select(Account).where(col("hits").between(1, missing))),
      ).toThrow(/"hits".*undefined/);
      expect(() =>
        compile(del(Account).where({ ownerName: missing, id: { gt: 0 } })),
      ).toThrow(/"ownerName".*undefined/);
    });

    it("refuses an object that is neither a value nor an operator object", () => {
      expect(() =>
        compile(select(Account).where({ hits: { greaterThan: 1 } as never })),
      ).toThrow(/"hits".*greaterThan/);
      expect(() =>
        compile(select(Account).where({ hits: { gt: 1, atMost: 5 } as never })),
      ).toThrow(/"hits".*gt, atMost/);
      expect(() => compile(select(Account).where(col("hits").eq({ gt: 1 })))).toThrow(
        /"hits".*gt/,
      );
      expect(
        compile(select(Account).where(cast("hits", "jsonb").eq({ a: 1 }))).params.map(
          String,
        ),
      ).toEqual(['{"a":1}']);
    });
  });

  describe("an aggregate carrying parameters in HAVING", () => {
    it("binds the aggregate once per operator", async () => {
      const query = select(Entry)
        .aggregate(["accountId"], {
          n: count().filter({ entryAmount: { gt: cents(4) } }),
        })
        .having({ n: { gte: 1, lt: 2 } });
      const { sql: text, params } = compile(query, "sqlite");
      expect(params).toHaveLength((text.match(/\?/g) ?? []).length);
      expect(await engine.session().execute(query).all()).toEqual([
        { accountId: 2, n: 1 },
      ]);
    });

    it("leaves no parameter behind when the comparison drops the aggregate", async () => {
      const query = select(Entry)
        .aggregate(["accountId"], {
          n: count().filter({ entryAmount: { gt: cents(4) } }),
        })
        .having({ n: { in: [] } });
      const { sql: text, params } = compile(query, "sqlite");
      expect(params).toHaveLength((text.match(/\?/g) ?? []).length);
      expect(await engine.session().execute(query).all()).toEqual([]);
    });
  });

  it("orders by a computed alias, even one named like a mapped column", () => {
    const query = select(Entry, ["id"])
      .compute({
        createdAt: over(rowNumber(), { partitionBy: [], orderBy: [["id", "desc"]] }),
      })
      .orderBy("createdAt");
    expect(compile(query).sql).toContain('ORDER BY "createdAt" ASC');
  });
});
