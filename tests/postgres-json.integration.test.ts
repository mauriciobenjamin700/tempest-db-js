/**
 * PostgreSQL integration for JSON columns — the driver sends a value by its
 * JavaScript type and parses what comes back, so only the server shows whether a JSON
 * string is still a string at the end.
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
  cast,
  col,
  column,
  createEngine,
  cte,
  customType,
  firstOf,
  insert,
  join,
  lag,
  not,
  over,
  rank,
  rowNumber,
  select,
  sql,
  sum,
  union,
  update,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

/** A label kept as `{ "v": label }`, to run a codec over a JSON column. */
const wrapped = customType<string, { v: string }>({
  base: () => column.jsonb<{ v: string }>(),
  toDb: (value) => ({ v: value }),
  fromDb: (value) => value.v,
});

class Doc extends Model {
  static override tablename = "json_docs";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  plainData = column.json<unknown>();
  theData = column.jsonb<unknown>();
  label = wrapped();
  parts = column.array(column.jsonb<unknown>());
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

describe.skipIf(!url)("PostgreSQL — JSON columns", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;
  let driver: AsyncDriver;

  beforeAll(async () => {
    engine = createEngine(url as string);
    session = engine.session();
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS json_docs", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(Doc) },
      "postgresql",
    )) {
      await driver.execute(stmt, []);
    }
  });

  beforeEach(async () => {
    await driver.execute("TRUNCATE json_docs", []);
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS json_docs", []);
    await engine.close();
  });

  const seed = () =>
    session
      .execute(
        insert(Doc).values(
          VALUES.map((value, id) => ({ id, plainData: value, theData: value })),
        ),
      )
      .rowsAffected();

  it("gives back every kind of value, stored as what it is", async () => {
    await seed();
    const rows = await session.execute(select(Doc).orderBy("id")).all();
    expect(rows.map((row) => row.plainData)).toEqual(VALUES);
    expect(rows.map((row) => row.theData)).toEqual(VALUES);
    const types = await session
      .raw<{ kind: string }>(
        "SELECT jsonb_typeof(the_data) AS kind FROM json_docs ORDER BY id",
      )
      .all();
    expect(types.map(({ kind }) => kind)).toEqual(
      VALUES.map((value) => (Array.isArray(value) ? "array" : typeof value)),
    );
    const read = await session
      .raw("SELECT * FROM json_docs WHERE id = 2", [], { as: Doc })
      .one();
    expect(read).toMatchObject({ plainData: "123", theData: "123" });
  });

  it("writes one value at a time, through every kind of write", async () => {
    for (const [index, value] of VALUES.entries()) {
      const row = { id: index, plainData: value, theData: value, label: "x" };
      const inserted = await session.execute(insert(Doc).values(row).returning()).one();
      expect(inserted).toEqual({ ...row, parts: null });
      const updated = await session
        .execute(
          update(Doc)
            .set({ theData: [value], plainData: value, parts: [value, null, [null]] })
            .where({ id: index })
            .returning(),
        )
        .one();
      expect(updated.theData).toEqual([value]);
      expect(updated.plainData).toEqual(value);
      expect(updated.parts).toEqual([value, null, [null]]);
      const upserted = await session
        .execute(
          insert(Doc)
            .values({ id: index })
            .onConflictDoUpdate(["id"], { theData: value, label: "y" })
            .returning(),
        )
        .one();
      expect(upserted.theData).toEqual(value);
      expect(upserted.label).toBe("y");
    }
  });

  it("tells a missing value from a JSON null", async () => {
    await session
      .execute(
        insert(Doc).values([
          { id: 1, theData: null },
          { id: 2, theData: [null] },
          { id: 3, theData: sql.raw("'null'::jsonb") },
        ]),
      )
      .rowsAffected();
    const missing = await session
      .execute(select(Doc, ["id"]).where({ theData: { isNull: true } }))
      .all();
    expect(missing).toEqual([{ id: 1 }]);
    const rows = await session.execute(select(Doc, ["theData"]).orderBy("id")).all();
    expect(rows.map((row) => row.theData)).toEqual([null, [null], null]);
  });

  it("finds a row by its value", async () => {
    await seed();
    for (const [id, value] of VALUES.entries()) {
      const found = await session
        .execute(select(Doc, ["id"]).where({ theData: { eq: value } }))
        .all();
      expect(found, JSON.stringify(value)).toEqual([{ id }]);
    }
    const some = await session
      .execute(
        select(Doc, ["id"])
          .where(
            col("theData").in(["hello", true, { e: "1", "b c": { d: ["x"] }, a: null }]),
          )
          .orderBy("id"),
      )
      .all();
    expect(some).toEqual([{ id: 0 }, { id: 9 }, { id: 17 }]);
    const labelled = await session
      .execute(update(Doc).set({ label: "x" }).where({ id: 4 }).returning(["label"]))
      .one();
    expect(labelled).toEqual({ label: "x" });
    expect(
      await session.execute(select(Doc, ["id"]).where({ label: "x" })).all(),
    ).toEqual([{ id: 4 }]);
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
      .execute(join(Doc, "a").innerJoin(Doc, "b", { "a.id": "b.id" }).orderBy("a.id"))
      .all();
    expect(joined[0]?.b).toMatchObject({ theData: "1", label: "one" });
    const some = cte("some", Doc, select(Doc).where({ theData: { eq: "1" } }));
    expect(await session.execute(some.select()).one()).toMatchObject({
      theData: "1",
      label: "one",
    });
    const fields = ["id", "theData", "label"] as const;
    const both = union(select(Doc, fields), select(Doc, fields)).orderBy("id");
    expect(await session.execute(both).all()).toEqual([
      { id: 1, theData: "1", label: "one" },
      { id: 2, theData: { k: "2" }, label: "two" },
    ]);
    const aliases = await session
      .execute(
        select(Doc, ["id"])
          .compute({
            same: col("theData"),
            before: over(lag("theData"), { orderBy: ["id"] }),
            name: col("label"),
            row: over(rowNumber(), { orderBy: ["id"] }),
            place: over(rank(), { orderBy: ["id"] }),
            total: over(sum("id"), { orderBy: ["id"] }),
          })
          .orderBy("id"),
      )
      .all();
    expect(aliases).toEqual([
      { id: 1, same: "1", before: null, name: "one", row: 1, place: 1, total: 1 },
      { id: 2, same: { k: "2" }, before: "1", name: "two", row: 2, place: 2, total: 3 },
    ]);
    const last = await session
      .execute(
        select(Doc).aggregate([], { data: firstOf("theData", { orderBy: ["id"] }) }),
      )
      .one();
    expect(last).toEqual({ data: "1" });
  });

  it("looks for a pattern in the text of a document, and of a custom type", async () => {
    await session
      .execute(
        insert(Doc).values([
          { id: 1, theData: { name: "abcd" }, label: "abcd" },
          { id: 2, theData: "x", label: "x" },
        ]),
      )
      .rowsAffected();
    const ids = async (where: unknown): Promise<number[]> =>
      (
        await session
          .execute(
            select(Doc, ["id"])
              .where(where as never)
              .orderBy("id"),
          )
          .all()
      ).map((row) => row.id);
    for (const name of ["theData", "label"]) {
      expect(await ids(cast(name, "text").like("%abc%"))).toEqual([1]);
      expect(await ids(cast(name, "text").ilike("%ABC%"))).toEqual([1]);
      expect(await ids(not(cast(name, "text").like("%abc%")))).toEqual([2]);
      await expect(ids({ [name]: { like: "%abc%" } })).rejects.toThrow(/jsonb ~~/);
    }
  });
});
