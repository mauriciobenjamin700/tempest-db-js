/**
 * tempest-db-js — the script of an upgrade on SQLite.
 *
 * The `sqlite3` shell goes on after an error, and so do other clients. A copy that
 * failed was followed by the `DROP TABLE` of the only table with the rows, and by the
 * `COMMIT`. The script tells the shell to stop, and does not count on it: the last thing
 * each transaction does is to look at what happened, and the row that records the
 * migration can only be written when all of it did. When it cannot, SQLite rolls the
 * whole transaction back.
 *
 * Some errors, such as a full disk, end the transaction by themselves, and a client that
 * goes on would drop a table outside of one. A `SAVEPOINT` in front of each `DROP TABLE`
 * of a rebuild opens a transaction when there is none, so the end can still undo it.
 */

import type { PreparedRun } from "./apply.js";
import { quoteId, quoteLiteral } from "./ddl-common.js";
import {
  rebuildName,
  rebuildSqliteTable,
  rowidName,
  rowidToCopy,
  sameSqliteTable,
} from "./ddl-sqlite.js";
import { type Steps, query } from "./effects.js";
import type { SchemaIR, TableIR } from "./ir.js";
import type { ScriptStep, ScriptWriter } from "./script.js";
import { splitStatements } from "./sql-text.js";
import {
  assertNoRowsLeft,
  brokenTriggers,
  emptyWrites,
  objectsToRestore,
  readRebuildSource,
  unreadableViews,
} from "./sqlite-source.js";
import { SqliteTracker, type TrackedTable } from "./sqlite-tracker.js";

/** What the script counts, to be looked at before the end of a transaction. */
const COUNTS = 'temp."tempest_db_js_counts"';

/** One row when a migration did all it had to. Its columns are the error message. */
const CHECKS = 'temp."tempest_db_js_checks"';

/** One row for each rebuild that is over, in a migration without a transaction. */
const REBUILDS = 'temp."tempest_db_js_rebuilds"';

/** How long the shell waits for another connection, in milliseconds. */
const TIMEOUT_MS = 10_000;

/** What stands between a copy and the `DROP TABLE` of the original. */
const SAVEPOINT = "SAVEPOINT tempest_db_js";

/** The statements that leave the tables of a database as they are. */
const KEEPS_TABLES = /^\s*(?:INSERT|REPLACE|UPDATE|DELETE|SELECT|WITH|PRAGMA)\b/i;

/** Something that has to be true at the end of a transaction. */
interface Check {
  /** The name SQLite puts in the error when it is not. */
  readonly name: string;
  /** The condition. */
  readonly sql: string;
}

/** Quote an identifier. */
const id = (name: string): string => quoteId(name, "sqlite");

/** A list of names for `IN`. */
const listOf = (names: readonly string[]): string => names.map(quoteLiteral).join(", ");

/** The names of one list that are not in another. */
function except(names: readonly string[], others: readonly string[]): string[] {
  const known: Set<string> = new Set(others.map((name) => name.toLowerCase()));
  return names.filter((name) => !known.has(name.toLowerCase()));
}

/** The conditions that tell whether the tables of a schema changed the way they had to. */
function describedAs(before: SchemaIR, after: SchemaIR): string[] {
  const conditions: string[] = [];
  const objects = (schema: SchemaIR): string[] =>
    Object.values(schema.tables).flatMap((table) => [
      table.name,
      ...table.indexes.map((index) => index.name),
    ]);
  const [had, has] = [objects(before), objects(after)];
  const [created, gone] = [except(has, had), except(had, has)];
  if (created.length > 0) {
    conditions.push(
      `(SELECT count(*) FROM sqlite_master WHERE type IN ('table', 'index') AND name COLLATE NOCASE IN (${listOf(created)})) = ${created.length}`,
    );
  }
  if (gone.length > 0) {
    conditions.push(
      `NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type IN ('table', 'index') AND name COLLATE NOCASE IN (${listOf(gone)}))`,
    );
  }
  for (const table of Object.values(after.tables)) {
    const old: TableIR | undefined = before.tables[table.name];
    const [was, is] = [old?.columns ?? {}, table.columns].map(Object.keys) as [
      string[],
      string[],
    ];
    const [added, left] = [except(is, was), except(was, is)];
    const columns = `pragma_table_info(${quoteLiteral(table.name)}) WHERE name COLLATE NOCASE IN`;
    if (added.length > 0) {
      conditions.push(
        `(SELECT count(*) FROM ${columns} (${listOf(added)})) = ${added.length}`,
      );
    }
    if (left.length > 0) {
      conditions.push(`NOT EXISTS (SELECT 1 FROM ${columns} (${listOf(left)}))`);
    }
  }
  return conditions;
}

/** Writes the script of a SQLite database. */
export class SqliteScript implements ScriptWriter {
  readonly head: readonly string[] = [
    "-- Run this file with: sqlite3 <database> < <this file>",
    "-- Another client does not know the next two lines. Remove them, and have it stop at the first error.",
    ".bail on",
    `.timeout ${TIMEOUT_MS}`,
  ];

  private constructor(
    private readonly versions: string,
    private readonly tracker: SqliteTracker,
    /** Whether `foreign_key_check` works: it fails when a key points at no unique column. */
    private readonly canCheckKeys: boolean,
    /** The views and writes that already failed before the script. */
    private readonly broken: ReadonlySet<string>,
  ) {}

  /**
   * Read what the script has to know about the database.
   *
   * @param versions The version table, as written in SQL.
   * @param history The schema the applied migrations gave it.
   */
  static *open(versions: string, history: SchemaIR): Steps<SqliteScript> {
    let canCheckKeys = true;
    try {
      yield* query("SELECT count(*) AS n FROM pragma_foreign_key_check");
    } catch {
      canCheckKeys = false;
    }
    const broken: string[] = [
      ...(yield* unreadableViews()),
      ...(yield* brokenTriggers()).keys(),
    ];
    return new SqliteScript(
      versions,
      yield* SqliteTracker.open(history),
      canCheckKeys,
      new Set(broken.map((name) => name.toLowerCase())),
    );
  }

  /** Write one migration. */
  *migration(step: ScriptStep): Steps<string[]> {
    const { run } = step;
    const body: string[] = yield* run.transactional
      ? this.inOneTransaction(step)
      : this.outsideOne(step);
    return run.foreignKeys === null
      ? body
      : [
          `PRAGMA foreign_keys=${run.foreignKeys ? "ON" : "OFF"}`,
          ...body,
          "PRAGMA foreign_keys=ON",
        ];
  }

  /** A migration that is a transaction, together with the row that records it. */
  private *inOneTransaction(step: ScriptStep): Steps<string[]> {
    const { run } = step;
    const statements: string[] = [];
    const rebuilt: string[] = [];
    let changedByHand = false;
    for (const task of run.tasks) {
      if (task.kind === "sql") {
        const parts: string[] = this.followed(task.sql);
        statements.push(...parts);
        changedByHand ||=
          task.handWritten && !parts.every((part) => KEEPS_TABLES.test(part));
        continue;
      }
      const rebuild: string[] = yield* this.rebuild(task.from, task.to, run);
      if (rebuild.length > 0) rebuilt.push(task.to.name);
      statements.push(...rebuild);
    }
    const checks: Check[] = [
      ...this.order(step),
      ...(changedByHand
        ? []
        : [
            {
              name: "the_tables_are_as_described",
              sql: describedAs(step.before, step.after).join(" AND "),
            },
          ]),
    ];
    return [
      "BEGIN IMMEDIATE",
      ...this.guarded(run.foreignKeys === false, rebuilt, step.after, statements, checks),
      this.record(step, `(SELECT ${quoteLiteral(step.appliedAt)} FROM ${CHECKS})`),
      `DROP TABLE ${CHECKS}`,
      "COMMIT",
    ];
  }

  /**
   * A migration that opted out of a transaction.
   *
   * Its rebuilds have one of their own, and the row is only written when all of them
   * and the migrations before this one are there.
   */
  private *outsideOne(step: ScriptStep): Steps<string[]> {
    const { run } = step;
    const statements: string[] = [];
    let rebuilds = 0;
    for (const task of run.tasks) {
      if (task.kind === "sql") {
        statements.push(...this.followed(task.sql));
        continue;
      }
      const rebuild: string[] = yield* this.rebuild(task.from, task.to, run);
      if (rebuild.length === 0) continue;
      rebuilds += 1;
      statements.push(
        "BEGIN IMMEDIATE",
        ...this.guarded(true, [task.to.name], step.after, rebuild, this.order(step)),
        `INSERT OR ROLLBACK INTO ${REBUILDS} VALUES ((SELECT 1 FROM ${CHECKS}))`,
        `DROP TABLE ${CHECKS}`,
        "COMMIT",
      );
    }
    const conditions: string[] = [
      ...this.order(step).map(({ sql }) => sql),
      ...(rebuilds > 0 ? [`(SELECT count(*) FROM ${REBUILDS}) = ${rebuilds}`] : []),
    ];
    return [
      ...(rebuilds > 0 ? [`CREATE TABLE ${REBUILDS} (done INTEGER NOT NULL)`] : []),
      ...statements,
      this.record(
        step,
        `CASE WHEN ${conditions.join(" AND ")} THEN ${quoteLiteral(step.appliedAt)} END`,
      ),
      ...(rebuilds > 0 ? [`DROP TABLE ${REBUILDS}`] : []),
    ];
  }

  /** What has to be true of the version table for a migration to be recorded. */
  private order({ run, needed }: ScriptStep): Check[] {
    const { revision } = run.migration;
    return [
      {
        name: "it_was_not_applied_before",
        sql: `NOT EXISTS (SELECT 1 FROM ${this.versions} WHERE revision = ${quoteLiteral(revision)})`,
      },
      ...(needed.length > 0
        ? [
            {
              name: "the_migration_before_it_is_applied",
              sql: `(SELECT count(*) FROM ${this.versions} WHERE revision IN (${listOf(needed)})) = ${needed.length}`,
            },
          ]
        : []),
    ];
  }

  /**
   * Put checks around statements, and leave their answer in {@link CHECKS}.
   *
   * @param keysOff Whether they run with foreign keys off.
   * @param rebuilt The tables they rebuild.
   * @param after The schema once they ran.
   * @param statements The statements.
   * @param checks What else has to be true.
   */
  private guarded(
    keysOff: boolean,
    rebuilt: readonly string[],
    after: SchemaIR,
    statements: readonly string[],
    checks: readonly Check[],
  ): string[] {
    const checksKeys: boolean = keysOff && this.canCheckKeys;
    const copies: number = statements.filter((sql) => sql === SAVEPOINT).length;
    const counts: boolean = checksKeys || copies > 0;
    const all: Check[] = [
      ...checks,
      ...(keysOff
        ? [
            {
              name: "foreign_keys_were_off",
              sql: "(SELECT foreign_keys FROM pragma_foreign_keys) = 0",
            },
          ]
        : []),
      ...(rebuilt.length > 0
        ? [
            {
              name: "every_row_was_copied",
              sql: [
                ...(copies > 0
                  ? [
                      `(SELECT count(*) FROM ${COUNTS} WHERE what = 'copy' AND old = new) = ${copies}`,
                    ]
                  : []),
                `NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name COLLATE NOCASE IN (${listOf(rebuilt.map(rebuildName))}))`,
              ].join(" AND "),
            },
          ]
        : []),
      ...(checksKeys
        ? [
            {
              name: "no_row_lost_its_parent",
              sql: `(SELECT count(*) FROM pragma_foreign_key_check) <= (SELECT old FROM ${COUNTS} WHERE what = 'orphans')`,
            },
          ]
        : []),
    ].filter(({ sql }) => sql !== "");
    const columns: string = all
      .map(({ name }) => `\n  ${name} INTEGER NOT NULL`)
      .join(",");
    const values: string = all
      .map(({ sql }) => `\n  CASE WHEN ${sql} THEN 1 END`)
      .join(",");
    return [
      ...(counts ? [`CREATE TABLE ${COUNTS} (what TEXT, old INTEGER, new INTEGER)`] : []),
      ...(checksKeys
        ? [
            `INSERT INTO ${COUNTS} SELECT 'orphans', count(*), NULL FROM pragma_foreign_key_check`,
          ]
        : []),
      ...statements,
      ...(rebuilt.length > 0 ? this.probes(after) : []),
      `CREATE TABLE ${CHECKS} (${columns}\n)`,
      `INSERT OR ROLLBACK INTO ${CHECKS} VALUES (${values}\n)`,
      ...(counts ? [`DROP TABLE ${COUNTS}`] : []),
    ];
  }

  /** The row that records a migration; `NULL` for its time rolls the transaction back. */
  private record({ run }: ScriptStep, appliedAt: string): string {
    const { revision, downRevision } = run.migration;
    return `INSERT OR ROLLBACK INTO ${this.versions} (revision, applied_at, down_revision) SELECT ${quoteLiteral(revision)}, ${appliedAt}, ${quoteLiteral(downRevision.join(","))}`;
  }

  /** Split a script and take note of what each statement does. */
  private followed(sql: string): string[] {
    const statements: string[] = splitStatements(sql, "sqlite").map(({ text }) => text);
    for (const statement of statements) this.tracker.follow(statement);
    return statements;
  }

  /** The statements of a rebuild, for the table there is at this point. */
  private *rebuild(from: TableIR, to: TableIR, run: PreparedRun): Steps<string[]> {
    if (sameSqliteTable(from, to)) return [];
    const table: TrackedTable | undefined = this.tracker.find(from.name);
    const objects = table?.objects ?? [];
    const restore: string[] = objectsToRestore(objects, from, to);
    const lost = objects.find(({ sql, rewritten }) => rewritten && restore.includes(sql));
    if (lost) {
      throw new Error(
        `migration ${run.migration.revision} rebuilds ${from.name}, and a migration before it renames something the ${lost.type} ${lost.name} is about. SQLite writes the ${lost.type} again then, so a script written now does not know its text. Use \`upgrade\`, or drop the ${lost.type} in the migration that renames and create it again there.`,
      );
    }
    const read: TableIR | null = table?.read ?? null;
    const temporary: string = rebuildName(to.name);
    const leftover: boolean = read !== null && this.tracker.hasCopyOf(to.name);
    if (read !== null && leftover) yield* assertNoRowsLeft(temporary, read);
    const source =
      read === null
        ? {
            rowid:
              table?.rowid === false ? null : rowidToCopy(to, Object.keys(from.columns)),
            oldRowid:
              table?.rowid === false ? null : rowidName(Object.keys(from.columns)),
          }
        : yield* readRebuildSource({
            from,
            to,
            accepted: run.migration.mayLose ?? {},
            read,
          });
    const statements: string[] = [
      ...(leftover ? [`DROP TABLE ${id(temporary)}`] : []),
      ...rebuildSqliteTable(from, to, {
        ...source,
        restore,
        afterCopy: [
          `INSERT INTO ${COUNTS} SELECT 'copy', (SELECT count(*) FROM ${id(from.name)}), (SELECT count(*) FROM ${id(temporary)})`,
          SAVEPOINT,
        ],
      }),
    ];
    for (const statement of statements) this.tracker.follow(statement);
    return statements;
  }

  /**
   * Statements that fail when a rebuild broke a view or a trigger, and do nothing else.
   *
   * What was broken before is left out, as the runner does.
   */
  private probes(after: SchemaIR): string[] {
    const views: string[] = this.tracker
      .viewNames()
      .filter((name) => !this.broken.has(name.toLowerCase()))
      .map((name) => `SELECT * FROM ${id(name)} LIMIT 0`);
    const writes: string[] = this.tracker.withTriggers().flatMap((name) => {
      const table: TableIR | undefined = Object.values(after.tables).find(
        (other) => other.name.toLowerCase() === name,
      );
      return table === undefined
        ? []
        : emptyWrites(table.name, Object.keys(table.columns))
            .filter(([verb]) => !this.broken.has(`${verb} on ${name}`.toLowerCase()))
            .map(([, sql]) => sql);
    });
    return [...views, ...writes];
  }
}
