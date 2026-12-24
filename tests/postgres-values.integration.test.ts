/**
 * PostgreSQL integration for values that change on the way in or out, on
 * postgres.js 3 above all: arrays, and instants from before zones were standard.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own table so it can run in parallel with
 * the other integration files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  column,
  createEngine,
  insert,
  select,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

class Bag extends Model {
  static override tablename = "value_bags";
  id = column.integer().primaryKey();
  flags = column.array(column.boolean());
  bigs = column.array(column.bigInteger());
  counts = column.array(column.integer());
  ratios = column.array(column.double());
  prices = column.array(column.numeric(10, 2));
  names = column.array(column.text());
  files = column.array(column.blob());
  days = column.array(column.date());
  moments = column.array(column.timestamp({ timezone: true }));
  naive = column.array(column.timestamp());
  keys = column.array(column.uuid());
  tags = column.jsonb<unknown>();
  day = column.date();
  at = column.timestamp({ timezone: true });
}

const KEY = "0b0e6f0e-6a3f-4f0e-9d1a-1c2d3e4f5a6b";
const FULL = {
  id: 1,
  flags: [true, null, false],
  bigs: [1n, null, 9_007_199_254_740_993n],
  counts: [1, null, -3],
  ratios: [0.5, null],
  prices: ["10.50", null],
  names: ["a", null, "NULL", 'b,"c"', ""],
  files: [new Uint8Array([0, 92, 34]), null],
  days: [new Date("2026-01-15T00:00:00.000Z"), null],
  moments: [new Date("2026-01-15T10:20:30.123Z"), null],
  naive: [new Date("2026-01-15T10:20:30.123Z"), null],
  keys: [KEY, null],
} as const;

describe.skipIf(!url)("PostgreSQL — values that used to change", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;

  beforeAll(async () => {
    engine = createEngine(url as string, {
      driverOptions: { connection: { TimeZone: "America/Sao_Paulo" } },
    });
    session = engine.session();
    await session.raw("DROP TABLE IF EXISTS value_bags").all();
    const table = reflectTable(Bag);
    for (const ddl of renderOperation({ kind: "create_table", table }, "postgresql")) {
      await session.raw(ddl).all();
    }
  });

  beforeEach(async () => {
    await session.raw("TRUNCATE value_bags").all();
  });

  afterAll(async () => {
    await session.raw("DROP TABLE IF EXISTS value_bags").all();
    await engine.close();
  });

  it.each(Object.keys(FULL).filter((name) => name !== "id"))(
    "round-trips an array with a null in it (%s)",
    async (name) => {
      const value = FULL[name as keyof typeof FULL];
      await session
        .execute(insert(Bag).values({ id: 1, [name]: value } as never))
        .rowsAffected();
      const row = await session.execute(select(Bag)).one();
      const read = row[name as keyof typeof row] as unknown[];
      const plain = read.map((item) => (item instanceof Uint8Array ? [...item] : item));
      const expected = (value as readonly unknown[]).map((item) =>
        item instanceof Uint8Array ? [...item] : item,
      );
      expect(plain).toEqual(expected);
    },
  );

  it("round-trips an empty array and one that starts with null", async () => {
    const bags = new BaseRepository(Bag, session);
    const row = await bags.create({
      id: 1,
      flags: [],
      bigs: [null, 5n] as never,
      moments: [],
    });
    expect(row).toMatchObject({ flags: [], bigs: [null, 5n], moments: [] });
  });

  it("filters by any value of a list, whatever its type", async () => {
    await session.execute(insert(Bag).values(FULL as never)).rowsAffected();
    const found = await session
      .raw(
        "SELECT id FROM value_bags WHERE bigs[1] = ANY($1) AND flags[1] = ANY($2) AND moments[1] = ANY($3)",
        [[1n, 2n], [true], [FULL.moments[0]]],
      )
      .all();
    expect(found).toEqual([{ id: 1 }]);
  });

  it("reads a nested array and one with its own bounds", async () => {
    const row = await session
      .raw("SELECT ARRAY[[1,NULL],[3,4]] AS grid, '[0:1]={true,false}'::boolean[] AS b")
      .one();
    expect(row).toEqual({
      grid: [
        [1, null],
        [3, 4],
      ],
      b: [true, false],
    });
  });

  it("reads an instant from before the zone was standardized", async () => {
    const at = new Date("1910-01-01T00:00:00.000Z");
    await session.execute(insert(Bag).values({ id: 1, at })).rowsAffected();
    expect((await session.execute(select(Bag)).one()).at).toEqual(at);
    const raw = await session
      .raw("SELECT at, ARRAY[at, NULL] AS all FROM value_bags")
      .one();
    expect(raw).toEqual({ at, all: [at, null] });
  });

  it("finds a date by any moment of its day", async () => {
    const bags = new BaseRepository(Bag, session);
    const evening = new Date("2026-01-15T23:30:00.000Z");
    await bags.create({ id: 1, day: evening });
    expect((await bags.list({ day: evening })).map((bag) => bag.day)).toEqual([
      new Date("2026-01-15T00:00:00.000Z"),
    ]);
    expect(await bags.count({ day: { ne: evening } })).toBe(0);
  });

  it("leaves a type the application reads by itself alone", async () => {
    const custom = createEngine(url as string, {
      driverOptions: {
        types: {
          text: {
            to: 1184,
            from: [1184],
            serialize: String,
            parse: (text: string) => text,
          },
        },
      },
    });
    const row = await custom
      .session()
      .raw("SELECT '2026-01-15 00:00:00+00'::timestamptz AS at")
      .one();
    expect(typeof (row as { at: unknown }).at).toBe("string");
    await custom.close();
  });
});
