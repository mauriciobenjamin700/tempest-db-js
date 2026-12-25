/**
 * tempest-db-js — looking at a SQLite table before it is rebuilt.
 *
 * A rebuild writes the table from the migrations. What it has to carry over, and what
 * it must not take away in silence, is only known by the table that is there. Both the
 * runner and the script of `upgrade --sql` ask here.
 */

import { quoteId } from "./ddl-common.js";
import { type RebuildSource, rowidName, rowidToCopy } from "./ddl-sqlite.js";
import { type Steps, query } from "./effects.js";
import type { TableIR } from "./ir.js";
import { hasRowid, undeclaredTraits } from "./sqlite-definition.js";
import { indexedColumns } from "./sqlite-tokens.js";

/** Quote a name for a `PRAGMA`, which takes no parameters. */
const id = (name: string): string => quoteId(name, "sqlite");

/** One column of a live table. */
export interface LiveColumn {
  readonly name: string;
  /** `0` for a plain column; `2` and `3` for a generated one. */
  readonly hidden: number;
}

/** Read the columns of a live table, generated ones included. */
export function* liveColumns(table: string): Steps<LiveColumn[]> {
  const rows = yield* query<LiveColumn>(`PRAGMA table_xinfo(${id(table)})`);
  return rows.map((row) => ({ name: String(row.name), hidden: Number(row.hidden) }));
}

/** SQLite compares names without case, so the history and the table may differ in it. */
export function findName(names: readonly string[], wanted: string): string | undefined {
  return names.find((name) => name.toLowerCase() === wanted.toLowerCase());
}

/** An index or a trigger, which leaves with its table. */
export interface TableObject {
  readonly type: "index" | "trigger";
  readonly name: string;
  /** The statement that creates it. */
  readonly sql: string;
}

/** Read the indexes and triggers of a live table, the ones behind a constraint apart. */
export function* liveObjects(table: string): Steps<TableObject[]> {
  return yield* query<TableObject>(
    "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? COLLATE NOCASE AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
    [table],
  );
}

/**
 * The indexes and triggers to put back after a rebuild.
 *
 * An index the migrations declare is created again from the declaration, and one over
 * a column that leaves goes with it, as it does in every database.
 *
 * @param objects What the table has.
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @returns The statements that create them.
 */
export function objectsToRestore(
  objects: readonly TableObject[],
  from: TableIR,
  to: TableIR,
): string[] {
  const declared: string[] = [...from.indexes, ...to.indexes].map((ix) => ix.name);
  const staying: string[] = Object.keys(to.columns);
  const leaving: string[] = Object.keys(from.columns).filter(
    (name) => !findName(staying, name),
  );
  return objects
    .filter(
      ({ type, name, sql }) =>
        type === "trigger" ||
        (!findName(declared, name) &&
          !indexedColumns(sql).some((column) => findName(leaving, column))),
    )
    .map(({ sql }) => sql);
}

/** What a migration says a rebuild may lose, by table. */
export type AcceptedLosses = Readonly<Record<string, readonly string[]>>;

/** A rebuild, and the table it finds. */
export interface RebuildRequest {
  /** The table as the history knows it. */
  readonly from: TableIR;
  /** The table as it should be. */
  readonly to: TableIR;
  /** What the migration says it may lose. */
  readonly accepted: AcceptedLosses;
  /**
   * The table as the history had it when the database was read, when that is not
   * `from`: a script is written before the migrations that come first have run.
   */
  readonly read?: TableIR | undefined;
}

/** Read the statement a live table was created with. */
function* tableSql(table: string): Steps<string> {
  const [row] = yield* query<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
    [table],
  );
  return row?.sql ?? "";
}

/** Refuse a rebuild that takes away what the migrations do not know about. */
function* assertNothingLost(
  { from, to, accepted, read = from }: RebuildRequest,
  sql: string,
): Steps<void> {
  const declared: string[] = to.indexes.map((ix) => ix.name);
  const indexes: TableObject[] = (yield* liveObjects(read.name)).filter(
    ({ type, name }) => type === "index" && findName(declared, name),
  );
  const spelling = (label: string): string => label.replace(/\s+/g, "").toLowerCase();
  const allowed: Set<string> = new Set(
    [from.name, to.name].flatMap((name) => accepted[name] ?? []).map(spelling),
  );
  const lost: string[] = undeclaredTraits({ sql, indexes }, [read, from, to]).filter(
    (label) => !allowed.has(spelling(label)),
  );
  if (lost.length === 0) return;
  throw new Error(
    `table ${from.name} has to be rebuilt, and the new one would not have what the migrations do not know about it: ${lost.join("; ")}. Declare it in the model where there is a way to, or say in the migration that it may go: mayLose: { ${JSON.stringify(from.name)}: ${JSON.stringify(lost)} }. An op.execute() after the change can put it back.`,
  );
}

/**
 * Read what a rebuild has to copy from the live table.
 *
 * @param request The rebuild.
 * @returns The columns, and the names of the rowid.
 * @throws Error When the table has something the migrations do not know. Rebuilding it
 *   would delete a column and its data, or a rule nobody decided to drop.
 */
export function* readRebuildSource(
  request: RebuildRequest,
): Steps<Pick<RebuildSource, "columns" | "rowid" | "oldRowid">> {
  const { from, to, read = from } = request;
  const live: string[] = (yield* liveColumns(read.name)).map((column) => column.name);
  const known: string[] = [read, from, to].flatMap((table) => Object.keys(table.columns));
  const unknown: string[] = live.filter((name) => !findName(known, name));
  if (unknown.length > 0) {
    throw new Error(
      `table ${from.name} has columns the migrations do not know (${unknown.join(", ")}), and rebuilding it would delete them. Add them to the model, or drop them in a migration first.`,
    );
  }
  const sql: string = yield* tableSql(read.name);
  yield* assertNothingLost(request, sql);
  const were: string[] = Object.keys(read.columns);
  const absent: string[] = were.filter((name) => !findName(live, name));
  const there: string[] =
    read === from
      ? live
      : [
          ...Object.keys(from.columns).filter((name) => !findName(absent, name)),
          ...live.filter((name) => !findName(were, name)),
        ];
  const numbered: boolean = hasRowid(sql);
  return {
    columns: Object.keys(to.columns).filter((name) => findName(there, name)),
    rowid: numbered ? rowidToCopy(to, there) : null,
    oldRowid: numbered ? rowidName(there) : null,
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
export function* assertNoRowsLeft(temporary: string, table: TableIR): Steps<void> {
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
 * One statement of each kind that writes to a table and changes nothing.
 *
 * SQLite looks at the body of a trigger when a statement that fires it is prepared, so
 * these find one that no longer compiles.
 *
 * @param table The table.
 * @param columns The columns that can be written.
 * @returns What each one does, and the statement.
 */
export function emptyWrites(
  table: string,
  columns: readonly string[],
): (readonly [string, string])[] {
  const names: string = columns.map(id).join(", ");
  const same: string = columns.map((name) => `${id(name)} = ${id(name)}`).join(", ");
  return [
    [
      "INSERT",
      `INSERT INTO ${id(table)} (${names}) SELECT ${names} FROM ${id(table)} WHERE 0`,
    ],
    ["UPDATE", `UPDATE ${id(table)} SET ${same} WHERE 0`],
    ["DELETE", `DELETE FROM ${id(table)} WHERE 0`],
  ];
}

/**
 * The writes that fail right now because of a trigger.
 *
 * @returns The error of each table and statement, by both.
 */
export function* brokenTriggers(): Steps<Map<string, string>> {
  const tables = yield* query<{ name: string }>(
    "SELECT DISTINCT tbl_name AS name FROM sqlite_master WHERE type = 'trigger'",
  );
  const broken: Map<string, string> = new Map();
  for (const { name } of tables) {
    const columns: string[] = (yield* liveColumns(name))
      .filter((column) => column.hidden === 0)
      .map((column) => column.name);
    for (const [verb, sql] of emptyWrites(name, columns)) {
      try {
        yield* query(`EXPLAIN ${sql}`);
      } catch (error) {
        broken.set(`${verb} on ${name}`, (error as Error).message);
      }
    }
  }
  return broken;
}

/** The views that cannot be read right now. */
export function* unreadableViews(): Steps<string[]> {
  const broken: string[] = [];
  for (const name of yield* viewNames()) {
    try {
      yield* query(`SELECT * FROM ${id(name)} LIMIT 0`);
    } catch {
      broken.push(name);
    }
  }
  return broken;
}

/** The views of the database. */
export function* viewNames(): Steps<string[]> {
  const views = yield* query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'view'",
  );
  return views.map(({ name }) => name);
}
