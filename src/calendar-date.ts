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

/** Operators that ask which day it is, rather than what comes before or after. */
const DAY_OPERATORS: ReadonlySet<string> = new Set(["eq", "ne", "in", "notIn"]);

/**
 * Prepare a value to be compared with a `date` column.
 *
 * A day never equals a moment within it, so an equality asks for the day: whoever
 * stored a `Date` finds the row with the same `Date`. An ordering has to keep the
 * time: `day < now` includes today, and cutting `now` to its day would leave today
 * out.
 *
 * @param value The operand, already in stored representation.
 * @param operator The operator it belongs to, when there is one.
 * @returns The operand, as a plain `Date` when its time of day counts.
 */
export function toComparable(value: unknown, operator?: string): unknown {
  if (!(value instanceof CalendarDate)) return value;
  if (operator !== undefined && DAY_OPERATORS.has(operator)) return value;
  return value.getTime() % MS_PER_DAY === 0 ? value : new Date(value);
}

/** Mark a value bound for a `date` column; anything but a `Date` passes through. */
export function toCalendarDate(value: unknown): unknown {
  return value instanceof Date ? new CalendarDate(value) : value;
}
