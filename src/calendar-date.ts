/** The length of a UTC day. */
const MS_PER_DAY: number = 86_400_000;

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

/**
 * Prepare a value to be compared with a `date` column.
 *
 * Storing a `Date` keeps its day, but comparing has to keep the time: `day < now`
 * includes today, and cutting `now` to its day would leave today out. Only an
 * operand at midnight UTC stands for a day.
 *
 * @param value The operand, already in stored representation.
 * @returns The operand, as a plain `Date` when it has a time of day.
 */
export function toComparable(value: unknown): unknown {
  if (!(value instanceof CalendarDate)) return value;
  return value.getTime() % MS_PER_DAY === 0 ? value : new Date(value);
}

/** Mark a value bound for a `date` column; anything but a `Date` passes through. */
export function toCalendarDate(value: unknown): unknown {
  return value instanceof Date ? new CalendarDate(value) : value;
}
