/**
 * tempest-db-js — portable SQL expression rendering.
 *
 * A `sql.now()` / `sql.uuidv4()` token is dialect-neutral in the AST and in the
 * migration IR; this is the single place it becomes concrete SQL. Kept in its own
 * module (types only, no runtime imports) so both the query dialect and the DDL
 * renderer share one mapping instead of drifting apart.
 */

import type { Dialect } from "./url.js";

/** The dialect-neutral expression tokens (the non-fragment `PortableExpression`s). */
export type PortableToken = "now" | "current_date" | "current_time" | "uuidv4";

/** The current day, as SQLite holds it. */
const SQLITE_TODAY = "strftime('%Y-%m-%dT00:00:00.000Z', 'now')";

/**
 * Render a reference to the incoming row of an upsert.
 *
 * PostgreSQL and SQLite expose it as the `excluded` pseudo-table; MySQL has no
 * such table and spells the same idea as `VALUES(col)` inside
 * `ON DUPLICATE KEY UPDATE`.
 *
 * @param column The already-quoted column identifier.
 * @param bare The column name without quoting, for MySQL's `VALUES()` form.
 * @param dialect The target dialect.
 * @returns The SQL text.
 */
export function renderExcluded(column: string, bare: string, dialect: Dialect): string {
  return dialect === "mysql" ? `VALUES(${bare})` : `excluded.${column}`;
}

/**
 * Render a portable expression token to SQL for the dialect.
 *
 * SQLite stores a text and compares it as one, so an instant has to come out exactly
 * as this package binds a `Date`: `CURRENT_TIMESTAMP` writes `2026-01-31 10:00:00`,
 * which sorts before `2026-01-31T00:00:00.000Z` and which JavaScript reads in the
 * time zone of the process. A day is a midnight there, `now()` in a `date` column
 * included: the other databases drop the time on their own.
 *
 * @param token The dialect-neutral token.
 * @param dialect The target dialect.
 * @param kind The type of the column it is written to, when it is one.
 * @returns The SQL text for that token.
 */
export function renderPortableToken(
  token: PortableToken,
  dialect: Dialect,
  kind?: string,
): string {
  switch (token) {
    case "now":
      if (dialect === "postgresql") return "now()";
      if (dialect === "mysql") return "CURRENT_TIMESTAMP";
      return kind === "date" ? SQLITE_TODAY : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    case "current_date":
      return dialect === "sqlite" ? SQLITE_TODAY : "CURRENT_DATE";
    case "current_time":
      return "CURRENT_TIME";
    case "uuidv4":
      if (dialect === "postgresql") return "gen_random_uuid()";
      if (dialect === "mysql") return "(UUID())";
      return "(lower(hex(randomblob(16))))";
  }
}
