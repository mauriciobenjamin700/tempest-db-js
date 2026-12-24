import { describe, expectTypeOf, it } from "vitest";
import {
  type Expression,
  Model,
  type RowOf,
  caseWhen,
  col,
  column,
  count,
  firstOf,
  max,
  min,
  over,
  select,
  sum,
  val,
} from "../src/index.js";

class Order extends Model {
  static override tablename = "orders";
  id = column.integer().primaryKey();
  region = column.text().notNull();
  cents = column.bigInteger().notNull();
  buyer = column.text();
  placedAt = column.timestamp().notNull();
}

describe("aggregate result types", () => {
  it("takes min, max and firstOf from the column", () => {
    const q = select(Order).aggregate(["region"], {
      n: count(),
      total: sum("cents"),
      first: min("placedAt"),
      biggest: max("cents"),
      buyer: firstOf("buyer", { orderBy: [["placedAt", "desc"]] }),
    });
    expectTypeOf<RowOf<typeof q>>().toEqualTypeOf<{
      region: string;
      n: number;
      total: number | null;
      first: Date | null;
      biggest: bigint | null;
      buyer: string | null;
    }>();
  });

  it("keeps the type through filter()", () => {
    const q = select(Order).aggregate([], {
      last: max("placedAt").filter({ region: "north" }),
      n: count().filter({ region: "north" }),
    });
    expectTypeOf<RowOf<typeof q>>().toEqualTypeOf<{ last: Date | null; n: number }>();
  });

  it("is still accepted as a window function", () => {
    expectTypeOf(over(max("cents"))).toEqualTypeOf<Expression<number | null>>();
  });

  it("falls back to number over an expression, where the model has no type", () => {
    const q = select(Order).aggregate([], {
      top: max(caseWhen([[{ region: "north" }, col("cents")]], val(0))),
    });
    expectTypeOf<RowOf<typeof q>>().toEqualTypeOf<{ top: number | null }>();
  });
});
