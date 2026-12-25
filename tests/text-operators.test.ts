import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDialect } from "../src/dialect.js";
import {
  type AsyncEngine,
  BaseRepository,
  Model,
  cast,
  check,
  col,
  column,
  contains,
  createEngine,
  customType,
  fullText,
  index,
  not,
  select,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

/** A type whose stored text is never the one written. */
const reversed = customType({
  base: () => column.text(),
  toDb: (text: string) => [...text].reverse().join(""),
  fromDb: (text: string) => [...text].reverse().join(""),
});

class Page extends Model {
  static override tablename = "pages";
  id = column.integer().primaryKey();
  body = column.json<unknown>();
  code = reversed();
  day = column.date();
}

describe("operators that take a text, not a value of the column", () => {
  let engine: AsyncEngine;
  let pages: BaseRepository<typeof Page>;

  beforeAll(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    const table = reflectTable(Page);
    const create = { kind: "create_table", table, name: table.name } as const;
    for (const text of renderOperation(create, "sqlite")) await session.raw(text).all();
    pages = new BaseRepository(Page, session);
    await pages.createMany([
      { id: 1, body: { name: "abcd" }, code: "xyz", day: new Date("2026-01-31") },
      { id: 2, body: { name: "50%" }, code: "abc", day: new Date("2026-02-01") },
      { id: 3, body: "abc", code: null, day: null },
    ]);
  });

  afterAll(async () => {
    await engine.close();
  });

  const ids = async (where: unknown): Promise<number[]> =>
    (await pages.list(where as never)).map((row) => row.id);

  it("match the text a JSON column holds", async () => {
    expect(await ids({ body: { like: "%abc%" } })).toEqual([1, 3]);
    expect(await ids({ body: { ilike: "%ABC%" } })).toEqual([1, 3]);
    expect(await ids({ body: { iContains: "ABC" } })).toEqual([1, 3]);
    expect(await ids({ body: { iContains: "0%" } })).toEqual([2]);
    expect(await ids(not({ body: { like: "%abc%" } }))).toEqual([2]);
    expect(await ids(col("body").like("%abc%"))).toEqual([1, 3]);
    expect(await ids(cast("body", "jsonb").like("%abc%"))).toEqual([1, 3]);
    expect(await ids(contains(["body"], "abc"))).toEqual([1, 3]);
    expect(await ids(fullText(["body"], "abc"))).toEqual([1, 3]);
  });

  it("match the text a custom type stores, with the pattern as it is", async () => {
    expect(await ids({ code: { like: "zy%" } })).toEqual([1]);
    expect(await ids({ code: { ilike: "ZY%" } })).toEqual([1]);
    expect(await ids({ code: { iContains: "CB" } })).toEqual([2]);
    expect(await ids({ code: { ieq: "ABC" } })).toEqual([2]);
    expect(await ids({ day: { like: "2026-01%" } })).toEqual([1]);
  });

  it("bind the pattern untouched on every database", () => {
    for (const name of ["sqlite", "postgresql", "mysql"] as const) {
      const where = {
        body: { like: "%a%", ilike: "b", iContains: "c" },
        code: { like: "d" },
      };
      const { params } = getDialect(name).compile(
        select(Page).where(where as never).node,
      );
      expect(params).toEqual(["%a%", "b", "%c%", "d"]);
    }
  });

  it("write the pattern untouched in a CHECK and in the predicate of an index", () => {
    class Checked extends Model {
      static override tablename = "checked";
      id = column.integer().primaryKey();
      body = column.json<unknown>();
      code = reversed();
      static override tableArgs = () => [
        check({ body: { like: "%name%" } }),
        index(["id"], { unique: true, where: { code: { like: "ab%" } } }),
      ];
    }
    const table = reflectTable(Checked);
    const create = { kind: "create_table", table, name: table.name } as const;
    const text = renderOperation(create, "postgresql").join("\n");
    expect(text).toContain("LIKE '%name%'");
    expect(text).toContain("LIKE 'ab%'");
  });

  it("delete nothing more than what does not match", async () => {
    const session = engine.session();
    const spared = await session.transaction(async (tx) => {
      const own = new BaseRepository(Page, tx);
      const deleted = await own.delete(not({ body: { like: "%abc%" } }) as never);
      const left = await own.list({ code: { isNull: false } } as never);
      await own.create({ id: 2, body: { name: "50%" }, code: "abc", day: null });
      return [deleted, left.map((row) => row.id)];
    });
    expect(spared).toEqual([1, [1]]);
  });
});
