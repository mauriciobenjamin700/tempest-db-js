import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDialect } from "../src/dialect.js";
import {
  type AsyncEngine,
  BaseRepository,
  Model,
  type SqlExpression,
  col,
  column,
  createEngine,
  insert,
  select,
  sql,
  update,
  val,
} from "../src/index.js";
import { renderDefault } from "../src/migrations/index.js";
import { checkDayMoments } from "./support/day-moments.js";

const sqlite = getDialect("sqlite");

const DAY_MS = 86_400_000;

class Visit extends Model {
  static override tablename = "visits";
  id = column.integer().primaryKey();
  at = column.datetime();
  day = column.date();
}

/** The instants the rows hold: around a midnight, on a second and off one. */
const INSTANTS: readonly Date[] = [
  "2026-01-30T23:59:59.000Z",
  "2026-01-31T00:00:00.000Z",
  "2026-01-31T00:00:01.000Z",
  "2026-01-31T09:59:59.999Z",
  "2026-01-31T10:00:00.000Z",
  "2026-01-31T10:00:00.500Z",
  "2026-01-31T10:00:01.000Z",
  "2026-01-31T23:59:59.000Z",
  "2026-02-01T00:00:00.000Z",
].map((text) => new Date(text));

/** Every text SQLite may hold for an instant, the package's own first. */
function textsOf(instant: Date): string[] {
  const text = instant.toISOString();
  const texts = [text];
  if (instant.getMilliseconds() === 0) texts.push(text.slice(0, 19).replace("T", " "));
  if (instant.getTime() % DAY_MS === 0) texts.push(text.slice(0, 10));
  return texts;
}

const COMPARE: Record<string, (row: number, operand: number) => boolean> = {
  eq: (row, operand) => row === operand,
  ne: (row, operand) => row !== operand,
  gt: (row, operand) => row > operand,
  gte: (row, operand) => row >= operand,
  lt: (row, operand) => row < operand,
  lte: (row, operand) => row <= operand,
};

const FLIPPED: Record<string, string> = { gt: "lt", gte: "lte", lt: "gt", lte: "gte" };

describe("instants on SQLite", () => {
  let engine: AsyncEngine;
  const rows: { id: number; at: Date }[] = [];

  beforeAll(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session
      .raw("CREATE TABLE visits (id INTEGER PRIMARY KEY, at TEXT, day TEXT)")
      .all();
    for (const at of INSTANTS) {
      for (const text of textsOf(at)) {
        const id = rows.push({ id: rows.length + 1, at });
        await session
          .raw("INSERT INTO visits VALUES (?, ?, ?)", [id, text, text])
          .rowsAffected();
      }
    }
    await session.raw("CREATE INDEX by_at ON visits (at, day)").all();
  });

  afterAll(async () => {
    await engine.close();
  });

  const ids = async (where: unknown): Promise<number[]> =>
    (
      await engine
        .session()
        .execute(select(Visit).where(where as never))
        .all()
    )
      .map((row) => row.id)
      .sort((a, b) => a - b);

  const matching = (test: (at: number) => boolean): number[] =>
    rows.filter((row) => test(row.at.getTime())).map((row) => row.id);

  it("read back the instant, whichever text holds it and wherever the process is", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/Sao_Paulo";
    try {
      const read = await engine.session().execute(select(Visit).orderBy("id")).all();
      expect(read.map((row) => row.at)).toEqual(rows.map((row) => row.at));
    } finally {
      if (zone === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = zone;
    }
  });

  it("compare by the instant, whichever text holds it", async () => {
    for (const operand of INSTANTS) {
      for (const [op, holds] of Object.entries(COMPARE)) {
        const expected = matching((at) => holds(at, operand.getTime()));
        const label = `${op} ${operand.toISOString()}`;
        expect(await ids({ at: { [op]: operand } }), label).toEqual(expected);
        const flipped = (FLIPPED[op] ?? op) as "eq";
        expect(await ids(val(operand)[flipped](col("at"))), label).toEqual(expected);
      }
    }
  });

  it("compare a date column by the day, whichever text holds it", async () => {
    const midnights = rows.filter((row) => row.at.getTime() % DAY_MS === 0);
    const only = { id: { in: midnights.map((row) => row.id) } };
    for (const operand of INSTANTS.filter((at) => at.getTime() % DAY_MS === 0)) {
      for (const [op, holds] of Object.entries(COMPARE)) {
        const expected = midnights.filter((row) =>
          holds(row.at.getTime(), operand.getTime()),
        );
        expect(await ids({ ...only, day: { [op]: operand } }), op).toEqual(
          expected.map((row) => row.id),
        );
      }
    }
  });

  it("compare with a list and with a range", async () => {
    const [from, to] = [INSTANTS[1] as Date, INSTANTS[5] as Date];
    const listed = matching((at) => at === from.getTime() || at === to.getTime());
    expect(await ids({ at: { in: [from, to] } })).toEqual(listed);
    expect(await ids({ at: { notIn: [from, to] } })).toEqual(
      rows.map((row) => row.id).filter((id) => !listed.includes(id)),
    );
    expect(await ids({ at: { between: [from, to] } })).toEqual(
      matching((at) => at >= from.getTime() && at <= to.getTime()),
    );
  });

  it("walk the pages of a cursor with no row missing or repeated", async () => {
    const visits = new BaseRepository(Visit, engine.session());
    for (const orderBy of ["at", "day"] as const) {
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const page = await visits.cursorPaginate({
          cursor,
          limit: 1,
          orderBy,
          ascending: true,
        });
        seen.push(...page.items.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor !== null && seen.length <= rows.length);
      expect(seen.sort((a, b) => a - b)).toEqual(rows.map((row) => row.id));
    }
  });

  it("seek an index with both ends of a range", async () => {
    const [from, to] = [INSTANTS[3] as Date, INSTANTS[6] as Date];
    const plan = async (where: unknown): Promise<string> => {
      const query = sqlite.compile(select(Visit).where(where as never).node);
      const params = query.params.map((param) =>
        param instanceof Date ? param.toISOString() : param,
      );
      const steps = await engine
        .session()
        .raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, params)
        .all();
      return steps.map((step) => step.detail).join();
    };
    expect(await plan({ at: { gt: from, lt: to } })).toMatch(/SEARCH .*at>\? AND at<\?/);
    expect(await plan({ at: { between: [from, to] } })).toMatch(
      /SEARCH .*at>\? AND at<\?/,
    );
    expect(await plan({ at: to })).toMatch(/SEARCH .*at=\?/);
  });

  it("keep one comparison where one is enough", () => {
    const midnight = INSTANTS[1] as Date;
    const { sql: text, params } = sqlite.compile(
      select(Visit).where({ at: { gte: midnight, lt: new Date(+midnight + DAY_MS) } })
        .node,
    );
    expect(text).toMatch(/WHERE "at" >= \? AND "at" < \?$/);
    expect(params).toEqual(["2026-01-31", "2026-02-01"]);
  });
});

describe("the clock of the database on SQLite", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    await engine
      .session()
      .raw(
        "CREATE TABLE visits (id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, day TEXT DEFAULT CURRENT_DATE)",
      )
      .all();
  });

  it("writes the day the way a Date is written", async () => {
    const session = engine.session();
    await session
      .execute(insert(Visit).values({ id: 1, at: null, day: sql.currentDate() }))
      .rowsAffected();
    const [raw] = await session.raw<{ day: string }>("SELECT day FROM visits").all();
    expect(raw?.day).toMatch(/^\d{4}-\d\d-\d\dT00:00:00\.000Z$/);
  });

  it("writes a day, not a moment, when now() goes into a date column", async () => {
    class Touched extends Model {
      static override tablename = "visits";
      id = column.integer().primaryKey();
      at = column.datetime();
      day = column.date().onUpdate(sql.now());
    }
    const session = engine.session();
    const stored = async (): Promise<string | undefined> =>
      (await session.raw<{ day: string }>("SELECT day FROM visits").all())[0]?.day;
    await session
      .execute(insert(Touched).values({ id: 1, day: sql.now() }))
      .rowsAffected();
    expect(await stored()).toMatch(/T00:00:00\.000Z$/);
    await session.raw("UPDATE visits SET day = NULL").rowsAffected();
    await session
      .execute(update(Touched).set({ at: null }).where({ id: 1 }))
      .rowsAffected();
    expect(await stored()).toMatch(/T00:00:00\.000Z$/);
  });

  it("is spelled in a DEFAULT the way it is written at runtime", () => {
    const day = "(strftime('%Y-%m-%dT00:00:00.000Z', 'now'))";
    const spelled = (value: SqlExpression, type: "date" | "datetime") =>
      renderDefault({ kind: "expression", expression: value.expression }, "sqlite", {
        kind: type,
        meta: {},
      } as never);
    expect(spelled(sql.now(), "datetime")).toBe(
      "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    );
    expect(spelled(sql.now(), "date")).toBe(day);
    expect(spelled(sql.currentDate(), "date")).toBe(day);
  });

  it("finds the rows a default wrote as CURRENT_TIMESTAMP and CURRENT_DATE", async () => {
    const session = engine.session();
    await session.execute(insert(Visit).values({ id: 1 })).rowsAffected();
    const hour = 3_600_000;
    await session
      .raw(
        "INSERT INTO visits VALUES (2, datetime('now', '+1 hour'), date('now', '+1 day'))",
      )
      .rowsAffected();
    const count = async (where: unknown): Promise<number[]> =>
      (await session.execute(select(Visit).where(where as never)).all()).map((r) => r.id);
    expect(await count({ at: { gte: new Date(Date.now() - hour / 2) } })).toEqual([1, 2]);
    expect(await count({ at: { gt: sql.now() } })).toEqual([2]);
    expect(await count({ at: { lte: sql.now() } })).toEqual([1]);
    expect(await count({ day: sql.currentDate() })).toEqual([1]);
    expect(await count({ day: { gt: sql.currentDate() } })).toEqual([2]);
    expect(await count({ day: { in: [new Date()] } })).toEqual([1]);
  });
});

describe("a date compared with a moment on SQLite", () => {
  it("answers what the other databases do", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session.raw("CREATE TABLE moments (id INTEGER PRIMARY KEY, day TEXT)").all();
    await checkDayMoments(session, "moments");
    await engine.close();
  });
});
