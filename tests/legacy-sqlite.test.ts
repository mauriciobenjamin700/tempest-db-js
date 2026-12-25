import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDialect } from "../src/dialect.js";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  aliased,
  and,
  belongsTo,
  caseWhen,
  col,
  column,
  createEngine,
  customType,
  exists,
  hasMany,
  insert,
  join,
  loadRelations,
  max,
  min,
  not,
  scalar,
  select,
  sql,
  update,
} from "../src/index.js";

const lowered = customType({
  base: () => column.text(),
  toDb: (text: string) => text.toLowerCase(),
  fromDb: (text: string) => text.toUpperCase(),
});

class Old extends Model {
  static override tablename = "old";
  id = column.integer().primaryKey();
  small = column.smallInteger();
  whole = column.integer();
  wide = column.bigInteger();
  amount = column.numeric(10, 2);
  ratio = column.real();
  exact = column.double();
  short = column.varchar(10);
  long = column.text();
  flag = column.boolean();
  day = column.date();
  at = column.datetime();
  hour = column.time();
  key = column.uuid();
  state = column.enum("draft", "open", "shut");
  data = column.json<unknown>();
  bytes = column.blob();
  code = lowered();
}

/** What 0.11.3 generated for that model. */
const TABLE = `CREATE TABLE "old" (
  "id" INTEGER NOT NULL, "small" INTEGER, "whole" INTEGER, "wide" INTEGER,
  "amount" NUMERIC, "ratio" REAL, "exact" REAL, "short" TEXT, "long" TEXT,
  "flag" INTEGER, "day" TEXT, "at" TEXT, "hour" TEXT, "key" TEXT, "state" TEXT,
  "data" TEXT, "bytes" BLOB, "code" TEXT, PRIMARY KEY ("id")
)`;

/** The columns that order, each with the literals 0.11.3 stored and what they mean. */
const ORDERED: Readonly<Record<string, readonly (readonly [string, unknown])[]>> = {
  small: [
    ["1", 1],
    ["2", 2],
    ["10", 10],
  ],
  whole: [
    ["-5", -5],
    ["7", 7],
    ["100000", 100000],
  ],
  wide: [
    ["2", 2n],
    ["10", 10n],
    ["9007199254740993", 9007199254740993n],
  ],
  amount: [
    ["'5.00'", "5.00"],
    ["'10.10'", "10.10"],
    ["'9999.99'", "9999.99"],
  ],
  ratio: [
    ["0.5", 0.5],
    ["2.0", 2],
    ["10.25", 10.25],
  ],
  exact: [
    ["0.30000000000000004", 0.30000000000000004],
    ["2.0", 2],
    ["1.0e+21", 1e21],
  ],
  short: [
    ["'a'", "a"],
    ["'b'", "b"],
    ["'ca'", "ca"],
  ],
  long: [
    ["'10'", "10"],
    ["'9'", "9"],
    ["'x''y'", "x'y"],
  ],
  at: [
    ["'2026-01-30T23:59:59.999Z'", new Date("2026-01-30T23:59:59.999Z")],
    ["'2026-01-31T15:30:00.000Z'", new Date("2026-01-31T15:30:00.000Z")],
    ["'2026-01-31T15:30:00.001Z'", new Date("2026-01-31T15:30:00.001Z")],
  ],
  hour: [
    ["'08:00:00'", "08:00:00"],
    ["'10:30:00'", "10:30:00"],
    ["'23:00:00'", "23:00:00"],
  ],
};

/** The columns that are only told apart. */
const DISTINCT: Readonly<Record<string, readonly (readonly [string, unknown])[]>> = {
  flag: [
    ["1", true],
    ["0", false],
  ],
  key: [
    ["'0b1f7b1e-0000-4000-8000-000000000001'", "0b1f7b1e-0000-4000-8000-000000000001"],
    ["'0b1f7b1e-0000-4000-8000-000000000002'", "0b1f7b1e-0000-4000-8000-000000000002"],
  ],
  state: [
    ["'draft'", "draft"],
    ["'shut'", "shut"],
  ],
  bytes: [
    ["x'01'", new Uint8Array([1])],
    ["x'0102'", new Uint8Array([1, 2])],
  ],
  code: [
    ["'ab'", "AB"],
    ["'cd'", "CD"],
  ],
};

/** The JSON texts 0.11.3 stored, and what each reads as. */
const JSON_TEXTS: readonly (readonly [string, unknown])[] = [
  ["42.0", 42],
  ["-3.0", -3],
  ["1.5", 1.5],
  ["0.1", 0.1],
  ["1.0e+15", 1e15],
  ["1.0e-05", 0.00001],
  ["1.0e+21", 1e21],
  ["0.0", 0],
  ["abc", "abc"],
  ['say "hi"', 'say "hi"'],
  ["", ""],
  ["1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"],
  ['{"a":1}', { a: 1 }],
  ['[1,"x"]', [1, "x"]],
];

/** The days of the rows of `day`: 0.11 stored the moment it was given. */
const DAYS: readonly string[] = [
  "2026-01-30T23:59:59.999Z",
  "2026-01-31T00:00:00.000Z",
  "2026-01-31T15:30:00.000Z",
  "2026-01-31",
  "2026-01-31 10:00:00",
  "2026-02-01T00:00:00.000Z",
  "2026-02-01T08:00:00.000Z",
  "2026-02-10T12:00:00.000Z",
];

/** Midnight of the day a text is in. */
const midnight = (text: string): number => Date.parse(text.slice(0, 10));

describe("a SQLite file written by 0.11.3", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;

  const fill = async (name: string, literals: readonly string[]): Promise<void> => {
    await session.raw('DELETE FROM "old"').all();
    for (const [index, literal] of literals.entries()) {
      await session
        .raw(`INSERT INTO "old" ("id", "${name}") VALUES (${index + 1}, ${literal})`)
        .all();
    }
    await session.raw(`INSERT INTO "old" ("id") VALUES (${literals.length + 1})`).all();
  };

  const ids = async (where: unknown): Promise<number[]> =>
    (
      await session
        .execute(
          select(Old, ["id"])
            .where(where as never)
            .orderBy("id"),
        )
        .all()
    ).map((row) => row.id);

  /** The ids of the values a test holds for. */
  const matching = <T>(values: readonly T[], test: (value: T) => boolean): number[] =>
    values.flatMap((value, index) => (test(value) ? [index + 1] : []));

  beforeAll(async () => {
    engine = createEngine("sqlite://:memory:");
    session = engine.session();
    await session.raw(TABLE).all();
  });

  afterAll(async () => {
    await engine.close();
  });

  for (const [name, rows] of Object.entries({ ...ORDERED, ...DISTINCT })) {
    it(`reads and finds a ${name} by the value read`, async () => {
      await fill(
        name,
        rows.map(([literal]) => literal),
      );
      const values = rows.map(([, value]) => value);
      const read = await session.execute(select(Old).orderBy("id")).all();
      const own = read.map((row) => (row as Record<string, unknown>)[name]);
      expect(own.slice(0, -1).map((value) => [value])).toEqual(
        values.map((value) => [value]),
      );
      expect(own.at(-1)).toBeNull();
      for (const [index, value] of values.entries()) {
        const others = values.map((_, at) => at + 1).filter((id) => id !== index + 1);
        expect(await ids({ [name]: value })).toEqual([index + 1]);
        expect(await ids({ [name]: { ne: value } })).toEqual(others);
        expect(await ids({ [name]: { in: [value] } })).toEqual([index + 1]);
        expect(await ids({ [name]: { notIn: [value] } })).toEqual(others);
        expect(await ids(not({ [name]: value }))).toEqual(others);
      }
      expect(await ids({ [name]: { in: values } })).toHaveLength(values.length);
      expect(await ids({ [name]: { notIn: values } })).toEqual([]);
    });
  }

  for (const [name, rows] of Object.entries(ORDERED)) {
    it(`orders a ${name}`, async () => {
      const shuffled = [...rows].reverse();
      await fill(
        name,
        shuffled.map(([literal]) => literal),
      );
      const place = shuffled.map((row) => rows.indexOf(row));
      for (const [at, [, value]] of rows.entries()) {
        expect(await ids({ [name]: { lt: value } })).toEqual(
          matching(place, (p) => p < at),
        );
        expect(await ids({ [name]: { lte: value } })).toEqual(
          matching(place, (p) => p <= at),
        );
        expect(await ids({ [name]: { gt: value } })).toEqual(
          matching(place, (p) => p > at),
        );
        expect(await ids({ [name]: { gte: value } })).toEqual(
          matching(place, (p) => p >= at),
        );
        expect(await ids({ [name]: { between: [value, rows[1]?.[1]] } })).toEqual(
          matching(place, (p) => p >= at && p <= 1),
        );
      }
      const sorted = await session
        .execute(
          select(Old, ["id"])
            .where({ [name]: { isNull: false } } as never)
            .orderBy(name as "id"),
        )
        .all();
      expect(sorted.map((row) => row.id)).toEqual([3, 2, 1]);
    });
  }

  it("finds a JSON value by the value read, and a boolean by what it was", async () => {
    await fill(
      "data",
      JSON_TEXTS.map(([text]) => `'${text.replaceAll("'", "''")}'`),
    );
    const read = await session.execute(select(Old).orderBy("id")).all();
    expect(read.map((row) => row.data)).toEqual([
      ...JSON_TEXTS.map(([, value]) => value),
      null,
    ]);
    for (const [index, [text, value]] of JSON_TEXTS.entries()) {
      const others = JSON_TEXTS.map((_, at) => at + 1).filter((id) => id !== index + 1);
      expect(await ids({ data: value }), text).toEqual([index + 1]);
      expect(await ids({ data: { ne: value } }), text).toEqual(others);
      expect(await ids({ data: { in: [value, "no such"] } }), text).toEqual([index + 1]);
      expect(await ids({ data: { notIn: [value] } }), text).toEqual(others);
    }

    await fill("data", ["'1.0'", "'0.0'", "'true'", "'false'", "'1'"]);
    expect(await ids({ data: true })).toEqual([1, 3]);
    expect(await ids({ data: false })).toEqual([2, 4]);
    expect(await ids({ data: 1 })).toEqual([1, 5]);
    expect(await ids({ data: { ne: true } })).toEqual([2, 4, 5]);
    expect(await ids({ data: { in: [true, false] } })).toEqual([1, 2, 3, 4]);
    expect(await ids({ data: { notIn: [true, false] } })).toEqual([5]);
  });

  describe("a date column that holds times", () => {
    const NOONS: readonly Date[] = [...DAYS, "2026-02-05T12:00:00.000Z"].map(
      (text) => new Date(text.includes(" ") ? `${text.replace(" ", "T")}Z` : text),
    );

    beforeAll(async () => {
      await fill(
        "day",
        DAYS.map((text) => `'${text}'`),
      );
    });

    it("reads the day, by which the row is found again", async () => {
      const read = await session.execute(select(Old).orderBy("id")).all();
      expect(read.map((row) => row.day)).toEqual([
        ...DAYS.map((text) => new Date(midnight(text))),
        null,
      ]);
    });

    it("compares by the day, with any moment of it", async () => {
      const days = DAYS.map(midnight);
      for (const operand of NOONS) {
        const day = midnight(operand.toISOString());
        const moment = operand.getTime();
        const label = operand.toISOString();
        const expected: Record<string, number[]> = {
          eq: matching(days, (own) => own === day),
          ne: matching(days, (own) => own !== day),
          lt: matching(days, (own) => own < moment),
          lte: matching(days, (own) => own <= moment),
          gt: matching(days, (own) => own > moment),
          gte: matching(days, (own) => own >= moment),
        };
        for (const [op, found] of Object.entries(expected)) {
          expect(await ids({ day: { [op]: operand } }), `${op} ${label}`).toEqual(found);
          expect(await ids(not({ day: { [op]: operand } } as never)), label).toEqual(
            matching(days, () => true).filter((id) => !found.includes(id)),
          );
        }
        for (const other of NOONS) {
          const listed = [day, midnight(other.toISOString())];
          const found = matching(days, (own) => listed.includes(own));
          expect(await ids({ day: { in: [operand, other] } })).toEqual(found);
          expect(await ids({ day: { notIn: [operand, other] } })).toEqual(
            matching(days, (own) => !listed.includes(own)),
          );
          expect(await ids({ day: { between: [operand, other] } })).toEqual(
            matching(days, (own) => own >= moment && own <= other.getTime()),
          );
        }
      }
    });

    it("answers NULL for a list that has one, like SQL does", async () => {
      const day = new Date("2026-01-31T00:00:00.000Z");
      expect(await ids({ day: { in: [day, null] } })).toEqual([2, 3, 4, 5]);
      expect(await ids({ day: { notIn: [day, null] } })).toEqual([]);
      expect(await ids({ day: { in: [] } })).toEqual([]);
    });

    it("takes a list of any length", async () => {
      const spread = (count: number): Date[] =>
        Array.from({ length: count }, (_, i) => new Date(Date.UTC(1950, 0, 1 + i * 3)));
      const day = new Date("2026-01-31T09:00:00.000Z");
      for (const count of [2, 63, 64, 65, 20_000]) {
        const list = [...spread(count), day];
        expect(await ids({ day: { in: list } }), String(count)).toEqual(
          matching(DAYS, (text) =>
            list.some((own) => midnight(own.toISOString()) === midnight(text)),
          ),
        );
        expect(await ids({ day: { notIn: list } })).toEqual(
          matching(DAYS, (text) =>
            list.every((own) => midnight(own.toISOString()) !== midnight(text)),
          ),
        );
      }
    });

    it("seeks an index for a day, for a list, and for a range", async () => {
      await session.raw('CREATE INDEX "by_day" ON "old" ("day", "id")').all();
      const day = new Date("2026-01-31T09:00:00.000Z");
      const far = new Date("2027-01-31T09:00:00.000Z");
      const plan = async (where: unknown): Promise<string> => {
        const query = getDialect("sqlite").compile(
          select(Old).where(where as never).node,
        );
        const steps = await session
          .raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, query.params)
          .all();
        return steps.map((step) => step.detail).join();
      };
      const range = /SEARCH .*INDEX by_day \(day>\? AND day<\?\)/;
      expect(await plan({ day })).toMatch(range);
      expect(await plan({ day: { in: [day, far] } })).toMatch(range);
      expect(await plan({ day: { between: [day, far] } })).toMatch(range);
      expect(await plan({ day: { gte: day } })).toMatch(
        /SEARCH .*INDEX by_day \(day>\?\)/,
      );
      const many = Array.from({ length: 100 }, (_, i) => new Date(Date.UTC(2020, i * 2)));
      expect(await plan({ day: { in: many } })).toMatch(range);
      await session.raw('DROP INDEX "by_day"').all();
    });

    it("compares today by the clock of the database", async () => {
      await session
        .raw(
          `INSERT INTO "old" ("id", "day") VALUES (90, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           (91, date('now', '+1 day')), (92, CURRENT_DATE), (93, date('now', '-1 day'))`,
        )
        .all();
      const recent = async (day: unknown): Promise<number[]> =>
        await ids({ id: { gte: 90 }, day });
      expect(await recent(sql.currentDate())).toEqual([90, 92]);
      expect(await recent(sql.now())).toEqual([90, 92]);
      expect(await recent({ ne: sql.currentDate() })).toEqual([91, 93]);
      expect(await recent({ lt: sql.now() })).toEqual([90, 92, 93]);
      expect(await recent({ gte: sql.now() })).toEqual([91]);
      expect(await recent({ gte: sql.currentDate() })).toEqual([90, 91, 92]);
      expect(await recent({ lt: sql.currentDate() })).toEqual([93]);
      expect(await recent({ in: [new Date()] })).toEqual([90, 92]);
      await session.raw('DELETE FROM "old" WHERE "id" >= 90').all();
    });

    describe("wherever the column is compared", () => {
      class Shift extends Model {
        static override tablename = "shifts";
        id = column.integer().primaryKey();
        room = column.integer();
        on = column.date().name("on_day");
        note = column.text();
      }
      const noon = new Date("2026-01-31T12:00:00.000Z");

      beforeAll(async () => {
        await session
          .raw(
            'CREATE TABLE "shifts" ("id" INTEGER PRIMARY KEY, "room" INTEGER, "on_day" TEXT, "note" TEXT)',
          )
          .all();
        await session
          .raw(
            `INSERT INTO "shifts" VALUES (1, 1, '2026-01-31T08:00:00.000Z', 'a'),
             (2, 1, '2026-02-01', 'b'), (3, 2, '2026-01-30T00:00:00.000Z', 'c'), (4, 2, NULL, 'd')`,
          )
          .all();
        await session
          .raw('CREATE UNIQUE INDEX "slot" ON "shifts" ("room", "on_day")')
          .all();
      });

      it("in a HAVING and in a CASE", async () => {
        const groups = async (having: unknown): Promise<(number | null)[]> =>
          (
            await session
              .execute(
                select(Shift)
                  .aggregate(["room"], { first: min("on"), last: max("on") })
                  .having(having as never)
                  .orderBy("room"),
              )
              .all()
          ).map((row) => row.room);
        expect(await groups({ first: noon })).toEqual([1]);
        expect(await groups({ last: { gt: noon } })).toEqual([1]);
        expect(await groups({ last: { lte: noon } })).toEqual([2]);
        expect(await groups({ first: { ne: noon } })).toEqual([2]);
        const rows = await session
          .execute(
            select(Shift, ["id"])
              .compute({ hit: caseWhen([[{ on: noon }, 1]], 0) })
              .orderBy("id"),
          )
          .all();
        expect(rows.map((row) => row.hit)).toEqual([1, 0, 0, 0]);
      });

      it("in a join, with an index on either side", async () => {
        const query = join(Old, "o")
          .innerJoin(Shift, "s", { "o.day": "s.on" })
          .orderBy("o.id");
        const rows = await session.execute(query).all();
        expect(rows.map(({ o, s }) => [o.id, s.id])).toEqual([
          [1, 3],
          [2, 1],
          [3, 1],
          [4, 1],
          [5, 1],
          [6, 2],
          [7, 2],
        ]);
        await session.raw('CREATE INDEX "by_day" ON "old" ("day")').all();
        const { sql: text } = getDialect("sqlite").compile(query.node);
        const steps = await session
          .raw<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`)
          .all();
        expect(steps.map((step) => step.detail).join()).toMatch(
          /SEARCH o .*INDEX by_day \(day>\? AND day<\?\)/,
        );
        await session.raw('DROP INDEX "by_day"').all();
      });

      it("with another column, and with a subquery", async () => {
        const other = async (condition: unknown): Promise<number[]> =>
          (
            await session
              .execute(
                join(Old, "o")
                  .innerJoin(Shift, "s", { "o.id": "s.id" })
                  .where(condition as never)
                  .orderBy("o.id"),
              )
              .all()
          ).map(({ o }) => o.id);
        await session
          .raw(`UPDATE "shifts" SET "on_day" = '2026-01-30' WHERE "id" = 1`)
          .all();
        expect(await other(col("o.day").eq(col("s.on")))).toEqual([1]);
        expect(await other(col("o.day").ne(col("s.on")))).toEqual([2, 3]);
        expect(await other(col("o.day").lt(col("s.on")))).toEqual([2]);
        expect(await other(col("o.day").lte(col("s.on")))).toEqual([1, 2]);
        expect(await other(col("o.day").gt(col("s.on")))).toEqual([3]);
        expect(await other(col("o.day").gte(col("s.on")))).toEqual([1, 3]);
        await session
          .raw(`UPDATE "shifts" SET "on_day" = '2026-01-31T08:00:00.000Z' WHERE "id" = 1`)
          .all();

        const days = select(Shift, ["on"])
          .where({ on: { isNull: false } })
          .asSubquery("on");
        expect(await ids({ day: { in: days } })).toEqual([1, 2, 3, 4, 5, 6, 7]);
        expect(await ids({ day: { notIn: days } })).toEqual([8]);
        const all = select(Shift, ["on"]).asSubquery("on");
        expect(await ids({ day: { notIn: all } })).toEqual([]);
        const last = select(Shift)
          .aggregate([], { last: max("on") })
          .asSubquery("last");
        expect(await ids({ day: { in: last } })).toEqual([6, 7]);
        const latest = scalar(select(Shift).aggregate([], { last: max("on") }));
        expect(await ids(col("day").eq(latest))).toEqual([6, 7]);
        expect(await ids(col("day").gt(latest))).toEqual([8]);
        const inner = aliased(Shift, "x");
        const same = select(inner).where(
          and({ note: "a" }, col("x.on").eq(col("old.day"))) as never,
        );
        expect(await ids(exists(same))).toEqual([2, 3, 4, 5]);
      });

      it("in the predicate of an upsert, and in an update", async () => {
        const write = (note: string, when: Date) =>
          session
            .execute(
              insert(Shift)
                .values({ id: 1, note })
                .onConflictDoUpdate(["id"], { note }, { updateWhere: { on: when } }),
            )
            .rowsAffected();
        expect(await write("no", new Date("2026-02-01T00:00:00.000Z"))).toBe(0);
        expect(await write("yes", noon)).toBe(1);
        const renamed = update(Shift).set({ note: "a" }).where({ on: noon });
        expect(await session.execute(renamed).rowsAffected()).toBe(1);
      });

      it("in loadRelations, whatever time either side carries", async () => {
        const rows = [{ id: 1, when: noon }];
        const [row] = await loadRelations(session, rows, {
          shift: belongsTo(() => Shift, { localKey: "when", foreignKey: "on" }),
          days: hasMany(() => Old, { localKey: "when", foreignKey: "day" }),
        });
        expect(row?.shift?.id).toBe(1);
        expect(row?.days.map((own) => own.id)).toEqual([2, 3, 4, 5]);
      });

      it("in the pages of a cursor", async () => {
        const repo = new BaseRepository(Old, session);
        const seen: number[] = [];
        let cursor: string | null = null;
        do {
          const page = await repo.cursorPaginate({
            cursor,
            limit: 2,
            orderBy: "day",
            ascending: true,
          });
          seen.push(...page.items.map((own) => own.id));
          cursor = page.nextCursor;
        } while (cursor !== null && seen.length < 20);
        expect(seen).toEqual([9, 1, 4, 5, 2, 3, 6, 7, 8]);
      });

      it("except in a conflict, until the rows are normalized", async () => {
        const repo = new BaseRepository(Shift, session);
        await session
          .raw(`INSERT INTO "shifts" VALUES (5, 1, '2026-01-31T09:00:00.000Z', 'later')`)
          .all();
        const normalize = `UPDATE "shifts" SET "on_day" = substr("on_day", 1, 10) || 'T00:00:00.000Z' WHERE "on_day" NOT LIKE '%T00:00:00.000Z'`;
        await expect(session.raw(normalize).all()).rejects.toThrow(/UNIQUE/);
        const twice = await session
          .raw(
            `SELECT "room", substr("on_day", 1, 10) AS "day", group_concat("id") AS "ids" FROM "shifts" WHERE "room" IS NOT NULL AND "on_day" IS NOT NULL GROUP BY "room", substr("on_day", 1, 10) HAVING count(*) > 1`,
          )
          .all();
        expect(twice).toEqual([{ room: 1, day: "2026-01-31", ids: "1,5" }]);
        await session
          .raw(
            `DELETE FROM "shifts" WHERE "room" IS NOT NULL AND "on_day" IS NOT NULL AND "id" NOT IN (SELECT max("id") FROM "shifts" GROUP BY "room", substr("on_day", 1, 10))`,
          )
          .all();
        await session.raw(normalize).all();
        await repo.bulkUpsert([{ id: 9, room: 1, on: noon, note: "new" }], {
          conflictColumns: ["room", "on"],
        });
        expect(
          (await repo.list({ room: 1 })).map((own) => [own.id, own.on, own.note]).sort(),
        ).toEqual([
          [2, new Date("2026-02-01T00:00:00.000Z"), "b"],
          [9, new Date("2026-01-31T00:00:00.000Z"), "new"],
        ]);
        expect(await repo.list({ on: { isNull: true } } as never)).toHaveLength(1);
      });
    });
  });
});
