import { describe, expect, it } from "vitest";
import { CalendarDate } from "../src/calendar-date.js";
import { getDialect } from "../src/dialect.js";
import {
  BaseRepository,
  Model,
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

  it("compare with the time of day of the operand, in a table or in a join", () => {
    const noon = new Date("2026-01-15T12:00:00.000Z");
    const pg = getDialect("postgresql");
    const single = pg.compile(
      select(Holiday).where({ day: { lt: noon, gte: DAY } }).node,
    );
    const joined = pg.compile(join(Holiday, "h").where({ "h.day": { gt: noon } }).node);
    const joinedDay = pg.compile(join(Holiday, "h").where({ "h.day": DAY }).node);
    expect(single.params.map((p) => p instanceof CalendarDate)).toEqual([false, true]);
    expect(joined.params.map((p) => p instanceof CalendarDate)).toEqual([false]);
    expect(joinedDay.params.map((p) => p instanceof CalendarDate)).toEqual([true]);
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
    expect(day(select(Holiday).where(val(noon).gt(col("day"))))).toEqual([false]);
    expect(day(select(Holiday).where({ day: { between: [DAY, noon] } }))).toEqual([
      true,
      false,
    ]);
  });

  it("store the day of a date with a time of day", () => {
    const noon = new Date("2026-01-15T12:00:00.000Z");
    const { params } = getDialect("postgresql").compile(
      insert(Holiday).values({ id: 1, day: noon }).node,
    );
    expect(params[1]).toBeInstanceOf(CalendarDate);
    expect(params[1]).toEqual(noon);
  });

  it("convert a custom type in the filter of a join", () => {
    const { params } = getDialect("sqlite").compile(
      join(Plain, "p")
        .leftJoin(Holiday, "h", { "p.id": "h.id" })
        .where({ "h.text": "2026-01-15" }).node,
    );
    expect(params).toEqual([DAY]);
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
});
