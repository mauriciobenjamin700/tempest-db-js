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
  type ColumnTypeKind,
  type ModelClass,
  columnsOf,
  isExpression,
  isSqlExpression,
  primaryKeyFilter,
} from "./index.js";
import { narrowInteger } from "./numbers.js";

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
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object") return String(value);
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
  const values = primaryKeyFilter(model, key);
  let text = "";
  for (const name of Object.keys(values)) {
    const value: string = fingerprint(columns[name] as Column<unknown>, values[name]);
    text += `${text === "" ? "" : "&"}${name}=${value}`;
  }
  return text;
}

/**
 * What tells a value apart from any other of its column; compare with `Object.is`.
 *
 * A value that cannot change in place stands for itself. Only an object has to be
 * spelled out: the one in the row may be changed later without being replaced.
 */
export type Mark = string | number | bigint | boolean | null;

/** Mark a value of a type that is not an object. */
function markScalar(column: Column<unknown>, value: unknown): Mark {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return value + 0;
    case "bigint":
      return narrowInteger(value);
    default:
      return `\0${fingerprint(column, value)}`;
  }
}

/** The types a row holds as something other than an object. */
const SCALAR_KINDS: ReadonlySet<ColumnTypeKind> = new Set<ColumnTypeKind>([
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "double",
  "varchar",
  "text",
  "char",
  "boolean",
  "time",
  "uuid",
  "enum",
]);

/** A column of a model, and how its values are marked. */
export interface MarkedColumn {
  readonly name: string;
  /** Mark a value; `undefined` reads as `null`. */
  readonly mark: (value: unknown) => Mark;
}

/** The marked columns per model, in the order they are declared. */
const markedCache = new WeakMap<ModelClass, readonly MarkedColumn[]>();

/** Choose how the values of a column are marked. */
function markerOf(column: Column<unknown>): (value: unknown) => Mark {
  const { kind } = column.type;
  if (column.codec === null && SCALAR_KINDS.has(kind)) {
    return (value) => markScalar(column, value);
  }
  const instant: boolean =
    column.codec === null && (kind === "datetime" || kind === "timestamp");
  return (value) =>
    instant && value instanceof Date ? value.getTime() : fingerprint(column, value);
}

/**
 * The columns of a model with the function that marks their values.
 *
 * @param model The model class.
 * @returns The columns.
 */
export function markedColumns(model: ModelClass): readonly MarkedColumn[] {
  const cached = markedCache.get(model);
  if (cached) return cached;
  const columns = Object.entries(columnsOf(model)).map(([name, column]): MarkedColumn => {
    const mark = markerOf(column);
    return {
      name,
      mark: (value) => (value === undefined || value === null ? null : mark(value)),
    };
  });
  markedCache.set(model, columns);
  return columns;
}
