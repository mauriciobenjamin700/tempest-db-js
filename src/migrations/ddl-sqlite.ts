/**
 * tempest-db-js — SQLite table rebuilds.
 *
 * SQLite cannot change a column, a key or a constraint in place. The way it
 * documents is to create the table again under another name, copy the rows, drop the
 * old one and rename. Three things have to be off or put back around it: foreign key
 * enforcement, or dropping the old table deletes the rows that reference it; the
 * check of the schema on rename, or a view on the table stops it half way; and the
 * triggers and indexes, which leave with the old table.
 */

import {
  columnConstraintSuffix,
  isNumberedKey,
  quoteId,
  quoteList,
  renderColumnType,
  renderCreateIndex,
  renderDefault,
  renderIdentity,
  tableConstraintClauses,
} from "./ddl-common.js";
import type { ColumnIR, TableIR } from "./ir.js";

const DIALECT = "sqlite" as const;

const id = (name: string): string => quoteId(name, DIALECT);

/** The name the new table has while the rows are copied. */
export function rebuildName(table: string): string {
  return `__new_${table}`;
}

/** Render a SQLite column definition. */
export function sqliteColumn(col: ColumnIR, numbered: boolean): string {
  let sql = `${id(col.name)} ${renderColumnType(col.type, DIALECT)}`;
  if (col.notNull) sql += " NOT NULL";
  if (col.identity && !numbered) sql += ` ${renderIdentity(col, DIALECT)}`;
  if (col.default !== null)
    sql += ` DEFAULT ${renderDefault(col.default, DIALECT, col.type)}`;
  return sql + columnConstraintSuffix(col, DIALECT);
}

/**
 * Render a SQLite `CREATE TABLE`.
 *
 * @param table The table.
 * @param name The name to create it under.
 * @returns The statement, without the indexes.
 */
export function createSqliteTable(table: TableIR, name: string = table.name): string {
  const clauses: string[] = [
    ...Object.values(table.columns).map((col) =>
      sqliteColumn(col, isNumberedKey(table, col)),
    ),
    ...(table.primaryKey.length > 0
      ? [`PRIMARY KEY (${quoteList(table.primaryKey, DIALECT)})`]
      : []),
    ...tableConstraintClauses(table, DIALECT),
  ];
  return `CREATE TABLE ${id(name)} (\n  ${clauses.join(",\n  ")}\n)`;
}

/** What a rebuild has to know about the table that is really there. */
export interface RebuildSource {
  /** The columns to copy, when they are not the ones the two versions share. */
  readonly columns?: readonly string[] | undefined;
  /** The triggers and undeclared indexes to put back, as `sqlite_master` has them. */
  readonly restore?: readonly string[] | undefined;
  /**
   * The name to read and write the rowid by, when it has to be copied as well.
   *
   * Without an integer key nothing in the row says its rowid, and a full text index
   * over the table points at it.
   */
  readonly rowid?: string | null | undefined;
  /** The name to read the rowid of the old table by; `null` when it has none. */
  readonly oldRowid?: string | null | undefined;
  /** What to run once the rows are copied, before the old table goes. */
  readonly afterCopy?: readonly string[] | undefined;
}

/** The names SQLite has for the rowid, for as long as no column takes them. */
const ROWID_NAMES: readonly string[] = ["rowid", "_rowid_", "oid"];

/**
 * A name that reaches the rowid of a table, or `null` when its columns took them all.
 *
 * @param taken The columns of the table.
 */
export function rowidName(taken: readonly string[]): string | null {
  const names: Set<string> = new Set(taken.map((name) => name.toLowerCase()));
  return ROWID_NAMES.find((name) => !names.has(name)) ?? null;
}

/** The column that is the rowid of a table, when its key is one integer. */
function rowidColumn(table: TableIR): ColumnIR | undefined {
  const [key, ...others] = table.primaryKey;
  const column: ColumnIR | undefined = table.columns[key ?? ""];
  return column &&
    others.length === 0 &&
    renderColumnType(column.type, DIALECT).toUpperCase() === "INTEGER"
    ? column
    : undefined;
}

/**
 * The name to copy the rowid by, or `null` when the key already is the rowid.
 *
 * @param to The table as it should be.
 * @param taken The columns the live table has.
 */
export function rowidToCopy(to: TableIR, taken: readonly string[]): string | null {
  return rowidColumn(to) ? null : rowidName([...taken, ...Object.keys(to.columns)]);
}

/**
 * Whether SQLite would store both versions of a table the same way.
 *
 * It has five storage classes, so `varchar(50)` → `varchar(100)` changes the models
 * and the history but not one byte of the database.
 *
 * @param from The table as it is.
 * @param to The table as it should be.
 * @returns True when there is nothing to rebuild.
 */
export function sameSqliteTable(from: TableIR, to: TableIR): boolean {
  const shape = (table: TableIR): string =>
    [
      createSqliteTable(table),
      ...table.indexes.map((ix) => renderCreateIndex(table.name, ix, DIALECT)),
    ].join(";");
  return shape(from) === shape(to);
}

/**
 * The columns a rebuild writes, and what it reads for each one.
 *
 * There is always at least one, so that every old row leaves a new one. A new integer
 * key takes the number the row had. A table with nothing to copy is filled from the
 * default of its first column; `NULL` makes SQLite number an integer key.
 */
function copiedColumns(
  from: TableIR,
  to: TableIR,
  source: RebuildSource,
): (readonly [target: string, value: string])[] {
  const shared: readonly string[] =
    source.columns ?? Object.keys(to.columns).filter((name) => name in from.columns);
  const key: ColumnIR | undefined = rowidColumn(to);
  const copied: (readonly [string, string])[] = [
    ...(source.rowid ? [source.rowid] : []),
    ...shared.map(id),
  ].map((name) => [name, name]);
  if (key && source.oldRowid && !shared.includes(key.name)) {
    copied.unshift([id(key.name), source.oldRowid]);
  }
  if (copied.length > 0) return copied;
  return Object.values(to.columns)
    .slice(0, 1)
    .map((col) => [
      id(col.name),
      col.default === null ? "NULL" : renderDefault(col.default, DIALECT, col.type),
    ]);
}

/**
 * The statements that rebuild a table, to run with foreign keys off.
 *
 * @param from The table as it is.
 * @param to The table as it should be.
 * @param source What the live table has beyond `from`.
 * @returns The statements, in order.
 */
export function rebuildSqliteTable(
  from: TableIR,
  to: TableIR,
  source: RebuildSource = {},
): string[] {
  const temporary: string = rebuildName(to.name);
  const copied = copiedColumns(from, to, source);
  const targets: string = copied.map(([target]) => target).join(", ");
  const values: string = copied.map(([, value]) => value).join(", ");
  return [
    createSqliteTable(to, temporary),
    `INSERT INTO ${id(temporary)} (${targets}) SELECT ${values} FROM ${id(from.name)}`,
    ...(source.afterCopy ?? []),
    `DROP TABLE ${id(from.name)}`,
    ...finishRebuild(to, source.restore ?? []),
  ];
}

/**
 * The end of a rebuild: the new table takes its name, indexes and triggers.
 *
 * @param to The table.
 * @param restore Statements that put back what the models do not declare.
 * @returns The statements, in order.
 */
export function finishRebuild(to: TableIR, restore: readonly string[]): string[] {
  return [
    "PRAGMA legacy_alter_table=ON",
    `ALTER TABLE ${id(rebuildName(to.name))} RENAME TO ${id(to.name)}`,
    "PRAGMA legacy_alter_table=OFF",
    ...to.indexes.map((ix) => renderCreateIndex(to.name, ix, DIALECT)),
    ...restore,
  ];
}
