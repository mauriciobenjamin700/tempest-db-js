import { describe, expect, it } from "vitest";
import {
  BaseRepository,
  Model,
  codecsOf,
  column,
  createEngine,
  customType,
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
