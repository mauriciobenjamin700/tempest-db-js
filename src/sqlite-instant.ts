/**
 * tempest-db-js — the texts SQLite holds for one instant.
 *
 * SQLite has no type for a moment, so a column holds text and compares it as text.
 * This package writes `2026-01-31T10:00:00.000Z`. `CURRENT_TIMESTAMP`, the default of
 * many existing tables, writes `2026-01-31 10:00:00`, and `CURRENT_DATE` writes
 * `2026-01-31`. A space sorts before a `T`, so within one day every row in the second
 * form comes before every one in the first, whatever the time of either.
 *
 * What is needed to compare such a column by the instant lives here. A condition keeps
 * one bound on the bare column on each side, so an index on it can still be used.
 */

import { CalendarDate } from "./calendar-date.js";
import { type SqlExpression, isSqlExpression, sql } from "./index.js";

/** The length of a UTC day. */
const MS_PER_DAY: number = 86_400_000;

/** `2026-01-31 10:00:00`, with no zone. SQLite's own functions write UTC. */
const CLOCK_TEXT: RegExp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/;

/**
 * One instant, in each form a column may hold it.
 *
 * @typeParam Text The forms: texts, or the expressions that give them.
 */
export interface InstantTexts<Text = string | SqlExpression> {
  /** The way this package writes it. */
  readonly exact: Date | SqlExpression;
  /** The way `CURRENT_TIMESTAMP` writes it, without the fraction of the second. */
  readonly clock: Text;
  /** Where its day starts in the first form, and ends in the others. */
  readonly dayStart: Text;
  /** The way `CURRENT_DATE` writes it, when it is a midnight. */
  readonly day: Text | null;
  /** Whether it falls on a second, so that `clock` is all of it. */
  readonly whole: boolean;
}

/** Today, in each form. */
function today(exact: SqlExpression): InstantTexts {
  return {
    exact,
    clock: sql.raw("strftime('%Y-%m-%d 00:00:00', 'now')"),
    dayStart: sql.raw("strftime('%Y-%m-%dT', 'now')"),
    day: sql.raw("CURRENT_DATE"),
    whole: true,
  };
}

/** The current instant, in each form. */
function now(exact: SqlExpression): InstantTexts {
  return {
    exact,
    clock: sql.raw("CURRENT_TIMESTAMP"),
    dayStart: sql.raw("strftime('%Y-%m-%dT', 'now')"),
    day: null,
    whole: false,
  };
}

/**
 * Spell an operand in every form a column may hold it.
 *
 * @param operand The operand, in stored representation.
 * @returns The forms, or `null` when the operand is not an instant.
 */
export function instantTexts(operand: unknown): InstantTexts | null {
  if (isSqlExpression(operand)) {
    if (operand.expression === "now") return now(operand);
    return operand.expression === "current_date" ? today(operand) : null;
  }
  if (!(operand instanceof Date) || Number.isNaN(operand.getTime())) return null;
  return dateTexts(
    operand instanceof CalendarDate ? new CalendarDate(operand.toDay()) : operand,
  );
}

/**
 * Spell a moment in every form a column may hold it.
 *
 * @param exact The moment.
 * @returns The forms.
 */
export function dateTexts(exact: Date): InstantTexts<string> {
  const [day, time] = exact.toISOString().split("T") as [string, string];
  return {
    exact,
    clock: `${day} ${time.slice(0, 8)}`,
    dayStart: `${day}T`,
    day: exact.getTime() % MS_PER_DAY === 0 ? day : null,
    whole: exact.getTime() % 1000 === 0,
  };
}

/**
 * Every text that stands for the same instant as an operand.
 *
 * @param operand The operand, in stored representation.
 * @returns The values to look for: the operand alone when it is not an instant.
 */
export function sameInstant(operand: unknown): readonly unknown[] {
  const at = instantTexts(operand);
  if (!at) return [operand];
  const texts: unknown[] = [at.exact];
  if (at.whole) texts.push(at.clock);
  if (at.day !== null) texts.push(at.day);
  return texts;
}

/**
 * Order a column against an instant.
 *
 * A row of another day falls on the right side in any form. Within the day, the forms
 * are kept apart by `dayStart` and each is compared with the instant in its own form.
 * At midnight there is nothing within the day to keep apart, and the bare day is the
 * bound.
 *
 * @param operator `gt`, `gte`, `lt` or `lte`.
 * @param operand The operand, in stored representation.
 * @param column Renders the column.
 * @param put Renders a value.
 * @returns The predicate, or `null` when the operand is not an instant.
 */
export function orderInstant(
  operator: "gt" | "gte" | "lt" | "lte",
  operand: unknown,
  column: () => string,
  put: (value: unknown) => string,
): string | null {
  const at = instantTexts(operand);
  if (!at) return null;
  const is = (symbol: string, value: unknown): string =>
    `${column()} ${symbol} ${put(value)}`;
  if (operand instanceof CalendarDate) {
    const upTo = operator === "gt" || operator === "lte";
    const day = new Date(operand.getTime() + (upTo ? MS_PER_DAY : 0));
    const bound = new CalendarDate(day).toDay();
    return is(operator === "gt" || operator === "gte" ? ">=" : "<", bound);
  }
  switch (operator) {
    case "gt":
      return `${is(">", at.clock)} AND (${is(">", at.exact)} OR ${is("<", at.dayStart)})`;
    case "gte":
      if (at.day !== null) return is(">=", at.day);
      return `${is(at.whole ? ">=" : ">", at.clock)} AND (${is(">=", at.exact)} OR ${is("<", at.dayStart)})`;
    case "lt":
      if (at.day !== null) return is("<", at.day);
      return `${is("<", at.exact)} AND (${is(at.whole ? "<" : "<=", at.clock)} OR ${is(">=", at.dayStart)})`;
    case "lte":
      return `${is("<=", at.exact)} AND (${is("<=", at.clock)} OR ${is(">=", at.dayStart)})`;
  }
}

/**
 * Read an instant from the text of a column.
 *
 * `CURRENT_TIMESTAMP` writes UTC and does not say so, and JavaScript takes a text like
 * that for the time of the process.
 *
 * @param text The text SQLite holds.
 * @returns The instant.
 */
export function readInstant(text: string): Date {
  return new Date(CLOCK_TEXT.test(text) ? `${text.replace(" ", "T")}Z` : text);
}
