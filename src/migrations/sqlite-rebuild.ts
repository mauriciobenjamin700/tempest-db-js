/**
 * tempest-db-js — rebuilding a SQLite table that has a life of its own.
 *
 * `ddl-sqlite.ts` knows the statements. Which ones to run depends on the table that
 * is there: a column the history never heard of, a trigger, an index somebody added
 * by hand, or what an earlier version left behind when it failed between dropping
 * the old table and renaming the new one.
 */

import { quoteId, quoteLiteral } from "./ddl-common.js";
import {
  type RebuildSource,
  finishRebuild,
  rebuildName,
  rebuildSqliteTable,
  rowidToCopy,
  sameSqliteTable,
} from "./ddl-sqlite.js";
import { type Steps, query } from "./effects.js";
import type { TableIR } from "./ir.js";
import { hasRowid, undeclaredTraits } from "./sqlite-definition.js";

/** Quote a name for a `PRAGMA`, which takes no parameters. */
const id = (name: string): string => quoteId(name, "sqlite");

/** One column of the live table. */
interface LiveColumn {
  readonly name: string;
  /** `0` for a plain column; `2` and `3` for a generated one. */
  readonly hidden: number;
}

/** Read the columns of a live table, generated ones included. */
function* liveColumns(table: string): Steps<LiveColumn[]> {
  const rows = yield* query<LiveColumn>(`PRAGMA table_xinfo(${id(table)})`);
  return rows.map((row) => ({ name: String(row.name), hidden: Number(row.hidden) }));
}

/** SQLite compares names without case, so the history and the table may differ in it. */
function findName(names: readonly string[], wanted: string): string | undefined {
  return names.find((name) => name.toLowerCase() === wanted.toLowerCase());
}

/**
 * The indexes and triggers a rebuild would lose.
 *
 * An index the operation declares is created again from the declaration, and one
 * over a column that leaves goes with it, as it does in every database.
 *
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @param live The columns the table has now.
 * @returns The statements that create them, as `sqlite_master` keeps them.
 */
export function* undeclaredObjects(
  from: TableIR,
  to: TableIR,
  live: readonly string[],
): Steps<string[]> {
  const rows = yield* query<{ type: string; name: string; sql: string }>(
    "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? COLLATE NOCASE AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
    [from.name],
  );
  const declared: string[] = [...from.indexes, ...to.indexes].map((ix) => ix.name);
  const leaving: string[] = live.filter(
    (name) => !findName(Object.keys(to.columns), name),
  );
  const statements: string[] = [];
  for (const row of rows) {
    if (row.type === "index") {
      if (findName(declared, row.name)) continue;
      const columns = yield* query<{ name: string | null }>(
        `PRAGMA index_info(${id(row.name)})`,
      );
      if (columns.some(({ name }) => name !== null && findName(leaving, name))) continue;
    }
    statements.push(row.sql);
  }
  return statements;
}

/** What a migration says a rebuild may lose, by table. */
export type AcceptedLosses = Readonly<Record<string, readonly string[]>>;

/** Read the statement a live table was created with. */
function* tableSql(table: string): Steps<string> {
  const [row] = yield* query<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
    [table],
  );
  return row?.sql ?? "";
}

/**
 * Refuse a rebuild that takes away what the migrations do not know about.
 *
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @param sql The statement the live table was created with.
 * @param accepted What the migration says it may lose.
 */
function* assertNothingLost(
  from: TableIR,
  to: TableIR,
  sql: string,
  accepted: AcceptedLosses,
): Steps<void> {
  const declared: string[] = to.indexes.map((ix) => ix.name);
  const indexes = (yield* query<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE AND sql IS NOT NULL",
    [from.name],
  )).filter(({ name }) => findName(declared, name));
  const spelling = (label: string): string => label.replace(/\s+/g, "").toLowerCase();
  const allowed: Set<string> = new Set(
    [from.name, to.name].flatMap((name) => accepted[name] ?? []).map(spelling),
  );
  const lost: string[] = undeclaredTraits({ sql, indexes }, from, to).filter(
    (label) => !allowed.has(spelling(label)),
  );
  if (lost.length === 0) return;
  throw new Error(
    `table ${from.name} has to be rebuilt, and the new one would not have what the migrations do not know about it: ${lost.join("; ")}. Declare it in the model where there is a way to, or say in the migration that it may go: mayLose: { ${JSON.stringify(from.name)}: ${JSON.stringify(lost)} }. An op.execute() after the change can put it back.`,
  );
}

/**
 * Read what a rebuild has to carry over from the live table.
 *
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @param accepted What the migration says it may lose.
 * @returns The columns to copy and the statements to run at the end.
 * @throws Error When the table has something neither version knows. Rebuilding it
 *   would delete a column and its data, or a rule nobody decided to drop.
 */
export function* readRebuildSource(
  from: TableIR,
  to: TableIR,
  accepted: AcceptedLosses,
): Steps<RebuildSource> {
  const live: LiveColumn[] = yield* liveColumns(from.name);
  const known: string[] = [...Object.keys(from.columns), ...Object.keys(to.columns)];
  const unknown: string[] = live
    .filter(({ name }) => !findName(known, name))
    .map(({ name }) => name);
  if (unknown.length > 0) {
    throw new Error(
      `table ${from.name} has columns the migrations do not know (${unknown.join(", ")}), and rebuilding it would delete them. Add them to the model, or drop them in a migration first.`,
    );
  }
  const sql: string = yield* tableSql(from.name);
  yield* assertNothingLost(from, to, sql, accepted);
  const names: string[] = live.map((col) => col.name);
  return {
    columns: Object.keys(to.columns).filter((name) => findName(names, name)),
    restore: yield* undeclaredObjects(from, to, names),
    rowid: hasRowid(sql) ? rowidToCopy(to, names) : null,
  };
}

/**
 * Refuse to throw away the rows of an interrupted rebuild that nobody else has.
 *
 * An earlier version left them under the temporary name when it failed between
 * dropping the old table and renaming the new one. An application that creates its
 * missing tables on start then hides it.
 *
 * @param temporary The table that was left behind.
 * @param table The table that would be rebuilt.
 */
function* assertNoRowsLeft(temporary: string, table: TableIR): Steps<void> {
  const [has, live] = [yield* liveColumns(temporary), yield* liveColumns(table.name)].map(
    (columns) => columns.map((column) => column.name),
  ) as [string[], string[]];
  const comparable: boolean =
    table.primaryKey.length > 0 &&
    table.primaryKey.every((name) => findName(has, name) && findName(live, name));
  const same: string = table.primaryKey
    .map((name) => `b.${id(name)} IS a.${id(name)}`)
    .join(" AND ");
  const [row] = yield* query<{ missing: number }>(
    comparable
      ? `SELECT count(*) AS missing FROM ${id(temporary)} a WHERE NOT EXISTS (SELECT 1 FROM ${id(table.name)} b WHERE ${same})`
      : `SELECT max(0, (SELECT count(*) FROM ${id(temporary)}) - (SELECT count(*) FROM ${id(table.name)})) AS missing`,
  );
  const missing: number = Number(row?.missing);
  if (missing === 0) return;
  throw new Error(
    `table ${temporary} was left by a migration that was interrupted, and has ${missing} ${missing === 1 ? "row" : "rows"} that ${table.name} does not have. Rebuilding ${table.name} would delete them. Copy them into ${table.name} if they are still wanted, then remove the table with DROP TABLE ${id(temporary)}.`,
  );
}

/**
 * Rebuild a table, or finish a rebuild that was cut short.
 *
 * It has to run with foreign keys off, in a transaction.
 *
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @param accepted What the migration says it may lose.
 */
export function* rebuildTable(
  from: TableIR,
  to: TableIR,
  accepted: AcceptedLosses,
): Steps<void> {
  const temporary: string = rebuildName(to.name);
  const tables = (yield* query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  )).map((row) => row.name);
  const hasTemporary: boolean = findName(tables, temporary) !== undefined;
  let statements: string[];
  if (findName(tables, from.name)) {
    if (sameSqliteTable(from, to)) return;
    const source: RebuildSource = yield* readRebuildSource(from, to, accepted);
    if (hasTemporary) {
      yield* assertNoRowsLeft(temporary, from);
      yield* query(`DROP TABLE ${id(temporary)}`);
    }
    statements = rebuildSqliteTable(from, to, source);
  } else {
    const left: string[] = hasTemporary
      ? (yield* liveColumns(temporary)).map((col) => col.name)
      : [];
    const complete: boolean =
      left.length === Object.keys(to.columns).length &&
      left.every((name) => findName(Object.keys(to.columns), name));
    if (!complete) {
      throw new Error(
        hasTemporary
          ? `table ${from.name} is missing, and ${temporary} holds its rows from a migration that was interrupted, with other columns (${left.join(", ")}). Rename it back with ALTER TABLE ${id(temporary)} RENAME TO ${id(from.name)} and check its columns before migrating.`
          : `table ${from.name} does not exist, so it cannot be rebuilt.`,
      );
    }
    statements = finishRebuild(to, []);
  }
  const [legacy] = yield* query<{ legacy_alter_table: number }>(
    "PRAGMA legacy_alter_table",
  );
  try {
    for (const statement of statements) yield* query(statement);
  } finally {
    const value: string = Number(legacy?.legacy_alter_table) === 1 ? "ON" : "OFF";
    yield* query(`PRAGMA legacy_alter_table=${value}`);
  }
}

/** The rows that break a foreign key, counted by child and parent table. */
type Violations = ReadonlyMap<string, number>;

/** Count the foreign key violations a database has right now. */
function* countViolations(): Steps<Violations> {
  const rows = yield* query<{ table: string; parent: string }>(
    "PRAGMA foreign_key_check",
  );
  const counts: Map<string, number> = new Map();
  for (const row of rows) {
    const key = `${row.table} → ${row.parent}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** The views that cannot be read right now. */
function* unreadableViews(): Steps<string[]> {
  const views = yield* query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'view'",
  );
  const broken: string[] = [];
  for (const { name } of views) {
    try {
      yield* query(`SELECT * FROM ${id(name)} LIMIT 0`);
    } catch {
      broken.push(name);
    }
  }
  return broken;
}

/**
 * The triggers that stop a write to their table right now.
 *
 * SQLite looks at the body of a trigger when a statement fires it, so one that reads
 * a column that left is only found by the first `INSERT` after the deploy. Preparing
 * one of each statement looks at all of them and writes nothing.
 *
 * @returns The first error of each table and statement, by both.
 */
function* brokenTriggers(): Steps<Map<string, string>> {
  const tables = yield* query<{ name: string }>(
    "SELECT DISTINCT tbl_name AS name FROM sqlite_master WHERE type = 'trigger'",
  );
  const broken: Map<string, string> = new Map();
  for (const { name } of tables) {
    const columns: string[] = (yield* liveColumns(name))
      .filter((column) => column.hidden === 0)
      .map((column) => `${id(column.name)} = ${id(column.name)}`);
    const writes: [string, string][] = [
      ["INSERT", `INSERT INTO ${id(name)} DEFAULT VALUES`],
      ["UPDATE", `UPDATE ${id(name)} SET ${columns.join(", ")}`],
      ["DELETE", `DELETE FROM ${id(name)}`],
    ];
    for (const [verb, sql] of writes) {
      try {
        yield* query(`EXPLAIN ${sql}`);
      } catch (error) {
        broken.set(`${verb} on ${name}`, (error as Error).message);
      }
    }
  }
  return broken;
}

/** Run a procedure, or answer `null` when it fails. */
function* attempt<T>(steps: Steps<T>): Steps<T | null> {
  try {
    return yield* steps;
  } catch {
    return null;
  }
}

/**
 * Run changes with foreign keys off, and refuse the damage enforcement would have.
 *
 * Only what is new counts. A database may already hold orphans, or a view over a
 * table that is long gone, and neither is a reason to block an unrelated migration.
 *
 * @param body The changes.
 * @param rebuilds Whether they rebuild a table, which can break a view or a trigger.
 * @throws Error When rows lost their parent, or a view or a trigger stopped working.
 */
export function* guardIntegrity(body: Steps<void>, rebuilds: boolean): Steps<void> {
  const before: Violations | null = yield* attempt(countViolations());
  const broken: string[] = rebuilds ? yield* unreadableViews() : [];
  const refused: Map<string, string> = rebuilds ? yield* brokenTriggers() : new Map();
  yield* body;
  if (before !== null) {
    const after: Violations = yield* countViolations();
    const total = (counts: Violations): number =>
      [...counts.values()].reduce((sum, count) => sum + count, 0);
    const grown: string[] = [...after]
      .filter(([key, count]) => count > (before.get(key) ?? 0))
      .map(([key, count]) => `${key} (${count} rows)`);
    if (grown.length > 0 && total(after) > total(before)) {
      throw new Error(
        `the migration leaves rows whose parent does not exist: ${grown.join(", ")}. Delete or fix them in the migration, before the change.`,
      );
    }
  }
  const failing: string[] = rebuilds
    ? [...(yield* brokenTriggers())]
        .filter(([write]) => !refused.has(write))
        .map(([write, message]) => `${write} (${message})`)
    : [];
  if (failing.length > 0) {
    throw new Error(
      `the migration breaks a trigger, and these would fail from now on: ${failing.join(", ")}. Drop the trigger before the change and create it again after it, in the same migration.`,
    );
  }
  const stopped: string[] = rebuilds
    ? (yield* unreadableViews()).filter((name) => !broken.includes(name))
    : [];
  if (stopped.length > 0) {
    throw new Error(
      `the migration breaks the views ${stopped.map(quoteLiteral).join(", ")}. Drop them before the change and create them again after it, in the same migration.`,
    );
  }
}
