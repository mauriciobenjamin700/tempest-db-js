import { hasBrand } from "./brand.js";

/** The length of a UTC day. */
const MS_PER_DAY: number = 86_400_000;

/** The mark of a {@link CalendarDate}. */
const CALENDAR_DATE = Symbol.for("tempest-db-js.calendar-date");

/**
 * A `Date` on its way to a `date` column.
 *
 * A `date` column reads back as midnight UTC of its day, so the day to store is the
 * UTC one. A plain `Date` cannot say that: postgres.js 3 binds it as a
 * `timestamptz` and the server takes the day in the **session's** zone, which west
 * of Greenwich is the day before. The builder knows the column and the driver
 * knows the wire, so this type carries the fact from one to the other. Everywhere
 * else it is a `Date` like any other.
 */
export class CalendarDate extends Date {
  /** Recognise an instance of another copy of the library. See {@link hasBrand}. */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return hasBrand(value, CALENDAR_DATE);
  }

  /** The mark {@link hasBrand} looks for. */
  get [CALENDAR_DATE](): true {
    return true;
  }

  /** The day, as `YYYY-MM-DD`. */
  toDay(): string {
    return this.toISOString().slice(0, 10);
  }

  /** The day after, as `YYYY-MM-DD`. */
  nextDay(): string {
    return new CalendarDate(this.getTime() + MS_PER_DAY).toDay();
  }
}

/** Whether a value is a moment with a time of day, and not the midnight of one. */
export function isWithinDay(value: unknown): value is Date {
  return value instanceof Date && value.getTime() % MS_PER_DAY !== 0;
}

/** The midnight that starts the day of a moment, in UTC, as a timestamp. */
export function startOfDay(moment: Date): number {
  return Math.floor(moment.getTime() / MS_PER_DAY) * MS_PER_DAY;
}

/** An operator that orders its two sides. */
export type Ordering = "gt" | "gte" | "lt" | "lte";

/**
 * Turn the comparison of a day with a moment into the comparison of two days.
 *
 * A day stands for its midnight, so `day < noon` holds for the day of that noon and
 * `day >= noon` does not. Left to the database, the moment loses its time when the
 * parameter is taken for a `date`, and moves by the zone of the session when it is
 * taken for a `timestamptz`.
 *
 * @param operator The operator, with the day on the left.
 * @param moment The other side.
 * @returns The operator and the day that give the same answer.
 */
export function dayComparison(
  operator: Ordering,
  moment: Date,
): { readonly operator: Ordering; readonly day: CalendarDate } {
  const day = new CalendarDate(startOfDay(moment));
  if (!isWithinDay(moment)) return { operator, day };
  return { operator: operator === "lt" || operator === "lte" ? "lte" : "gt", day };
}

/** Mark a value bound for a `date` column; anything but a `Date` passes through. */
export function toCalendarDate(value: unknown): unknown {
  return value instanceof Date ? new CalendarDate(value) : value;
}
