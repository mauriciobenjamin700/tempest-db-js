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
  /** The day, as `YYYY-MM-DD`. */
  toDay(): string {
    return this.toISOString().slice(0, 10);
  }
}

/** Mark a value bound for a `date` column; anything but a `Date` passes through. */
export function toCalendarDate(value: unknown): unknown {
  return value instanceof Date ? new CalendarDate(value) : value;
}
