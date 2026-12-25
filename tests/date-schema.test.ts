import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  BaseRepository,
  Model,
  check,
  col,
  column,
  createEngine,
  index,
  insert,
  not,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

const at = (text: string): Date => new Date(`2026-01-${text}Z`);

/** Days after the 10th, and only one row of a room from noon of the 15th on. */
class Slot extends Model {
  static override tablename = "date_schema_slots";
  id = column.integer().primaryKey();
  room = column.integer().notNull();
  day = column.date();
  note = column.text();
  static override tableArgs = () => [
    check({ day: { gt: at("10T12:00:00"), gte: at("10T00:00:00") } }, { name: "after" }),
    check(
      {
        day: { between: [at("10T01:00:00"), at("20T12:00:00")], gt: at("05T00:00:00") },
      },
      { name: "within" },
    ),
    check(val(at("20T23:00:00")).gte(col("day")), { name: "until" }),
    check(not({ day: { in: [at("13T09:00:00"), at("14T00:00:00")] } }), { name: "out" }),
    check({ day: { ne: at("12T18:00:00") } }, { name: "other" }),
    index(["room"], { unique: true, where: { day: { gte: at("15T12:00:00") } } }),
  ];
}

const DATABASES: readonly (readonly [string, string | undefined])[] = [
  ["sqlite", "sqlite://:memory:"],
  ["postgresql", url],
];

for (const [name, target] of DATABASES) {
  describe.skipIf(!target)(`a moment in the schema of a date column, on ${name}`, () => {
    let engine: AsyncEngine;
    let slots: BaseRepository<typeof Slot>;

    beforeAll(async () => {
      engine = createEngine(target as string);
      const session = engine.session();
      const table = reflectTable(Slot);
      await session.raw('DROP TABLE IF EXISTS "date_schema_slots"').all();
      const operations = [
        { kind: "create_table", table, name: table.name } as const,
        ...table.indexes.map(
          (own) => ({ kind: "create_index", table: table.name, index: own }) as const,
        ),
      ];
      const texts = operations.flatMap((op) => renderOperation(op, name as "sqlite"));
      for (const text of new Set(texts)) await session.raw(text).all();
      slots = new BaseRepository(Slot, session);
    });

    afterAll(async () => {
      await engine.session().raw('DROP TABLE IF EXISTS "date_schema_slots"').all();
      await engine.close();
    });

    it("lets in the days a query with the same filter finds", async () => {
      const allowed: string[] = [];
      for (let day = 4; day <= 22; day++) {
        const text = String(day).padStart(2, "0");
        const row = { id: day, room: day, day: at(`${text}T08:00:00`) };
        await slots.create(row).then(
          () => allowed.push(text),
          (error: Error) => expect(String(error)).toMatch(/check/i),
        );
      }
      expect(allowed).toEqual(["11", "15", "16", "17", "18", "19", "20"]);
    });

    it("finds the partial index by the filter written the same way", async () => {
      const write = (id: number, room: number, day: Date) =>
        engine
          .session()
          .execute(
            insert(Slot)
              .values({ id, room, day, note: "new" })
              .onConflictDoUpdate(
                ["room"],
                { note: "again" },
                { indexWhere: { day: { gte: at("15T12:00:00") } } },
              ),
          )
          .rowsAffected();
      await write(101, 16, at("17T00:00:00"));
      await write(102, 15, at("15T00:00:00"));
      const rows = await slots.list({ room: { in: [15, 16] } });
      expect(rows.map((row) => [row.id, row.note]).sort()).toEqual([
        [102, "new"],
        [15, null],
        [16, "again"],
      ]);
    });
  });
}
