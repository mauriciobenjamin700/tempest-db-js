/**
 * tempest-db-js — reading the live schema of a SQLite database.
 *
 * Lossy by nature: SQLite keeps five storage classes, so a column comes back as the
 * closest kind, and comparing happens at that level (see `drift.ts`).
 */

import type { ColumnType, FkAction } from "../index.js";
import { quoteId } from "./ddl-common.js";
import { type Steps, query } from "./effects.js";
import type {
  ColumnIR,
  ForeignKeyIR,
  IndexIR,
  SchemaIR,
  TableIR,
  UniqueConstraintIR,
} from "./ir.js";
import { VERSION_TABLE } from "./version-table.js";

/** SQLite's five storage classes / affinities. */
export type SqliteAffinity = "INTEGER" | "TEXT" | "REAL" | "BLOB" | "NUMERIC";

/** Apply SQLite's affinity rules to a declared type string. */
export function sqliteAffinity(declared: string): SqliteAffinity {
  const t = declared.toUpperCase();
  if (t.includes("INT")) return "INTEGER";
  if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT")) return "TEXT";
  if (t.includes("BLOB") || t === "") return "BLOB";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "REAL";
  return "NUMERIC";
}

/** The closest IR column kind for each affinity. */
const AFFINITY_KIND: Readonly<Record<SqliteAffinity, ColumnType["kind"]>> = {
  INTEGER: "integer",
  REAL: "real",
  BLOB: "blob",
  NUMERIC: "numeric",
  TEXT: "text",
};

interface PragmaColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  /** The position in the primary key, from 1; `0` for a column outside it. */
  readonly pk: number;
}

interface PragmaForeignKey {
  readonly id: number;
  readonly seq: number;
  readonly table: string;
  readonly from: string;
  /** `null` when the key was declared without saying which column it points at. */
  readonly to: string | null;
  readonly on_update: string;
  readonly on_delete: string;
}

interface PragmaIndex {
  readonly name: string;
  readonly unique: number;
  /** `pk` backs the key, `u` a `UNIQUE` constraint, `c` is a `CREATE INDEX`. */
  readonly origin: string;
}

/** Run a pragma that takes a name. */
function* pragma<Row>(name: string, argument: string): Steps<Row[]> {
  return yield* query<Row>(`PRAGMA ${name}(${quoteId(argument, "sqlite")})`);
}

/** Read the columns and the primary key of a table. */
function* readColumns(table: string): Steps<Pick<TableIR, "columns" | "primaryKey">> {
  const rows: PragmaColumn[] = yield* pragma("table_info", table);
  const columns: Record<string, ColumnIR> = {};
  for (const row of rows) {
    const primaryKey: boolean = Number(row.pk) > 0;
    columns[row.name] = {
      name: row.name,
      type: { kind: AFFINITY_KIND[sqliteAffinity(row.type)], meta: {} },
      notNull: Number(row.notnull) === 1 || primaryKey,
      primaryKey,
      default: null,
      unique: false,
      references: null,
    };
  }
  const primaryKey: string[] = rows
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
  return { columns, primaryKey };
}

/** A referential action, or `undefined` for the default one. */
function actionOf(reported: string): FkAction | undefined {
  const action: string = reported.toLowerCase();
  return action === "no action" ? undefined : (action as FkAction);
}

/** Read the foreign keys of a table. */
function* readForeignKeys(table: string): Steps<ForeignKeyIR[]> {
  const rows: PragmaForeignKey[] = yield* pragma("foreign_key_list", table);
  const groups: Map<number, PragmaForeignKey[]> = new Map();
  for (const row of rows) groups.set(row.id, [...(groups.get(row.id) ?? []), row]);
  const foreignKeys: ForeignKeyIR[] = [];
  for (const group of groups.values()) {
    const ordered: PragmaForeignKey[] = group.sort((a, b) => a.seq - b.seq);
    const [first] = ordered;
    if (!first) continue;
    const parentKey: readonly string[] = ordered.some((row) => row.to === null)
      ? (yield* readColumns(first.table)).primaryKey
      : [];
    const onDelete: FkAction | undefined = actionOf(first.on_delete);
    const onUpdate: FkAction | undefined = actionOf(first.on_update);
    foreignKeys.push({
      name: `fk_${table}_${ordered.map((row) => row.from).join("_")}`,
      columns: ordered.map((row) => row.from),
      refTable: first.table,
      refColumns: ordered.map((row, at) => row.to ?? parentKey[at] ?? ""),
      ...(onDelete ? { onDelete } : {}),
      ...(onUpdate ? { onUpdate } : {}),
    });
  }
  return foreignKeys;
}

/**
 * Read the unique constraints and the indexes of a table.
 *
 * `PRAGMA index_list` mixes both. A `CREATE UNIQUE INDEX` is an index, not a
 * constraint: reporting it as both made every one of them read as a constraint the
 * model does not declare. An index over an expression is left out, because there is
 * no way to declare one in a model.
 */
function* readIndexes(
  table: string,
): Steps<Pick<TableIR, "uniqueConstraints" | "indexes">> {
  const rows: PragmaIndex[] = yield* pragma("index_list", table);
  const definitions = yield* query<{ name: string; sql: string | null }>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE",
    [table],
  );
  const uniqueConstraints: UniqueConstraintIR[] = [];
  const indexes: IndexIR[] = [];
  for (const row of rows) {
    if (row.origin === "pk") continue;
    const members = yield* pragma<{ seqno: number; name: string | null }>(
      "index_info",
      row.name,
    );
    const names: (string | null)[] = members
      .sort((a, b) => a.seqno - b.seqno)
      .map((member) => member.name);
    const columns: string[] = names.filter((name) => name !== null);
    if (columns.length === 0 || columns.length !== names.length) continue;
    if (row.origin === "u") {
      uniqueConstraints.push({ name: `uq_${table}_${columns.join("_")}`, columns });
      continue;
    }
    const sql: string = definitions.find(({ name }) => name === row.name)?.sql ?? "";
    const predicate: string | undefined = /\)\s*WHERE\s+([\s\S]+)$/i.exec(sql)?.[1];
    indexes.push({
      name: row.name,
      columns,
      unique: Number(row.unique) === 1,
      where: null,
      ...(predicate === undefined ? {} : { predicate }),
    });
  }
  return { uniqueConstraints, indexes };
}

/**
 * Read the current SQLite schema.
 *
 * @returns The schema, without the table migrations are recorded in.
 */
export function* readSqliteSchema(): Steps<SchemaIR> {
  const rows = yield* query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> ?",
    [VERSION_TABLE],
  );
  const tables: Record<string, TableIR> = {};
  for (const { name } of rows) {
    tables[name] = {
      name,
      ...(yield* readColumns(name)),
      ...(yield* readIndexes(name)),
      foreignKeys: yield* readForeignKeys(name),
      checks: [],
    };
  }
  return { tables };
}
