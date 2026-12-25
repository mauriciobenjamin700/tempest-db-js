/**
 * tempest-db-js — comparing the days SQLite holds as text.
 *
 * A `date` column holds `2026-01-31T00:00:00.000Z`. Versions up to 0.11 kept the time
 * of the value as well, `CURRENT_DATE` writes `2026-01-31` and `CURRENT_TIMESTAMP`
 * writes `2026-01-31 10:00:00`. Every one of them starts with the day, so they all sort
 * from the bare day up to, and not including, the bare day after it. A comparison is
 * written with those two bounds: it finds the day in any form, and an index on the
 * column still answers it.
 */

import { CalendarDate, type Ordering, dayComparison } from "./calendar-date.js";
import { type SqlExpression, isSqlExpression, sql } from "./index.js";

/**
 * Where the texts of some whole days start, and where they end.
 *
 * @typeParam Bound The bounds: bare days, or the expressions that give them.
 */
export interface DayRange<Bound = string | SqlExpression> {
  /** The first day, which its texts are never before. */
  readonly start: Bound;
  /** The day after the last, which its texts are always before. */
  readonly end: Bound;
}

/**
 * How many ranges are worth asking for one by one.
 *
 * SQLite reads each with a seek of its own, and refuses an expression nested a
 * thousand deep.
 */
const MAX_RANGES = 64;

/** The current day, by the clock of the database. */
function today(): DayRange {
  return { start: sql.raw("CURRENT_DATE"), end: sql.raw("date('now', '+1 day')") };
}

/**
 * The texts that stand for the same day as an operand.
 *
 * @param operand The operand, in stored representation.
 * @returns The range, or `null` when the operand is not a day.
 */
export function dayRange(operand: unknown): DayRange | null {
  if (operand instanceof CalendarDate) {
    return { start: operand.toDay(), end: operand.nextDay() };
  }
  if (!isSqlExpression(operand)) return null;
  const { expression } = operand;
  return expression === "now" || expression === "current_date" ? today() : null;
}

/**
 * Order a day against an operand.
 *
 * @param operator The operator, with the column on the left.
 * @param operand The operand, in stored representation.
 * @returns The symbol and the bare day that give the same answer for a day in any
 *   form, or `null` when the operand is not a moment.
 */
export function dayBound(
  operator: Ordering,
  operand: unknown,
): { readonly symbol: ">=" | "<"; readonly bound: string | SqlExpression } | null {
  const range = dayRange(operand);
  if (!range) return null;
  let whole = operator;
  if (operand instanceof CalendarDate) whole = dayComparison(operator, operand).operator;
  else if (isSqlExpression(operand) && operand.expression === "now") {
    whole = operator === "lt" || operator === "lte" ? "lte" : "gt";
  }
  return {
    symbol: whole === "gt" || whole === "gte" ? ">=" : "<",
    bound: whole === "gt" || whole === "lte" ? range.end : range.start,
  };
}

/** The bare day of a rendered expression that holds one in any form. */
export const dayOf = (rendered: string): string => `substr(${rendered}, 1, 10)`;

/** A query that answers the bare days of one that answers days in any form. */
export const daysOf = (query: string): string =>
  `WITH "days"("day") AS (${query}) SELECT ${dayOf('"day"')} FROM "days"`;

/** The day after the one a rendered expression holds, in any form. */
const dayAfter = (rendered: string): string => `date(${rendered}, '+1 day')`;

/**
 * Write the condition that two expressions hold the same day, each in any form.
 *
 * @param left Renders the left side.
 * @param right Renders the right side.
 * @param indexed Whether both are columns. The bounds are then written for each, so
 *   that an index on either one can answer a join.
 * @returns The predicate. It is `NULL` when either side is.
 */
export function sameDay(
  left: () => string,
  right: () => string,
  indexed: boolean,
): string {
  const within = (one: () => string, other: () => string): string =>
    `${one()} >= ${dayOf(other())} AND ${one()} < ${dayAfter(other())}`;
  return indexed
    ? `${within(left, right)} AND ${within(right, left)}`
    : within(left, right);
}

/**
 * Order two expressions that hold a day, each in any form.
 *
 * @param operator The operator.
 * @param left Renders the left side.
 * @param right Renders the right side.
 * @returns The predicate.
 */
export function orderDays(
  operator: Ordering,
  left: () => string,
  right: () => string,
): string {
  const symbol = operator === "gt" || operator === "gte" ? ">=" : "<";
  const side = left();
  const after = operator === "gt" || operator === "lte";
  return `${side} ${symbol} ${after ? dayAfter(right()) : dayOf(right())}`;
}

/** Whether both ends of a range are texts, and not the clock of the database. */
function isWritten(range: DayRange): range is DayRange<string> {
  return typeof range.start === "string" && typeof range.end === "string";
}

/** Join the ranges of consecutive days, and drop the repeated ones. */
function mergeRanges(ranges: readonly DayRange<string>[]): DayRange<string>[] {
  const merged: DayRange<string>[] = [];
  const sorted = [...ranges].sort((a, b) => Number(a.start > b.start) || -1);
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      const end = range.end > last.end ? range.end : last.end;
      merged[merged.length - 1] = { start: last.start, end };
    } else merged.push(range);
  }
  return merged;
}

/**
 * Write the condition that a column falls on one of some days.
 *
 * It is `NULL` for a `NULL` column, like the equality it stands for, so its negation
 * is the `<>` and the `NOT IN` of SQL.
 *
 * Many days that do not touch are looked for within the span they cover instead: a
 * seek for each would be slower than reading the span, and a list that long does not
 * fit in one expression.
 *
 * @param ranges The days, at least one.
 * @param column Renders the column.
 * @param put Renders a value.
 * @returns The predicate, as terms to join with `OR`.
 */
export function onDays(
  ranges: readonly DayRange[],
  column: () => string,
  put: (value: unknown) => string,
): string[] {
  const within = ({ start, end }: DayRange): string =>
    `${column()} >= ${put(start)} AND ${column()} < ${put(end)}`;
  const written = ranges.filter(isWritten);
  const merged = mergeRanges(written);
  const clock = ranges.find((range) => !isWritten(range));
  const terms: string[] = [];
  const [first] = merged;
  const last = merged.at(-1);
  if (merged.length <= MAX_RANGES) terms.push(...merged.map(within));
  else if (first && last) {
    const days = [...new Set(written.map(({ start }) => start))];
    const span = within({ start: first.start, end: last.end });
    terms.push(`${span} AND substr(${column()}, 1, 10) IN (${days.map(put).join(", ")})`);
  }
  if (clock) terms.push(within(clock));
  return terms;
}
