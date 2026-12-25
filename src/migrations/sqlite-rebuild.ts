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
  sameSqliteTable,
} from "./ddl-sqlite.js";
import { type Steps, query } from "./effects.js";
import type { TableIR } from "./ir.js";
import {
  type AcceptedLosses,
  assertNoRowsLeft,
  brokenTriggers,
  findName,
  liveColumns,
  liveObjects,
  objectsToRestore,
  readRebuildSource,
  unreadableViews,
} from "./sqlite-source.js";

/** Quote a name for a `PRAGMA`, which takes no parameters. */
const id = (name: string): string => quoteId(name, "sqlite");

/** The column SQLite names when a copied row has no value for it. */
const WITHOUT_VALUE = /NOT NULL constraint failed: __new_.*\.([^.]+)$/;

/**
 * Say what to do about a copy that failed for want of a value.
 *
 * @param error What the database said.
 * @param table The table that is rebuilt.
 */
function explainCopyError(error: unknown, table: string): unknown {
  const [, missing] = WITHOUT_VALUE.exec((error as Error).message) ?? [];
  if (!missing) return error;
  return new Error(
    `table ${table} has rows with no value for ${missing}, which is required now (${(error as Error).message}). If ${missing} is the new name of a column, generate the migration again with --rename-column. Otherwise give it a default, fill it in a migration before this one, or delete the rows with op.execute() first.`,
    { cause: error },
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
    const source: RebuildSource = {
      ...(yield* readRebuildSource({ from, to, accepted })),
      restore: objectsToRestore(yield* liveObjects(from.name), from, to),
    };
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
  } catch (error) {
    throw explainCopyError(error, from.name);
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
