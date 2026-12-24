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
export function createVersionTableSql(dialect: Dialect): string {
  const text: string = dialect === "mysql" ? "VARCHAR(255)" : "TEXT";
  return `CREATE TABLE IF NOT EXISTS ${quoteId(VERSION_TABLE, dialect)} (revision ${text} PRIMARY KEY, applied_at ${text} NOT NULL, down_revision ${text} NOT NULL)`;
}

/** Whether the version table exists, asked without creating it. */
function* versionTableExists(dialect: Dialect): Steps<boolean> {
  switch (dialect) {
    case "sqlite": {
      const rows = yield* query(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
        [VERSION_TABLE],
      );
      return rows.length > 0;
    }
    case "postgresql": {
      const rows = yield* query<{ present: unknown }>(
        "SELECT to_regclass($1) IS NOT NULL AS present",
        [quoteId(VERSION_TABLE, dialect)],
      );
      return rows[0]?.present === true;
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
 * @param dialect The dialect.
 * @returns The revisions, in no particular order.
 */
export function* readApplied(dialect: Dialect): Steps<AppliedRevision[]> {
  if (!(yield* versionTableExists(dialect))) return [];
  const rows = yield* query<{
    revision: unknown;
    applied_at: unknown;
    down_revision: unknown;
  }>(
    `SELECT revision, applied_at, down_revision FROM ${quoteId(VERSION_TABLE, dialect)}`,
  );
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
  dialect: Dialect,
): Steps<void> {
  const values: string = [1, 2, 3].map((at) => placeholder(at, dialect)).join(", ");
  yield* query(
    `INSERT INTO ${quoteId(VERSION_TABLE, dialect)} (revision, applied_at, down_revision) VALUES (${values})`,
    [node.revision, appliedAt, node.downRevision.join(",")],
  );
}

/** Forget a revision that was reverted. */
export function* forgetRevision(revision: string, dialect: Dialect): Steps<void> {
  yield* query(
    `DELETE FROM ${quoteId(VERSION_TABLE, dialect)} WHERE revision = ${placeholder(1, dialect)}`,
    [revision],
  );
}
