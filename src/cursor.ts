/**
 * tempest-db-js — the cursor of a keyset page: what it carries, and the condition
 * that resumes after it.
 */

import {
  type Column,
  type Dialect,
  type WhereArg,
  type WhereInput,
  and,
  cast,
  decodeColumnValue,
  encodeColumnValue,
  or,
  val,
} from "./index.js";

/** Raised when a cursor is not one this repository produced. */
export class InvalidCursor extends Error {
  constructor(reason: string) {
    super(`Invalid pagination cursor: ${reason}`);
    this.name = "InvalidCursor";
  }
}

/** Payload carried inside a cursor. */
interface CursorPayload {
  readonly v: 1;
  /** The ordering keys of the last row seen. */
  readonly k: Record<string, unknown>;
  /** The watermark of the pull this page belongs to, in epoch milliseconds. */
  readonly s?: unknown;
}

/** Prefix of the result aliases carrying an instant as the database spells it. */
export const EXACT_PREFIX = "__cursor_";

/** The instants `Date.parse` cannot read: PostgreSQL's infinities, SQLite's numbers. */
const UNPARSED_INSTANT: RegExp = /^-?(infinity|\d+(\.\d+)?)$/;

/**
 * Whether a cursor has to carry this column as the database's own text.
 *
 * PostgreSQL stores microseconds and `now()` fills them in, while a `Date` holds
 * milliseconds: a boundary that went through a `Date` lands before or after its own
 * row, and the walk repeats that page or skips the rest of the tie. SQLite compares
 * the text itself, and `CURRENT_TIMESTAMP` spells an instant differently from a bound
 * `Date`: `2026-01-31 10:00:00` sorts before every `2026-01-31T...`. `CURRENT_DATE`
 * does the same to a `date` column.
 *
 * @param column The ordering column.
 * @param dialect The database being read.
 * @returns True for an instant of either, and for a day of SQLite.
 */
export function needsExactText(column: Column<unknown>, dialect: Dialect): boolean {
  const { kind } = column.type;
  if (dialect === "sqlite" && kind === "date") return true;
  return dialect !== "mysql" && (kind === "timestamp" || kind === "datetime");
}

/**
 * Encode the ordering-key values of a row into an opaque cursor.
 *
 * JSON writes `Infinity` and `NaN` as `null`, which here means a null column, so they
 * travel by name.
 *
 * @param columns The model's columns, for per-column encoding.
 * @param keys The ordering keys this page is using.
 * @param row The last row of the page, with the exact text of the keys that need it.
 * @returns The cursor.
 */
export function encodeCursor(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  row: Record<string, unknown>,
): string {
  const k: Record<string, unknown> = {};
  for (const key of keys) {
    const exact = row[`${EXACT_PREFIX}${key}`];
    const value =
      exact === undefined
        ? encodeColumnValue(columns[key] as Column<unknown>, row[key])
        : exact;
    k[key] = typeof value === "number" && !Number.isFinite(value) ? String(value) : value;
  }
  return writePayload({ v: 1, k });
}

/**
 * Read one key of a cursor back into its column's type.
 *
 * @param key The property name, for the error.
 * @param column The ordering column.
 * @param raw What the cursor carries.
 * @returns The value.
 * @throws InvalidCursor When the value is not one the column can hold.
 */
function decodeKey(key: string, column: Column<unknown>, raw: unknown): unknown {
  const reason = `${JSON.stringify(key)} is not a value of its column`;
  const structured =
    column.codec !== null || column.type.kind === "json" || column.type.kind === "array";
  if (raw !== null && typeof raw === "object" && !structured) {
    throw new InvalidCursor(reason);
  }
  let value: unknown;
  try {
    value = decodeColumnValue(column, raw);
  } catch {
    throw new InvalidCursor(reason);
  }
  if (value instanceof Date && Number.isNaN(value.getTime())) {
    throw new InvalidCursor(reason);
  }
  return value;
}

/**
 * Open a cursor.
 *
 * @param cursor The opaque cursor.
 * @returns Its payload.
 * @throws InvalidCursor When it is malformed or of another version.
 */
function readPayload(cursor: string): CursorPayload {
  let payload: CursorPayload;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursor("not a cursor this repository produced");
  }
  if (payload === null || typeof payload !== "object" || payload.v !== 1) {
    throw new InvalidCursor("unknown cursor version");
  }
  if (payload.k === null || typeof payload.k !== "object") {
    throw new InvalidCursor("it carries no ordering keys");
  }
  return payload;
}

/** Pack a payload into an opaque cursor. */
function writePayload(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Put the watermark of a pull into the cursor of its next page.
 *
 * @param cursor The cursor.
 * @param serverTime The watermark the first page read.
 * @returns The cursor carrying it.
 */
export function withServerTime(cursor: string, serverTime: Date): string {
  return writePayload({ ...readPayload(cursor), s: serverTime.getTime() });
}

/**
 * The watermark a cursor carries.
 *
 * @param cursor The opaque cursor.
 * @returns The watermark, or `null` for a cursor written before they carried one.
 * @throws InvalidCursor When the cursor is malformed, or what it carries is not an
 *   instant.
 */
export function serverTimeOf(cursor: string): Date | null {
  const { s } = readPayload(cursor);
  if (s === undefined) return null;
  const serverTime = new Date(typeof s === "number" ? s : Number.NaN);
  if (Number.isNaN(serverTime.getTime())) {
    throw new InvalidCursor("its server time is not an instant");
  }
  return serverTime;
}

/**
 * Read a cursor back into native key values.
 *
 * @param columns The model's columns, for per-column decoding.
 * @param keys The ordering keys this page is using.
 * @param cursor The opaque cursor.
 * @param dialect The database being read.
 * @returns The key values, coerced to their column types. An instant that needs its
 *   exact text comes back as an expression built from that text in the database.
 * @throws InvalidCursor When the cursor is malformed, of another version, or was
 *   produced for a different ordering.
 */
export function decodeCursor(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  cursor: string,
  dialect: Dialect,
): Record<string, unknown> {
  const payload = readPayload(cursor);
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    if (!(key in payload.k)) {
      throw new InvalidCursor(
        `it does not carry ${JSON.stringify(key)} — the ordering changed between pages`,
      );
    }
    const column = columns[key] as Column<unknown>;
    const raw = payload.k[key];
    if (raw === null || !needsExactText(column, dialect)) {
      values[key] = decodeKey(key, column, raw);
      continue;
    }
    if (
      typeof raw !== "string" ||
      (Number.isNaN(Date.parse(raw)) && !UNPARSED_INSTANT.test(raw))
    ) {
      throw new InvalidCursor(`${JSON.stringify(key)} is not an instant`);
    }
    const text = cast(val(raw), "text");
    const type = column.type.meta?.withTimezone === true ? "timestamptz" : "timestamp";
    values[key] = dialect === "sqlite" ? text : cast(text, type);
  }
  return values;
}

/**
 * The `where` fragment for "strictly after the row this cursor points at".
 *
 * Written as `a <= v AND (a < v OR rest)`, the same rows as the shorter
 * `a < v OR (a = v AND rest)`. The difference is the bound standing on its own: an
 * index on the ordering columns can seek to it, where the shorter form is a filter
 * over every row of the pages already read. A row-value comparison
 * (`(a, b) < (v, w)`) would do too, but SQLite's support for it varies by version.
 *
 * No comparison is true for a null, so a column that accepts one needs the nulls
 * placed by hand: PostgreSQL sorts them above every value, the other databases
 * below. A `notNull` column keeps the plain form.
 *
 * @param columns The model's columns.
 * @param keys The ordering keys, most significant first.
 * @param values The key values of the last row of the previous page.
 * @param ascending Whether the page is ordered ascending.
 * @param dialect The database being read.
 * @returns A condition selecting rows strictly after that one.
 */
export function afterCursor<Row>(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  values: Record<string, unknown>,
  ascending: boolean,
  dialect: Dialect,
): WhereArg<Row> {
  const [strictly, orEqual] = ascending ? ["gt", "gte"] : ["lt", "lte"];
  const nullsLast: boolean = (dialect === "postgresql") === ascending;
  const on = (key: string, condition: Record<string, unknown>): WhereInput<Row> =>
    ({ [key]: condition }) as WhereInput<Row>;
  const build = (index: number): WhereArg<Row> => {
    const key = keys[index] as string;
    const value = values[key];
    const rest = index === keys.length - 1 ? null : build(index + 1);
    if (value === null || value === undefined) {
      const beyond = nullsLast ? on(key, { in: [] }) : on(key, { isNull: false });
      return rest ? or<Row>(beyond, and<Row>(on(key, { isNull: true }), rest)) : beyond;
    }
    const { notNull, primaryKey } = (columns[key] as Column<unknown>).flags;
    const nullsFollow: boolean = nullsLast && !notNull && !primaryKey;
    const orNull = (condition: WhereInput<Row>): WhereArg<Row> =>
      nullsFollow ? or<Row>(condition, on(key, { isNull: true })) : condition;
    const beyond = orNull(on(key, { [strictly as string]: value }));
    if (!rest) return beyond;
    return and<Row>(
      orNull(on(key, { [orEqual as string]: value })),
      or<Row>(beyond, rest),
    );
  };
  return build(0);
}
