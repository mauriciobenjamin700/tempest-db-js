/**
 * tempest-db-js — PL/pgSQL the PostgreSQL migrations are written with.
 *
 * What has to look at the catalog before it acts runs in a `DO` block. Every look-up
 * here is bound to `current_schema()`, where a migration creates things. A plain
 * `'"users"'::regclass` or `DROP TYPE IF EXISTS` goes through the whole
 * `search_path`, and in a database with several schemas finds what belongs to
 * another one.
 */

import { quoteId, quoteLiteral } from "./ddl-common.js";

/** Quote an identifier. */
export const id = (name: string): string => quoteId(name, "postgresql");

/** The text `"schema"."name"` for something in the current schema, as an expression. */
export const qualified = (name: string): string =>
  `format('%I.%I', current_schema(), ${quoteLiteral(name)})`;

/** The object id of a table of the current schema, as an expression; it must exist. */
export const regclass = (table: string): string => `${qualified(table)}::regclass`;

/** A SQL array of the names, sorted the way {@link constrainedColumns} sorts them. */
export function sortedNames(columns: readonly string[]): string {
  const names: string[] = columns.map((name) => `(${quoteLiteral(name)}::text)`);
  return `(SELECT array_agg(v ORDER BY v) FROM (VALUES ${names.join(", ")}) AS w(v))`;
}

/** The sorted columns a `pg_constraint` row covers. */
export const constrainedColumns =
  "(SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))";

/**
 * Wrap statements that have to look at the catalog first.
 *
 * The quotes around the block are a word none of the names inside it contains.
 *
 * @param declare The variables, each ending in a semicolon; empty for none.
 * @param body The statements.
 */
export function block(declare: string, body: string): string {
  const text: string = nested(declare, body);
  let tag = "tempest";
  while (text.includes(`$${tag}$`)) tag += "_";
  return `DO $${tag}$ ${text} $${tag}$`;
}

/** The same statements as a block inside another one. */
export function nested(declare: string, body: string): string {
  return `${declare.length > 0 ? `DECLARE ${declare} ` : ""}BEGIN ${body} END`;
}
