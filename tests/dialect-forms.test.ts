/**
 * Clauses each database spells its own way.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  Model,
  caseWhen,
  col,
  column,
  createEngine,
  escapeLike,
  firstOf,
  fn,
  fullTextRank,
  getDialect,
  index,
  insert,
  select,
  sql,
  sum,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class Item extends Model {
  static override tablename = "items";
  static override tableArgs = () => [
    index(["name"], { unique: true, where: { state: "open" } }),
  ];
  id = column.integer().primaryKey();
  name = column.text().notNull();
  state = column.text().notNull();
  weight = column.real();
  price = column.numeric();
}

function compile(
  builder: unknown,
  dialect: "sqlite" | "postgresql" | "mysql" = "postgresql",
) {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

const item = (id: number, name: string, extra: object = {}) => ({
  id,
  name,
  state: "done",
  ...extra,
});

describe("dialect forms", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(Item) },
      "sqlite",
    )) {
      await engine.session().raw(stmt).all();
    }
  });

  describe("LIKE", () => {
    it("honours escapeLike on every dialect", async () => {
      const session = engine.session();
      await session
        .execute(
          insert(Item).values([item(1, "50%"), item(2, "50 units"), item(3, "a_b")]),
        )
        .rowsAffected();
      const pattern = `%${escapeLike("50%")}%`;
      for (const where of [
        { name: { like: pattern } },
        { name: { ilike: pattern } },
        col("name").like(pattern),
        col("name").ilike(val(pattern)),
      ]) {
        const rows = await session.execute(select(Item, ["id"]).where(where)).all();
        expect(rows).toEqual([{ id: 1 }]);
      }
    });

    it("spells the escape only where the database has none by default", () => {
      const query = select(Item).where({
        name: { like: "a", ilike: "b", iContains: "c" },
      });
      expect(compile(query, "sqlite").sql).toContain(
        `"name" LIKE ? ESCAPE '\\' AND "name" LIKE ? ESCAPE '\\' AND "name" LIKE ? ESCAPE '\\'`,
      );
      expect(compile(query).sql).toContain(
        `"name" LIKE $1 AND "name" ILIKE $2 AND "name" ILIKE $3 ESCAPE '\\'`,
      );
      expect(compile(query, "mysql").sql).toContain(
        "`name` LIKE ? AND `name` LIKE ? AND `name` LIKE ?",
      );
      expect(compile(query, "mysql").sql).not.toContain("ESCAPE");
    });
  });

  it("orders by a rank that does not exist on SQLite", async () => {
    const session = engine.session();
    await session
      .execute(insert(Item).values([item(2, "b"), item(1, "a")]))
      .rowsAffected();
    const query = select(Item, ["id"])
      .orderBy(fullTextRank(["name"], "a"), "desc")
      .orderBy("id");
    expect(await session.execute(query).all()).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("matches a partial unique index whose predicate has a value", async () => {
    const session = engine.session();
    const open = (id: number) => insert(Item).values({ id, name: "k", state: "open" });
    await session.execute(open(1)).rowsAffected();
    const skip = open(2).onConflictDoNothing(["name"], { where: { state: "open" } });
    expect(compile(skip).sql).toContain(
      `ON CONFLICT ("name") WHERE "state" = 'open' DO NOTHING`,
    );
    expect(await session.execute(skip).rowsAffected()).toBe(0);
    const rewrite = open(3).onConflictDoUpdate(
      ["name"],
      { weight: 2 },
      { indexWhere: { state: "open" }, updateWhere: { id: 1 } },
    );
    expect(compile(rewrite).params).toEqual([3, "k", "open", 2, 1]);
    expect(await session.execute(rewrite).rowsAffected()).toBe(1);
  });

  it("reads the first value of a group without losing digits", async () => {
    const session = engine.session();
    const weight = 0.1 + 0.2;
    await session
      .execute(
        insert(Item).values([
          item(1, "a", { weight, price: "0.30000000000000004" }),
          item(2, "[1]", { weight: 5, price: "7" }),
        ]),
      )
      .rowsAffected();
    const row = await session
      .execute(
        select(Item).aggregate([], {
          weight: firstOf("weight", { orderBy: ["id"] }),
          price: firstOf("price", { orderBy: ["id"] }),
          whole: firstOf("price", { orderBy: [["id", "desc"]] }),
          name: firstOf("name", { orderBy: [["id", "desc"]] }),
        }),
      )
      .one();
    expect(row).toEqual({
      weight,
      price: "0.30000000000000004",
      whole: "7",
      name: "[1]",
    });
  });

  it("types the numbers of a CASE that has nothing else to take a type from", () => {
    const counted = select(Item).aggregate([], {
      open: sum(caseWhen([[{ state: "open" }, 1]], 0)),
    });
    expect(compile(counted).sql).toContain(
      'SUM(CASE WHEN "state" = $1 THEN CAST($2 AS INTEGER) ELSE CAST($3 AS INTEGER) END)',
    );
    expect(compile(counted, "sqlite").sql).toContain("THEN ? ELSE ? END");
    const other = select(Item, ["id"]).compute({
      half: caseWhen([[{ id: 1 }, 0.5]], 1),
      big: caseWhen([[{ id: 1 }, 2 ** 40]]),
      mixed: caseWhen([[{ id: 1 }, col("weight")]], 0),
      text: caseWhen([[{ id: 1 }, "x"]], 0),
      one: val(1),
      none: val(null),
    });
    expect(compile(other).sql).toBe(
      'SELECT "id", CASE WHEN "id" = $1 THEN CAST($2 AS DOUBLE PRECISION) ELSE CAST($3 AS DOUBLE PRECISION) END AS "half", ' +
        'CASE WHEN "id" = $4 THEN CAST($5 AS BIGINT) END AS "big", ' +
        'CASE WHEN "id" = $6 THEN "weight" ELSE $7 END AS "mixed", ' +
        'CASE WHEN "id" = $8 THEN $9 ELSE $10 END AS "text", CAST($11 AS INTEGER) AS "one", $12 AS "none" FROM "items"',
    );
  });

  it("compares through a function of a fragment", () => {
    expect(
      compile(select(Item).where(fn.lower(sql.raw("name")).like("a%")), "sqlite").sql,
    ).toContain(`lower(name) LIKE ? ESCAPE '\\'`);
  });
});
