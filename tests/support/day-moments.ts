import { expect } from "vitest";
import {
  type AsyncSession,
  Model,
  caseWhen,
  cast,
  col,
  column,
  fn,
  insert,
  join,
  max,
  not,
  select,
  val,
} from "../../src/index.js";

/** The days the rows hold; the last row holds none. */
const DAYS = ["2026-01-30", "2026-01-31", "2026-02-01"].map((day) => Date.parse(day));

/** Moments at both ends of a day and inside it, where a zone moves the day. */
const MOMENTS: readonly Date[] = [
  "2026-01-30T23:59:59.999Z",
  "2026-01-31T00:00:00.000Z",
  "2026-01-31T00:00:00.001Z",
  "2026-01-31T01:00:00.000Z",
  "2026-01-31T12:00:00.000Z",
  "2026-01-31T23:59:59.999Z",
  "2026-02-01T00:00:00.000Z",
].map((text) => new Date(text));

const DAY_MS = 86_400_000;

/**
 * Compare a `date` column with moments, in every operator, against what JavaScript
 * answers for the midnight each day stands for.
 *
 * @param session A session on an empty table of the name given.
 * @param tablename The table, with an integer `id` and a `date` column `day`.
 */
export async function checkDayMoments(
  session: AsyncSession,
  tablename: string,
): Promise<void> {
  class Dated extends Model {
    static override tablename = tablename;
    id = column.integer().primaryKey();
    day = column.date();
  }
  const values = [...DAYS.map((day) => new Date(day)), null];
  await session
    .execute(insert(Dated).values(values.map((day, index) => ({ id: index + 1, day }))))
    .rowsAffected();

  const ids = async (where: unknown): Promise<number[]> =>
    (
      await session
        .execute(
          select(Dated)
            .where(where as never)
            .orderBy("id"),
        )
        .all()
    ).map((row) => row.id);
  const matching = (test: (day: number) => boolean): number[] =>
    DAYS.flatMap((day, index) => (test(day) ? [index + 1] : []));

  for (const moment of MOMENTS) {
    const at = moment.getTime();
    const day = Math.floor(at / DAY_MS) * DAY_MS;
    const expected: Record<string, number[]> = {
      eq: matching((own) => own === day),
      ne: matching((own) => own !== day),
      lt: matching((own) => own < at),
      lte: matching((own) => own <= at),
      gt: matching((own) => own > at),
      gte: matching((own) => own >= at),
    };
    for (const [op, found] of Object.entries(expected)) {
      const label = `${op} ${moment.toISOString()}`;
      const where = { day: { [op]: moment } } as never;
      expect(await ids(where), label).toEqual(found);
      expect(await ids(not(where)), `not ${label}`).toEqual(
        matching(() => true).filter((id) => !found.includes(id)),
      );
      const joined = await session
        .execute(
          join(Dated, "a")
            .innerJoin(Dated, "b", { "a.day": "b.day" })
            .where({ "b.day": { [op]: moment } } as never)
            .orderBy("a.id"),
        )
        .all();
      expect(
        joined.map(({ a }) => a.id),
        `join ${label}`,
      ).toEqual(found);
      const grouped = await session
        .execute(
          select(Dated)
            .aggregate(["id"], { last: max("day") })
            .having({ last: { [op]: moment } } as never)
            .orderBy("id"),
        )
        .all();
      expect(
        grouped.map((row) => row.id),
        `having ${label}`,
      ).toEqual(found);
      for (const made of [
        col("day"),
        cast("day", "date"),
        fn.coalesce("day", val(new Date(0))),
        caseWhen([[{ id: { lte: DAYS.length } }, col("day")]], val(new Date(3_600_000))),
      ]) {
        const compare = made as unknown as Record<string, (other: unknown) => unknown>;
        const got = await ids(compare[op]?.call(made, moment));
        expect(
          got.filter((id) => id <= DAYS.length),
          `computed ${label}`,
        ).toEqual(found);
      }
    }
    for (const other of MOMENTS) {
      const until = other.getTime();
      const last = Math.floor(until / DAY_MS) * DAY_MS;
      expect(await ids({ day: { between: [moment, other] } })).toEqual(
        matching((own) => own >= at && own <= until),
      );
      expect(await ids({ day: { in: [moment, other] } })).toEqual(
        matching((own) => own === day || own === last),
      );
      expect(await ids({ day: { notIn: [moment, other] } })).toEqual(
        matching((own) => own !== day && own !== last),
      );
    }
  }
}
