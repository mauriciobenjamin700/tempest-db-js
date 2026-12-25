/**
 * tempest-db-js — turning an operation into ones the database has.
 *
 * A migration file says what changes, and may have been generated for another
 * database, by an earlier version, or by hand. With the schema at that point of the
 * history at hand, a change SQLite has no statement for becomes a table rebuild, and
 * a rebuild on a database that alters in place becomes the changes it stands for.
 */

import type { Dialect } from "../url.js";
import { diffSchema, sqliteCanAddColumn, sqliteCanDropColumn } from "./diff.js";
import type { SchemaIR, TableIR } from "./ir.js";
import type { Operation } from "./operations.js";
import { applyOperation } from "./state.js";

/** The table an operation changes, when it changes one in place. */
export function tableOf(op: Operation): string | null {
  return "table" in op && typeof op.table === "string" ? op.table : null;
}

/** Whether SQLite has a statement for the operation. */
function sqliteHasStatement(op: Operation, table: TableIR | undefined): boolean {
  switch (op.kind) {
    case "alter_column":
    case "alter_primary_key":
    case "add_constraint":
    case "drop_constraint":
      return false;
    case "add_column":
      return sqliteCanAddColumn(op.column);
    case "drop_column":
      return sqliteCanDropColumn(table, table?.columns[op.column.name] ?? op.column);
    default:
      return true;
  }
}

/**
 * Whether an operation removes something its column already took along.
 *
 * Earlier versions emitted the drop of a constraint or index after the drop of a
 * column it covers, and the database had removed it by then.
 */
function isAlreadyGone(op: Operation, earlier: readonly Operation[]): boolean {
  const columns: readonly string[] =
    op.kind === "drop_index"
      ? op.index.columns
      : op.kind === "drop_constraint" && op.constraint.type !== "check"
        ? op.constraint.constraint.columns
        : [];
  return (
    columns.length > 0 &&
    earlier.some(
      (other) =>
        other.kind === "drop_column" &&
        other.table === tableOf(op) &&
        columns.includes(other.column.name),
    )
  );
}

/**
 * Rewrite one operation for a dialect.
 *
 * @param op The operation as the migration recorded it.
 * @param dialect The database it runs on.
 * @param schema The schema before it.
 * @param earlier The operations before it in the same migration.
 * @returns The operations to run in its place.
 */
export function lowerOperation(
  op: Operation,
  dialect: Dialect,
  schema: SchemaIR,
  earlier: readonly Operation[] = [],
): Operation[] {
  if (op.kind === "recreate_table" && dialect !== "sqlite") {
    return [
      ...(op.from.name === op.to.name
        ? []
        : [{ kind: "rename_table" as const, from: op.from.name, to: op.to.name }]),
      ...diffSchema(
        { tables: { [op.to.name]: { ...op.from, name: op.to.name } } },
        { tables: { [op.to.name]: op.to } },
        { dialect },
      ),
    ];
  }
  const name: string | null = tableOf(op);
  if (name === null) return [op];
  if (isAlreadyGone(op, earlier)) return [];
  const table: TableIR | undefined = schema.tables[name];
  if (dialect !== "sqlite" || !table || sqliteHasStatement(op, table)) return [op];
  const to = applyOperation(schema, op).tables[name] as TableIR;
  return [{ kind: "recreate_table", from: table, to }];
}
