/**
 * tempest-db-js — the table that records which revisions a database has.
 */

import type { Dialect } from "../url.js";
import { quoteId } from "./ddl-common.js";
import { type Steps, query } from "./effects.js";
import type { RevisionNode } from "./graph.js";

/** The table's name, in every dialect. */
export const VERSION_TABLE = "tempest_db_js_migrations";

/** One applied revision, as recorded. */
export interface AppliedRevision {
  readonly revision: string;
  readonly appliedAt: string;
  readonly downRevision: readonly string[];
}

/**
 * The version table of one schema.
 *
 * It is found once and then named in full. On PostgreSQL an unqualified name goes
 * through the whole `search_path`: with `tenant, public` the table of `public` would
 * answer for a tenant that has none, and nothing would be applied to it. A migration
 * may also change the `search_path` before the row that records it is written.
 */
export interface VersionTable {
  readonly dialect: Dialect;
  /** Its name as written in SQL, with its schema where there is one. */
  readonly name: string;
  /** The PostgreSQL schema migrations run in, or `null`. */
  readonly schema: string | null;
}

/**
 * Name the version table of the schema new tables go to.
 *
 * @param dialect The dialect.
 * @returns The table, whether it exists or not.
 */
export function* findVersionTable(dialect: Dialect): Steps<VersionTable> {
  const name: string = quoteId(VERSION_TABLE, dialect);
  if (dialect !== "postgresql") return { dialect, name, schema: null };
  const [row] = yield* query<{ schema: unknown }>("SELECT current_schema() AS schema");
  const schema: string | null = typeof row?.schema === "string" ? row.schema : null;
  return {
    dialect,
    name: schema === null ? name : `${quoteId(schema, dialect)}.${name}`,
    schema,
  };
}

/** The n-th (1-based) placeholder for the dialect (`$n` on PostgreSQL, `?` else). */
function placeholder(index: number, dialect: Dialect): string {
  return dialect === "postgresql" ? `$${index}` : "?";
}

/**
 * The statement that creates the version table.
 *
 * MySQL cannot index an unbounded `TEXT` primary key, so the columns are `VARCHAR`
 * there.
 */
export function createVersionTableSql({ dialect, name }: VersionTable): string {
  const text: string = dialect === "mysql" ? "VARCHAR(255)" : "TEXT";
  return `CREATE TABLE IF NOT EXISTS ${name} (revision ${text} PRIMARY KEY, applied_at ${text} NOT NULL, down_revision ${text} NOT NULL)`;
}

/** Whether the version table exists, asked without creating it. */
function* versionTableExists({ dialect, schema }: VersionTable): Steps<boolean> {
  switch (dialect) {
    case "sqlite": {
      const rows = yield* query(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
        [VERSION_TABLE],
      );
      return rows.length > 0;
    }
    case "postgresql": {
      const rows = yield* query(
        "SELECT 1 AS present FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2",
        [schema, VERSION_TABLE],
      );
      return rows.length > 0;
    }
    case "mysql": {
      const rows = yield* query(
        "SELECT 1 AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?",
        [VERSION_TABLE],
      );
      return rows.length > 0;
    }
  }
}

/**
 * Read the applied revisions.
 *
 * A database no migration ever touched has no version table, and asking what is
 * applied does not create one.
 *
 * @param table The version table.
 * @returns The revisions, in no particular order.
 */
export function* readApplied(table: VersionTable): Steps<AppliedRevision[]> {
  if (!(yield* versionTableExists(table))) return [];
  const rows = yield* query<{
    revision: unknown;
    applied_at: unknown;
    down_revision: unknown;
  }>(`SELECT revision, applied_at, down_revision FROM ${table.name}`);
  return rows.map((row) => ({
    revision: String(row.revision),
    appliedAt: String(row.applied_at),
    downRevision: String(row.down_revision ?? "")
      .split(",")
      .filter((parent) => parent.length > 0),
  }));
}

/** Record a revision as applied. */
export function* recordRevision(
  node: RevisionNode,
  appliedAt: string,
  { dialect, name }: VersionTable,
): Steps<void> {
  const values: string = [1, 2, 3].map((at) => placeholder(at, dialect)).join(", ");
  yield* query(
    `INSERT INTO ${name} (revision, applied_at, down_revision) VALUES (${values})`,
    [node.revision, appliedAt, node.downRevision.join(",")],
  );
}

/** Forget a revision that was reverted. */
export function* forgetRevision(
  revision: string,
  { dialect, name }: VersionTable,
): Steps<void> {
  yield* query(`DELETE FROM ${name} WHERE revision = ${placeholder(1, dialect)}`, [
    revision,
  ]);
}
