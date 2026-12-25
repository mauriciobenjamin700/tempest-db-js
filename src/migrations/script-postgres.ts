/**
 * tempest-db-js — the script of an upgrade on PostgreSQL.
 *
 * PostgreSQL refuses everything after the first error of a transaction, so a migration
 * that fails leaves nothing. `psql` goes on with the next one, though, and says it went
 * well at the end. The script tells it to stop, and each migration looks for itself at
 * whether the ones before it are there.
 */

import { advisoryLockKey } from "./apply.js";
import { quoteLiteral } from "./ddl-common.js";
import { type Steps, query } from "./effects.js";
import { block } from "./postgres-sql.js";
import type { ScriptStep, ScriptWriter } from "./script.js";
import { splitStatements } from "./sql-text.js";
import type { VersionTable } from "./version-table.js";

/** Stop with a message when a condition is true. */
const raiseIf = (condition: string, message: string): string =>
  `IF ${condition} THEN RAISE EXCEPTION USING MESSAGE = ${quoteLiteral(message)}; END IF;`;

/** Writes the script of a PostgreSQL database. */
export class PostgresScript implements ScriptWriter {
  private constructor(
    readonly head: readonly string[],
    private readonly versions: VersionTable,
  ) {}

  /**
   * Read what the script has to know about the database.
   *
   * @param versions The version table.
   */
  static *open(versions: VersionTable): Steps<PostgresScript> {
    const [row] = yield* query<{ path: string | null }>(
      "SELECT array_to_string(ARRAY(SELECT quote_ident(name) FROM unnest(current_schemas(false)) WITH ORDINALITY AS s(name, at) ORDER BY at), ', ') AS path",
    );
    return new PostgresScript(
      [
        "-- Run this file with: psql <database url> -f <this file>",
        "-- Another client does not know the next line. Remove it, and have it stop at the first error.",
        "\\set ON_ERROR_STOP on",
        ...(row?.path ? [`SET search_path TO ${row.path};`] : []),
      ],
      versions,
    );
  }

  /** Write one migration. */
  *migration(step: ScriptStep): Steps<string[]> {
    const { run, appliedAt } = step;
    const { revision, downRevision } = run.migration;
    const key: string = advisoryLockKey(this.versions);
    const statements: string[] = run.tasks.flatMap((task) =>
      task.kind === "sql"
        ? splitStatements(task.sql, "postgresql").map(({ text }) => text)
        : [],
    );
    const values: string = [revision, appliedAt, downRevision.join(",")]
      .map(quoteLiteral)
      .join(", ");
    const record = `INSERT INTO ${this.versions.name} (revision, applied_at, down_revision) VALUES (${values})`;
    const busy = (lock: string): string =>
      raiseIf(
        `NOT ${lock}(${key})`,
        "another migration is running on this database; try again when it is over",
      );
    const inOrder: string = this.order(step);
    return run.transactional
      ? [
          "BEGIN",
          block("", `\n${busy("pg_try_advisory_xact_lock")}\n${inOrder}\n`),
          ...statements,
          record,
          "COMMIT",
        ]
      : [
          block("", `\n${busy("pg_try_advisory_lock")}\n${inOrder}\n`),
          ...statements,
          block("", `\n${inOrder}\n${record};\n`),
          block("", `PERFORM pg_advisory_unlock(${key});`),
        ];
  }

  /** Refuse a migration that is applied already, or whose turn has not come. */
  private order({ run, needed }: ScriptStep): string {
    const { revision } = run.migration;
    const applied = (names: readonly string[]): string =>
      `(SELECT count(*) FROM ${this.versions.name} WHERE revision IN (${names.map(quoteLiteral).join(", ")}))`;
    return [
      raiseIf(`${applied([revision])} > 0`, `migration ${revision} is already applied`),
      ...(needed.length > 0
        ? [
            raiseIf(
              `${applied(needed)} < ${needed.length}`,
              `migration ${revision} comes after ${needed.join(" and ")}, and that is not applied`,
            ),
          ]
        : []),
    ].join("\n");
  }
}
