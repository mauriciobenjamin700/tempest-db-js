/** What the compiler keeps between statements, and when it lets go of it. */
import { describe, expect, it } from "vitest";
import { BoundedCache } from "../src/bounded-cache.js";
import { Model, column, getDialect, insert } from "../src/index.js";

function compile(builder: unknown) {
  return getDialect("postgresql").compile((builder as { node: never }).node);
}

describe("compiler caches", () => {
  class Before extends Model {
    static override tablename = "same";
    id = column.integer().primaryKey();
    label = column.text();
  }
  class After extends Model {
    static override tablename = "same";
    id = column.integer().primaryKey();
    label = column.text().name("label_v2");
  }

  it("does not hand one model's insert to another of the same table", () => {
    const row = { id: 1, label: "x" };
    const upsert = (model: typeof Before) =>
      insert(model)
        .values(row)
        .onConflictDoUpdate(["id"], { label: "y" })
        .returning(["label"]);
    expect(compile(upsert(Before)).sql).toBe(
      'INSERT INTO "same" ("id", "label") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "label" = $3 RETURNING "label"',
    );
    expect(compile(upsert(After as never)).sql).toBe(
      'INSERT INTO "same" ("id", "label_v2") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "label_v2" = $3 RETURNING "label_v2"',
    );
  });

  it("tells two column lists apart when a name has a separator in it", () => {
    class Odd extends Model {
      static override tablename = "odd";
      a = column.text().name("a,b");
      b = column.text().name("c");
    }
    class Plain extends Model {
      static override tablename = "odd";
      a = column.text().name("a");
      b = column.text().name("b,c");
    }
    const rows = { a: "1", b: "2" };
    expect(compile(insert(Odd).values(rows)).sql).toContain('("a,b", "c")');
    expect(compile(insert(Plain).values(rows)).sql).toContain('("a", "b,c")');
  });

  it("forgets the oldest entries past its budget", () => {
    const cache = new BoundedCache(30);
    cache.set("a", "x".repeat(9));
    cache.set("b", "x".repeat(9));
    cache.set("c", "x".repeat(9));
    expect(cache.get("a")).toBe("x".repeat(9));
    cache.set("d", "x".repeat(9));
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("x".repeat(9));
    cache.set("huge", "x".repeat(100));
    expect(cache.get("huge")).toBeUndefined();
    expect(cache.get("d")).toBe("x".repeat(9));
    cache.set("d", "short");
    expect(cache.get("d")).toBe("short");
  });
});
