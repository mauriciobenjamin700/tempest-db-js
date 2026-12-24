/**
 * JSON columns hold any JSON value, strings and booleans included, and give back the
 * value that was written.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  Model,
  aliased,
  caseWhen,
  col,
  column,
  createEngine,
  createSyncEngine,
  cte,
  customType,
  firstOf,
  fromDict,
  getDialect,
  index,
  insert,
  join,
  lag,
  or,
  over,
  parse,
  select,
  sql,
  stringify,
  union,
  update,
} from "../src/index.js";
import { JsonValue } from "../src/json-value.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

/** A label kept as `{ "v": label }`, to run a codec over a JSON column. */
const wrapped = customType<string, { v: string }>({
  base: () => column.json<{ v: string }>(),
  toDb: (value) => ({ v: value }),
  fromDb: (value) => value.v,
});

class Doc extends Model {
  static override tablename = "docs";
  static override naming = "snake_case" as const;
  static override tableArgs = () => [
    index(["id"], { unique: true, where: { theData: { eq: "open" } } }),
  ];
  id = column.integer().primaryKey();
  theData = column.json<unknown>();
  label = wrapped();
}

const VALUES: readonly unknown[] = [
  "hello",
  "",
  "123",
  "true",
  "null",
  "2024-01-01",
  '{"a":1}',
  '"quoted"',
  "it's \\ é 😀",
  true,
  false,
  0,
  1.5,
  [],
  {},
  [true, false],
  ["a", 1, null, { b: [null, "2"] }],
  { a: null, "b c": { d: ["x"] }, e: "1" },
];

function compile(builder: unknown, dialect: "sqlite" | "postgresql" | "mysql") {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

describe("JSON columns", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    session = engine.session();
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(Doc) },
      "sqlite",
    )) {
      await session.raw(stmt).all();
    }
  });

  const seed = () =>
    session
      .execute(insert(Doc).values(VALUES.map((theData, id) => ({ id, theData }))))
      .rowsAffected();

  it("gives back every kind of value", async () => {
    await seed();
    const rows = await session.execute(select(Doc).orderBy("id")).all();
    expect(rows.map((row) => row.theData)).toEqual(VALUES);
    const [returned] = await session
      .execute(insert(Doc).values({ id: 99, theData: "123", label: "x" }).returning())
      .all();
    expect(returned).toEqual({ id: 99, theData: "123", label: "x" });
    const read = await session
      .raw("SELECT * FROM docs WHERE id = ?", [99], { as: Doc })
      .one();
    expect(read).toEqual({ id: 99, theData: "123", label: "x" });
  });

  it("tells a missing value from a JSON null", async () => {
    await session
      .execute(
        insert(Doc).values([
          { id: 1, theData: null },
          { id: 2, theData: [null] },
        ]),
      )
      .rowsAffected();
    const missing = await session
      .execute(select(Doc, ["id"]).where({ theData: { isNull: true } }))
      .all();
    expect(missing).toEqual([{ id: 1 }]);
    const stored = await session.raw("SELECT the_data FROM docs ORDER BY id").all();
    expect(stored).toEqual([{ the_data: null }, { the_data: "[null]" }]);
  });

  it("updates, and finds a row by its value", async () => {
    await seed();
    for (const value of ["hello", "123", true, [true, false], { a: 1 }]) {
      await session
        .execute(update(Doc).set({ theData: value }).where({ id: 3 }))
        .rowsAffected();
      expect((await session.execute(select(Doc).where({ id: 3 })).one()).theData).toEqual(
        value,
      );
      const found = await session
        .execute(select(Doc, ["id"]).where({ theData: { eq: value }, id: 3 }))
        .all();
      expect(found).toEqual([{ id: 3 }]);
    }
    const some = await session
      .execute(
        select(Doc, ["id"])
          .where(or(col("theData").eq("hello"), { theData: { in: ["true", false] } }))
          .orderBy("id"),
      )
      .all();
    expect(some).toEqual([{ id: 0 }, { id: 10 }]);
  });

  it("decodes through joins, CTEs, unions and aliases of a value", async () => {
    await session
      .execute(
        insert(Doc).values([
          { id: 1, theData: "1", label: "one" },
          { id: 2, theData: { k: "2" }, label: "two" },
        ]),
      )
      .rowsAffected();
    const joined = await session
      .execute(join(Doc, "a").leftJoin(Doc, "b", { "a.id": "b.id" }).orderBy("a.id"))
      .all();
    expect(joined[0]).toEqual({
      a: { id: 1, theData: "1", label: "one" },
      b: { id: 1, theData: "1", label: "one" },
    });
    const some = cte("some", Doc, select(Doc).where({ theData: { eq: "1" } }));
    expect(await session.execute(some.select()).all()).toEqual([
      { id: 1, theData: "1", label: "one" },
    ]);
    const both = union(select(aliased(Doc, "x")), select(Doc)).orderBy("id");
    expect((await session.execute(both).all()).map((row) => row.theData)).toEqual([
      "1",
      { k: "2" },
    ]);
    const aliases = await session
      .execute(
        select(Doc, ["id"])
          .compute({
            same: col("theData"),
            before: over(lag("theData"), { orderBy: ["id"] }),
            name: col("label"),
          })
          .orderBy("id"),
      )
      .all();
    expect(aliases).toEqual([
      { id: 1, same: "1", before: null, name: "one" },
      { id: 2, same: { k: "2" }, before: "1", name: "two" },
    ]);
    const last = await session
      .execute(
        select(Doc).aggregate([], { data: firstOf("theData", { orderBy: ["id"] }) }),
      )
      .one();
    expect(last).toEqual({ data: "1" });
  });

  it("reads a text that an earlier version stored without quotes", async () => {
    await session
      .raw(
        "INSERT INTO docs (id, the_data) VALUES (1, 'hello'), (2, ''), (3, '{\"a\":1}')",
      )
      .all();
    const rows = await session.execute(select(Doc, ["theData"]).orderBy("id")).all();
    expect(rows).toEqual([{ theData: "hello" }, { theData: "" }, { theData: { a: 1 } }]);
  });

  it("writes a literal onUpdate as JSON, converted once", () => {
    class Touched extends Model {
      static override tablename = "touched";
      id = column.integer().primaryKey();
      state = column.json<unknown>().onUpdate("stale");
      label = wrapped().onUpdate("x");
      seen = column.json<unknown>().onUpdate(sql.now());
    }
    const { sql: text, params } = compile(
      update(Touched).set({ id: 2 }).where({ id: 1 }),
      "sqlite",
    );
    expect(text).toContain('"state" = ?, "label" = ?, "seen" = strftime(');
    expect(params.map((param) => JSON.stringify(param))).toEqual([
      "2",
      '"stale"',
      '{"v":"x"}',
      "1",
    ]);
  });

  it("writes a default as JSON in the DDL", async () => {
    class Preset extends Model {
      static override tablename = "presets";
      id = column.integer().primaryKey();
      name = column.json<unknown>().default("hello");
      on = column.json<unknown>().default(true);
      code = column.jsonb<unknown>().default("123");
      list = column.json<unknown>().default([1, "a"]);
    }
    const ddl = (dialect: "sqlite" | "postgresql") =>
      renderOperation({ kind: "create_table", table: reflectTable(Preset) }, dialect);
    expect(ddl("postgresql")[0]).toContain(`"on" JSON DEFAULT 'true'`);
    for (const stmt of ddl("sqlite")) await session.raw(stmt).all();
    const row = await session.execute(insert(Preset).values({ id: 1 }).returning()).one();
    expect(row).toEqual({ id: 1, name: "hello", on: true, code: "123", list: [1, "a"] });
  });

  it("reads the same through the synchronous session", () => {
    const sync = createSyncEngine("sqlite://:memory:").session();
    sync.raw("CREATE TABLE docs (id INTEGER PRIMARY KEY, the_data TEXT, label TEXT)");
    sync.execute(insert(Doc).values({ id: 1, theData: "true", label: "x" }));
    const row = { id: 1, theData: "true", label: "x" };
    expect(sync.execute(select(Doc)).all()).toEqual([row]);
    expect(sync.raw("SELECT * FROM docs", [], { as: Doc }).all()).toEqual([row]);
  });

  it("matches a partial index whose predicate has a JSON value", async () => {
    const upsert = insert(Doc)
      .values({ id: 1, theData: "open" })
      .onConflictDoNothing(["id"], { where: { theData: { eq: "open" } } });
    expect(compile(upsert, "postgresql").sql).toContain(
      `WHERE "the_data" = '"open"' DO NOTHING`,
    );
  });

  it("converts an operand to JSON where a text would not compare with it", () => {
    const query = select(Doc).where({ theData: { eq: "a", in: ["b"] }, label: "c" });
    expect(compile(query, "mysql").sql).toBe(
      "SELECT * FROM `docs` WHERE `the_data` = CAST(? AS JSON) AND `the_data` IN (CAST(? AS JSON)) AND `label` = CAST(? AS JSON)",
    );
    expect(compile(query, "postgresql").sql).toBe(
      'SELECT * FROM "docs" WHERE "the_data" = $1 AND "the_data" IN ($2) AND "label" = $3',
    );
    expect(compile(update(Doc).set({ theData: 1 }).where({ id: 1 }), "mysql").sql).toBe(
      "UPDATE `docs` SET `the_data` = ? WHERE `id` = ?",
    );
  });

  it("round-trips through stringify and parse", () => {
    for (const theData of VALUES) {
      if (typeof theData === "string" && theData.startsWith("{")) continue;
      const row = { id: 1, theData, label: "x" };
      expect(parse(Doc, stringify(Doc, row))).toEqual(row);
    }
    expect(fromDict(Doc, { id: 1, theData: '{"a":1}' }).theData).toEqual({ a: 1 });
  });

  describe("JsonValue", () => {
    it("serializes as the value it holds", () => {
      const day = new Date(0);
      expect(JSON.stringify([new JsonValue("a"), new JsonValue(day)])).toBe(
        '["a","1970-01-01T00:00:00.000Z"]',
      );
      expect(String(new JsonValue({ a: [1] }))).toBe('{"a":[1]}');
    });
  });

  it("binds the branches of a CASE as they are", () => {
    expect(
      compile(select(Doc, ["id"]).compute({ x: caseWhen([[{ id: 1 }, "a"]]) }), "sqlite")
        .params,
    ).toEqual([1, "a"]);
  });
});
