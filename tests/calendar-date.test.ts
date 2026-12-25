import { describe, expect, it } from "vitest";
import { CalendarDate } from "../src/calendar-date.js";
import { getDialect } from "../src/dialect.js";
import {
  BaseRepository,
  Model,
  cast,
  codecsOf,
  col,
  column,
  createEngine,
  customType,
  insert,
  join,
  select,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const DAY = new Date("2026-01-15T00:00:00.000Z");

const isoDay = customType({
  base: () => column.date(),
  toDb: (text: string) => new Date(`${text}T00:00:00.000Z`),
  fromDb: (value: Date) => value.toISOString().slice(0, 10),
});

class Holiday extends Model {
  static override tablename = "holidays";
  id = column.integer().primaryKey();
  day = column.date();
  text = isoDay();
}

class Plain extends Model {
  static override tablename = "plain";
  id = column.integer().primaryKey();
}

describe("date columns", () => {
  it("mark the stored value as a day, custom type included", () => {
    const codecs = codecsOf(Holiday);
    expect(codecs?.day?.toDb(DAY)).toMatchObject({ toDay: expect.any(Function) });
    expect(codecs?.text?.toDb("2026-01-15")).toEqual(DAY);
    expect(codecs?.day?.toDb(null)).toBeNull();
    expect(codecsOf(Plain)).toBeNull();
  });

  it("order against a moment by whole days, so no driver has to keep its time", () => {
    const noon = new Date("2026-01-15T12:00:00.000Z");
    for (const name of ["postgresql", "mysql"] as const) {
      const where = (builder: { node: unknown }): [string, unknown[]] => {
        const query = getDialect(name).compile(builder.node as never);
        expect(query.params.every((param) => param instanceof CalendarDate)).toBe(true);
        const text = query.sql.replaceAll("`", '"').replace(/\$\d/g, "?");
        return [text.slice(text.indexOf("WHERE ") + 6), [...query.params]];
      };
      const day = (operand: unknown) =>
        where(select(Holiday).where({ day: operand } as never));
      expect(day({ lt: noon, gte: DAY })).toEqual([
        '"day" <= ? AND "day" >= ?',
        [DAY, DAY],
      ]);
      expect(day({ lte: noon })).toEqual(['"day" <= ?', [DAY]]);
      expect(day({ gte: noon })).toEqual(['"day" > ?', [DAY]]);
      expect(day({ gt: noon })).toEqual(['"day" > ?', [DAY]]);
      expect(day({ gt: DAY })).toEqual(['"day" > ?', [DAY]]);
      expect(day({ between: [DAY, DAY] })).toEqual(['"day" BETWEEN ? AND ?', [DAY, DAY]]);
      expect(day({ between: [noon, noon] })).toEqual([
        '"day" > ? AND "day" <= ?',
        [DAY, DAY],
      ]);
      expect(where(join(Holiday, "h").where({ "h.day": { gt: noon } }))).toEqual([
        '"h"."day" > ?',
        [DAY],
      ]);
      expect(where(select(Holiday).where(val(noon).gt(col("day"))))).toEqual([
        '"day" <= ?',
        [DAY],
      ]);
      expect(where(select(Holiday).where(cast("day", "date").eq(noon)))[1]).toEqual([
        DAY,
      ]);
    }
  });

  it("ask for the day in an equality, however it is written", () => {
    const noon = new Date("2026-01-15T12:00:00.000Z");
    const day = (builder: { node: unknown }) =>
      getDialect("postgresql")
        .compile(builder.node as never)
        .params.map((param) => param instanceof CalendarDate);
    for (const where of [
      { day: noon },
      { day: { ne: noon } },
      { day: { in: [noon] } },
      col("day").eq(noon),
      val(noon).eq(col("day")),
    ]) {
      expect(day(select(Holiday).where(where))).toEqual([true]);
    }
  });

  it("store the day of a date with a time of day", () => {
    const noon = new Date("2026-01-15T12:00:00.000Z");
    const { params } = getDialect("postgresql").compile(
      insert(Holiday).values({ id: 1, day: noon }).node,
    );
    expect(params[1]).toBeInstanceOf(CalendarDate);
    expect(params[1]).toEqual(noon);
  });

  it("are found by any moment of their day, which no moment alone could equal", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session.raw(
      "CREATE TABLE holidays (id INTEGER PRIMARY KEY, day TEXT, text TEXT)",
    );
    const holidays = new BaseRepository(Holiday, session);
    const noon = new Date("2026-01-15T12:00:00.000Z");
    const next = new Date("2026-01-16T09:30:00.000Z");
    const created = await holidays.create({ id: 1, day: noon });
    expect(created.day).toEqual(DAY);
    await holidays.create({ id: 2, day: next });

    const ids = async (day: unknown): Promise<number[]> =>
      (await holidays.list({ day } as never)).map((row) => row.id);
    expect(await ids(noon)).toEqual([1]);
    expect(await ids(DAY)).toEqual([1]);
    expect(await ids({ ne: noon })).toEqual([2]);
    expect(await ids({ in: [noon, next] })).toEqual([1, 2]);
    expect(await ids({ notIn: [next] })).toEqual([1]);
    expect(await ids({ lt: noon })).toEqual([1]);
    expect(await ids({ gte: noon })).toEqual([2]);
    expect(await ids({ between: [DAY, noon] })).toEqual([1]);

    await holidays.update({ id: 2 }, { day: noon });
    const stored = await session.raw("SELECT DISTINCT day FROM holidays");
    expect(stored.all()).toEqual([{ day: DAY.toISOString() }]);
    await engine.close();
  });

  it("convert a custom type in the filter of a join", () => {
    const { params } = getDialect("sqlite").compile(
      join(Plain, "p")
        .leftJoin(Holiday, "h", { "p.id": "h.id" })
        .where({ "h.text": "2026-01-15" }).node,
    );
    expect(params).toEqual(["2026-01-15", "2026-01-16"]);
  });

  it("keep what SQLite has always stored", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session
      .raw("CREATE TABLE holidays (id INTEGER PRIMARY KEY, day TEXT, text TEXT)")
      .all();
    const repo = new BaseRepository(Holiday, session);
    const created = await repo.create({ id: 1, day: DAY, text: "2026-01-15" });
    expect(created).toMatchObject({ day: DAY, text: "2026-01-15" });
    const [stored] = await session.raw("SELECT day, text FROM holidays").all();
    expect(stored).toEqual({ day: DAY.toISOString(), text: DAY.toISOString() });
    expect(await repo.list({ day: DAY })).toHaveLength(1);
    await engine.close();
  });

  it("store the day of a declared default, whoever fills it in", async () => {
    const evening = new Date("2026-01-15T23:30:00.000Z");
    class Shift extends Model {
      static override tablename = "shifts";
      id = column.integer().primaryKey();
      day = column.date().default(evening);
      changed = column.date().onUpdate(evening);
    }
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    const table = reflectTable(Shift);
    for (const ddl of renderOperation({ kind: "create_table", table }, "sqlite")) {
      await session.raw(ddl);
    }
    const shifts = new BaseRepository(Shift, session);
    await shifts.create({ id: 1 });
    await shifts.update({ id: 1 }, { id: 1 });
    expect(await session.raw("SELECT day, changed FROM shifts").one()).toEqual({
      day: DAY.toISOString(),
      changed: DAY.toISOString(),
    });
    expect(await shifts.list({ day: evening })).toHaveLength(1);
    await engine.close();
  });
});
