/**
 * tempest-db-js — the SQL an upgrade would run, for someone else to run it.
 *
 * It is a whole script, not a list of changes: with the transactions, and with the
 * rows that record each revision, so a database migrated by a DBA is one the next
 * `upgrade` recognises. The runner stops at the first error. Whatever runs a script may
 * not, so the script makes sure by itself that nothing is recorded that did not happen
 * (`script-sqlite.ts`, `script-postgres.ts`).
 */

import { type PreparedRun, type RunContext, prepareRun, schemaOf } from "./apply.js";
import { quoteLiteral } from "./ddl-common.js";
import type { Steps } from "./effects.js";
import { topoOrder } from "./graph.js";
import type { SchemaIR } from "./ir.js";
import { PostgresScript } from "./script-postgres.js";
import { SqliteScript } from "./script-sqlite.js";
import { splitStatements } from "./sql-text.js";
import {
  type VersionTable,
  createVersionTableSql,
  findVersionTable,
  readApplied,
} from "./version-table.js";

/** One migration of a script. */
export interface ScriptStep {
  readonly run: PreparedRun;
  /** The revisions that have to be recorded before it. */
  readonly needed: readonly string[];
  readonly appliedAt: string;
  /** The schema before it, as the history has it. */
  readonly before: SchemaIR;
  /** The schema after it. */
  readonly after: SchemaIR;
}

/** Writes migrations the way one database can run them on its own. */
export interface ScriptWriter {
  /** The first lines, complete: some are not SQL. */
  readonly head: readonly string[];
  /** The statements of one migration, without their semicolons. */
  migration(step: ScriptStep): Steps<string[]>;
}

/**
 * The script of a MySQL database.
 *
 * The `mysql` client stops at the first error, and there is no transaction to put
 * around a change of the schema.
 */
class MysqlScript implements ScriptWriter {
  readonly head: readonly string[] = [
    "-- Run this file with: mysql <database> < <this file>",
  ];

  constructor(private readonly versions: string) {}

  /** Write one migration. */
  *migration({ run, appliedAt }: ScriptStep): Steps<string[]> {
    const { revision, downRevision } = run.migration;
    const values: string = [revision, appliedAt, downRevision.join(",")]
      .map(quoteLiteral)
      .join(", ");
    return [
      ...run.tasks.flatMap((task) =>
        task.kind === "sql"
          ? splitStatements(task.sql, "mysql").map(({ text }) => text)
          : [],
      ),
      `INSERT INTO ${this.versions} (revision, applied_at, down_revision) VALUES (${values})`,
    ];
  }
}

/** Choose who writes the script. */
function* openWriter(versions: VersionTable, history: SchemaIR): Steps<ScriptWriter> {
  switch (versions.dialect) {
    case "sqlite":
      return yield* SqliteScript.open(versions.name, history);
    case "postgresql":
      return yield* PostgresScript.open(versions);
    case "mysql":
      return new MysqlScript(versions.name);
  }
}

/** End a statement, on the next line when it ends in a comment. */
function terminate(statement: string): string {
  const lastLine: string = statement.slice(statement.lastIndexOf("\n") + 1);
  return lastLine.includes("--") ? `${statement}\n;` : `${statement};`;
}

/**
 * Write the script that applies the pending migrations.
 *
 * It reads the database and changes nothing.
 *
 * @param context The migrations, the dialect and the clock.
 * @returns The lines, one statement each; empty when nothing is pending. The first ones
 *   are comments and commands for the client of the database.
 * @throws Error When the runner would refuse a migration for what the database has.
 */
export function* upgradeScript(context: RunContext): Steps<string[]> {
  const { dialect, appliedAt, migrations } = context;
  const versions: VersionTable = yield* findVersionTable(dialect);
  const applied: Set<string> = new Set(
    (yield* readApplied(versions)).map((row) => row.revision),
  );
  const pending = topoOrder(migrations).filter(({ revision }) => !applied.has(revision));
  if (pending.length === 0) return [];
  let before: SchemaIR = schemaOf(migrations, applied);
  const writer: ScriptWriter = yield* openWriter(versions, before);
  const lines: string[] = [...writer.head, terminate(createVersionTableSql(versions))];
  let previous: readonly string[] = [];
  for (const migration of pending) {
    const { revision, label, downRevision } = migration;
    const run: PreparedRun = prepareRun(migration, "up", context, applied);
    applied.add(revision);
    const after: SchemaIR = schemaOf(migrations, applied);
    const needed: string[] = [...new Set([...downRevision, ...previous])];
    const step: ScriptStep = { run, needed, appliedAt, before, after };
    lines.push(
      `-- ${revision}${label ? ` (${label.replace(/\s+/g, " ")})` : ""}`,
      ...(yield* writer.migration(step)).map(terminate),
    );
    before = after;
    previous = [revision];
  }
  return lines;
}
