/**
 * tempest-db-js — the SQL an upgrade would run, for someone else to run it.
 *
 * It is a whole script, not a list of changes: with the transactions, and with the
 * rows that record each revision, so a database migrated by a DBA is one the next
 * `upgrade` recognises.
 */

import type { Dialect } from "../url.js";
import { type PreparedRun, type RunContext, prepareRun } from "./apply.js";
import { quoteLiteral } from "./ddl-common.js";
import { rebuildSqliteTable, sameSqliteTable } from "./ddl-sqlite.js";
import type { Steps } from "./effects.js";
import { topoOrder } from "./graph.js";
import { splitStatements } from "./sql-text.js";
import { undeclaredObjects } from "./sqlite-rebuild.js";
import {
  type VersionTable,
  createVersionTableSql,
  findVersionTable,
  readApplied,
} from "./version-table.js";

/** End a statement, on the next line when it ends in a comment. */
function terminate(statement: string): string {
  const lastLine: string = statement.slice(statement.lastIndexOf("\n") + 1);
  return lastLine.includes("--") ? `${statement}\n;` : `${statement};`;
}

/** The statements of one migration, without the transaction around them. */
function* statementsOf(run: PreparedRun, dialect: Dialect): Steps<string[]> {
  const statements: string[] = [];
  for (const task of run.tasks) {
    if (task.kind === "sql") {
      statements.push(...splitStatements(task.sql, dialect).map(({ text }) => text));
    } else if (!sameSqliteTable(task.from, task.to)) {
      const restore: string[] = yield* undeclaredObjects(
        task.from,
        task.to,
        Object.keys(task.from.columns),
      );
      statements.push(...rebuildSqliteTable(task.from, task.to, { restore }));
    }
  }
  return statements;
}

/** Wrap a migration's statements in its transaction, where it has one. */
function inTransaction(
  run: PreparedRun,
  statements: readonly string[],
  dialect: Dialect,
): string[] {
  const body: readonly string[] = run.transactional
    ? [dialect === "sqlite" ? "BEGIN IMMEDIATE" : "BEGIN", ...statements, "COMMIT"]
    : statements;
  return run.foreignKeys === false
    ? ["PRAGMA foreign_keys=OFF", ...body, "PRAGMA foreign_keys=ON"]
    : [...body];
}

/**
 * Write the script that applies the pending migrations.
 *
 * It reads which revisions are applied and changes nothing.
 *
 * @param context The migrations, the dialect and the clock.
 * @returns The lines, one statement each; empty when nothing is pending.
 */
export function* upgradeScript(context: RunContext): Steps<string[]> {
  const { dialect, appliedAt } = context;
  const versions: VersionTable = yield* findVersionTable(dialect);
  const applied: Set<string> = new Set(
    (yield* readApplied(versions)).map((row) => row.revision),
  );
  const lines: string[] = [];
  for (const migration of topoOrder(context.migrations)) {
    if (applied.has(migration.revision)) continue;
    if (lines.length === 0) lines.push(terminate(createVersionTableSql(versions)));
    const run: PreparedRun = prepareRun(migration, "up", context, applied);
    const values: string = [
      migration.revision,
      appliedAt,
      migration.downRevision.join(","),
    ]
      .map(quoteLiteral)
      .join(", ");
    const statements: string[] = [
      ...(yield* statementsOf(run, dialect)),
      `INSERT INTO ${versions.name} (revision, applied_at, down_revision) VALUES (${values})`,
    ];
    lines.push(
      `-- ${migration.revision}${migration.label ? ` (${migration.label.replace(/\s+/g, " ")})` : ""}`,
      ...inTransaction(run, statements, dialect).map(terminate),
    );
    applied.add(migration.revision);
  }
  return lines;
}
