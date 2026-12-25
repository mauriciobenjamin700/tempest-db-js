/**
 * tempest-db-js — one text per value, so two values can be compared or keyed.
 *
 * `===` tells two equal `Date`s apart, `JSON.stringify` throws on a `bigint`, turns
 * `NaN` and both infinities into `null`, and sees nothing inside an object with
 * private fields. Whoever compares a column's value, or uses one as a key, goes
 * through here instead.
 */

import { startOfDay } from "./calendar-date.js";
import {
  type Column,
  type ModelClass,
  columnsOf,
  isExpression,
  isSqlExpression,
  primaryKeyFilter,
} from "./index.js";

/** Spell out what JSON would drop, change or refuse, at any depth. */
function spell(this: Record<string, unknown>, key: string, encoded: unknown): unknown {
  const raw: unknown = this[key];
  if (typeof raw === "bigint") return String(raw);
  if (typeof raw === "number" && !Number.isFinite(raw)) return String(raw);
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? String(raw) : encoded;
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString("base64");
  return encoded;
}

/**
 * The text of a value: equal for equal content, whatever object carries it.
 *
 * `5` and `5n` share one, since a `bigInteger` key and the `integer` column that
 * points at it hold the same number. `undefined` reads as `null`.
 *
 * @param value The value, in its stored representation.
 * @returns The text.
 */
export function canonicalText(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return JSON.stringify(value, spell) ?? String(value);
}

/**
 * The text of a column's value, by what the column **stores**.
 *
 * A custom type is converted first, and a `date` loses its time: two values are the
 * same one when the database would hold the same thing for both. A SQL expression is
 * not a value of the type, and reads as itself.
 *
 * @param column The column.
 * @param value The value, as the row holds it.
 * @returns The text.
 */
export function fingerprint(column: Column<unknown>, value: unknown): string {
  if (isSqlExpression(value) || isExpression(value)) return canonicalText(value);
  const stored: unknown = column.codec ? column.codec.toDb(value) : value;
  const isDay: boolean = column.type.kind === "date" && stored instanceof Date;
  return canonicalText(isDay ? new Date(startOfDay(stored as Date)) : stored);
}

/**
 * The text of a primary key, for telling rows apart.
 *
 * @param model The model class.
 * @param key The key, or a row carrying it (see `primaryKeyFilter`).
 * @returns The text.
 */
export function keyText(model: ModelClass, key: unknown): string {
  const columns = columnsOf(model);
  return Object.entries(primaryKeyFilter(model, key))
    .map(
      ([name, value]) =>
        `${name}=${fingerprint(columns[name] as Column<unknown>, value)}`,
    )
    .join("&");
}
