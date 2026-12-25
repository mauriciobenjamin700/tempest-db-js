import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDialect } from "../src/dialect.js";
import {
  type AsyncEngine,
  type AsyncSession,
  Model,
  caseWhen,
  cast,
  col,
  column,
  createEngine,
  cte,
  firstOf,
  fn,
  max,
  min,
  scalar,
  select,
  sum,
  val,
} from "../src/index.js";

class Bill extends Model {
  static override tablename = "bills";
  id = column.integer().primaryKey();
  shop = column.integer();
  amount = column.numeric(10, 2);
}

/** Texts sort `"10.00" < "5.00" < "50.00"`; numbers do not. */
const AMOUNTS: readonly (string | null)[] = ["5.00", "50.00", "10.00", null];

const COMPARE: Readonly<Record<string, (own: number, other: number) => boolean>> = {
  eq: (own, other) => own === other,
  ne: (own, other) => own !== other,
  gt: (own, other) => own > other,
  gte: (own, other) => own >= other,
  lt: (own, other) => own < other,
  lte: (own, other) => own <= other,
};

describe("a computed decimal on SQLite", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;

  beforeAll(async () => {
    engine = createEngine("sqlite://:memory:");
    session = engine.session();
    await session
      .raw(
        'CREATE TABLE "bills" ("id" INTEGER PRIMARY KEY, "shop" INTEGER, "amount" NUMERIC)',
      )
      .all();
    for (const [index, amount] of AMOUNTS.entries()) {
      await session
        .raw('INSERT INTO "bills" VALUES (?, ?, ?)', [index + 1, index + 1, amount])
        .all();
    }
  });

  afterAll(async () => {
    await engine.close();
  });

  /** The ids of the amounts a test holds for; a missing one is what `missing` says. */
  const matching = (test: (own: number) => boolean, missing?: number): number[] =>
    AMOUNTS.flatMap((amount, index) => {
      const own = amount === null ? missing : Number(amount);
      return own !== undefined && test(own) ? [index + 1] : [];
    });

  const groups = async (having: unknown): Promise<(number | null)[]> =>
    (
      await session
        .execute(
          select(Bill)
            .aggregate(["shop"], {
              lowest: min("amount"),
              highest: max("amount"),
              first: firstOf("amount", { orderBy: ["id"] }),
              total: sum("amount"),
            })
            .having(having as never)
            .orderBy("shop"),
        )
        .all()
    ).map((row) => row.shop);

  const ids = async (where: unknown): Promise<number[]> =>
    (
      await session
        .execute(
          select(Bill)
            .where(where as never)
            .orderBy("id"),
        )
        .all()
    ).map((row) => row.id);

  it("compares an aggregate with a decimal text", async () => {
    for (const [op, holds] of Object.entries(COMPARE)) {
      const expected = matching((own) => holds(own, 10));
      for (const alias of ["lowest", "highest", "first", "total"]) {
        expect(await groups({ [alias]: { [op]: "10.00" } }), `${alias} ${op}`).toEqual(
          expected,
        );
      }
    }
    expect(await groups({ lowest: "5.00" })).toEqual([1]);
    expect(await groups({ lowest: { in: ["5.00", "10.0"] } })).toEqual([1, 3]);
    expect(await groups({ lowest: { notIn: ["5.00", "10.0"] } })).toEqual([2]);
    expect(await groups({ lowest: { between: ["6.00", "50.00"] } })).toEqual([2, 3]);
    expect(await groups({ total: { gt: 5 } })).toEqual([2, 3]);
  });

  it("compares an expression with a decimal text, on either side", async () => {
    const expressions = [
      { made: fn.coalesce("amount", val(0)), missing: 0 },
      { made: fn.coalesce("amount", val("7.00")), missing: 7 },
      { made: fn.call("abs", "amount"), missing: undefined },
      { made: fn.call("round", "amount", val(2)), missing: undefined },
      {
        made: caseWhen([[{ id: { gt: 0 } }, col("amount")]], "0.00"),
        missing: undefined,
      },
      {
        made: caseWhen([[{ amount: { isNull: true } }, "7.00"]], col("amount")),
        missing: 7,
      },
      { made: cast("amount", "numeric"), missing: undefined },
    ];
    const swapped: Record<string, string> = {
      gt: "lt",
      gte: "lte",
      lt: "gt",
      lte: "gte",
    };
    for (const [index, { made, missing }] of expressions.entries()) {
      for (const [op, holds] of Object.entries(COMPARE)) {
        const expected = matching((own) => holds(own, 10), missing);
        const left = made as unknown as Record<string, (other: unknown) => unknown>;
        const right = val("10.00") as unknown as typeof left;
        const label = `${index} ${op}`;
        expect(await ids(left[op]?.call(made, "10.00")), label).toEqual(expected);
        expect(await ids(right[swapped[op] ?? op]?.call(right, made)), label).toEqual(
          expected,
        );
      }
    }
  });

  it("compares a subquery and the column of a CTE", async () => {
    const lowest = scalar(select(Bill).aggregate([], { lowest: min("amount") }));
    expect(await ids(lowest.eq("5.00"))).toEqual([1, 2, 3, 4]);
    expect(await ids(lowest.gt("5.00"))).toEqual([]);
    expect(await ids(col("amount").gt(lowest))).toEqual([2, 3]);

    class PerShop extends Model {
      static override tablename = "per_shop";
      shop = column.integer().primaryKey();
      lowest = column.numeric(10, 2);
    }
    const perShop = cte(
      "per_shop",
      PerShop,
      select(Bill).aggregate(["shop"], { lowest: min("amount") }) as never,
    );
    const found = async (where: unknown): Promise<number[]> =>
      (
        await session
          .execute(
            perShop
              .select()
              .where(where as never)
              .orderBy("shop"),
          )
          .all()
      ).map((row) => row.shop);
    expect(await found({ lowest: "5.00" })).toEqual([1]);
    expect(await found({ lowest: { gt: "5.00" } })).toEqual([2, 3]);
    expect(await found({ lowest: { in: ["5.00", "50.00"] } })).toEqual([1, 2]);
  });

  it("finds nothing by a text that is not a number, zero included", async () => {
    await session.raw('INSERT INTO "bills" VALUES (9, 9, 0)').all();
    expect(await ids({ amount: "abc" })).toEqual([]);
    expect(await groups({ lowest: "" })).toEqual([]);
    expect(await ids({ amount: "0" })).toEqual([9]);
    await session.raw('DELETE FROM "bills" WHERE "id" = 9').all();
  });

  it("still seeks an index on the column", async () => {
    await session.raw('CREATE INDEX "by_amount" ON "bills" ("amount")').all();
    const { sql: text, params } = getDialect("sqlite").compile(
      select(Bill).where({ amount: "5.00" }).node,
    );
    const steps = await session
      .raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
      .all();
    expect(steps.map((step) => step.detail).join()).toMatch(/SEARCH .*by_amount/);
    await session.raw('DROP INDEX "by_amount"').all();
  });
});
