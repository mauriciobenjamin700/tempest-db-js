/**
 * tempest-db-js — planning a migration out of two schemas and what the user said.
 *
 * The differ alone cannot know that `name` became `full_name`. Here the confirmed
 * renames are applied to the current schema first and the rest is compared after
 * that, so everything a rename drags along — a constraint named after the column, a
 * foreign key pointing at the table — is part of the same plan, and planning again
 * finds nothing left to do.
 */

import type { Dialect } from "../url.js";
import { renderOperation } from "./ddl.js";
import { diffSchema } from "./diff.js";
import type { SchemaIR, TableIR } from "./ir.js";
import { type Operation, type RepairFix, invertAll } from "./operations.js";
import type { RenameCandidate } from "./renames.js";
import { applyOperation } from "./state.js";

/** What a plan is made with. */
export interface PlanOptions {
  /** The database the migration is for. */
  readonly dialect?: Dialect | undefined;
  /** The renames the user confirmed. */
  readonly renames?: readonly RenameCandidate[] | undefined;
}

/** Quote names for a message. */
const list = (names: readonly string[]): string => names.join(", ") || "none";

/** Check that one name can become the other, and say what is there when it cannot. */
function checkRename(
  what: string,
  rename: { readonly from: string; readonly to: string },
  current: readonly string[],
  target: readonly string[],
): void {
  if (!current.includes(rename.from)) {
    throw new Error(
      `cannot rename the ${what} ${rename.from}: the migrations have no such ${what} (${list(current)}).`,
    );
  }
  if (!target.includes(rename.to)) {
    throw new Error(
      `cannot rename the ${what} ${rename.from} to ${rename.to}: the models have no such ${what} (${list(target)}).`,
    );
  }
  if (current.includes(rename.to)) {
    throw new Error(
      `cannot rename the ${what} ${rename.from} to ${rename.to}: the migrations already have a ${what} with that name.`,
    );
  }
}

/** Turn confirmed renames into operations, tables before their columns. */
function renameOperations(
  current: SchemaIR,
  target: SchemaIR,
  renames: readonly RenameCandidate[],
): Operation[] {
  const operations: Operation[] = [];
  const tables: Map<string, string> = new Map();
  let schema: SchemaIR = current;
  const emit = (op: Operation): void => {
    operations.push(op);
    schema = applyOperation(schema, op);
  };
  for (const rename of renames) {
    if (rename.kind !== "table") continue;
    checkRename("table", rename, Object.keys(schema.tables), Object.keys(target.tables));
    tables.set(rename.from, rename.to);
    emit({ kind: "rename_table", from: rename.from, to: rename.to });
  }
  for (const rename of renames) {
    if (rename.kind !== "column") continue;
    const table: string = tables.get(rename.table) ?? rename.table;
    const columnsOf = (side: SchemaIR): string[] => {
      const found: TableIR | undefined = side.tables[table];
      return Object.keys(found?.columns ?? {}).map((name) => `${table}.${name}`);
    };
    checkRename(
      "column",
      { from: `${table}.${rename.from}`, to: `${table}.${rename.to}` },
      columnsOf(schema),
      columnsOf(target),
    );
    emit({ kind: "rename_column", table, from: rename.from, to: rename.to });
  }
  return operations;
}

/**
 * Check that every table has something in it.
 *
 * A model whose fields are `static`, or that forgot them, reflects as a table without
 * columns, and `CREATE TABLE "users" ()` is a syntax error on SQLite and an empty table
 * on PostgreSQL.
 *
 * @param target The schema of the models.
 * @throws Error When a table has no columns.
 */
function assertColumns(target: SchemaIR): void {
  for (const table of Object.values(target.tables)) {
    if (Object.keys(table.columns).length > 0) continue;
    throw new Error(
      `the table "${table.name}" has no columns: declare them as fields of the model's instance, \`id = column.integer()\`, and not as static ones.`,
    );
  }
}

/**
 * Render a plan and its way back, and discard the text.
 *
 * What a dialect cannot do is better known while the model is still open in the
 * editor than in the middle of a deploy.
 *
 * @param operations The operations.
 * @param current The schema they start from.
 * @param dialect The database they are for.
 * @throws Error When one of them has no statement in the dialect.
 */
function assertRenderable(
  operations: readonly Operation[],
  current: SchemaIR,
  dialect: Dialect,
): void {
  let schema: SchemaIR = current;
  for (const op of [...operations, ...invertAll(operations)]) {
    renderOperation(op, dialect, { schema });
    schema = applyOperation(schema, op);
  }
}

/**
 * Plan the migration that takes one schema to the other.
 *
 * @param current The schema the migrations lead to.
 * @param target The schema of the models.
 * @param options The dialect and the confirmed renames.
 * @returns The operations, in order.
 * @throws Error When a table has no columns, a rename names something that is not
 *   there, or the dialect cannot make one of the changes.
 */
export function planMigration(
  current: SchemaIR,
  target: SchemaIR,
  options: PlanOptions = {},
): Operation[] {
  const { dialect, renames = [] } = options;
  assertColumns(target);
  const renamed: Operation[] = renameOperations(current, target, renames);
  const start: SchemaIR = renamed.reduce(applyOperation, current);
  const operations: Operation[] = [...renamed, ...diffSchema(start, target, { dialect })];
  if (dialect) assertRenderable(operations, current, dialect);
  return operations;
}

/** Name what a repair puts right. */
function describeFix(fix: RepairFix): string {
  switch (fix.type) {
    case "column":
      return `the type and numbering of ${fix.column.name}`;
    case "primary_key":
      return `primary key (${fix.columns.join(", ")})`;
    case "add_unique":
      return `unique (${fix.constraint.columns.join(", ")})`;
    case "add_foreign_key":
      return `foreign key (${fix.constraint.columns.join(", ")}) to ${fix.constraint.refTable}`;
    case "drop_unique":
    case "drop_foreign_key":
      return `drop ${fix.constraint.name}`;
  }
}

/** Name an operation and what it touches, for one line of output. */
export function describeOperation(op: Operation): string {
  switch (op.kind) {
    case "create_table":
    case "drop_table":
      return `${op.kind} ${op.table.name}`;
    case "rename_table":
      return `${op.kind} ${op.from} → ${op.to}`;
    case "rename_column":
      return `${op.kind} ${op.table}.${op.from} → ${op.to}`;
    case "recreate_table":
      return `${op.kind} ${op.to.name}`;
    case "add_column":
    case "drop_column":
      return `${op.kind} ${op.table}.${op.column.name}`;
    case "alter_column":
      return `${op.kind} ${op.table}.${op.name}`;
    case "add_constraint":
    case "drop_constraint":
      return `${op.kind} ${op.table}.${op.constraint.constraint.name}`;
    case "create_index":
    case "drop_index":
      return `${op.kind} ${op.table}.${op.index.name}`;
    case "alter_primary_key":
      return `${op.kind} ${op.table}`;
    case "repair":
      return `${op.kind} ${op.table}: ${describeFix(op.fix)}`;
    case "execute":
      return op.kind;
  }
}

/**
 * What a plan deletes, one line for each table and column.
 *
 * A rename nobody confirmed looks exactly like this, so the line says how to turn it
 * into one. A constraint a repair drops is listed too: it may have been added by hand.
 *
 * @param operations The operations.
 * @returns The warnings; empty when no data is lost.
 */
export function destructiveChanges(operations: readonly Operation[]): string[] {
  const column = (table: string, name: string): string =>
    `drops the column ${table}.${name} and its data; if it was renamed, generate again with --rename-column ${table}.${name}:<new name>`;
  return operations.flatMap((op) => {
    switch (op.kind) {
      case "drop_table":
        return [
          `drops the table ${op.table.name} and its data; if it was renamed, generate again with --rename-table ${op.table.name}:<new name>`,
        ];
      case "drop_column":
        return [column(op.table, op.column.name)];
      case "recreate_table":
        return Object.keys(op.from.columns)
          .filter((name) => !op.to.columns[name])
          .map((name) => column(op.to.name, name));
      case "repair":
        return op.fix.type === "drop_unique" || op.fix.type === "drop_foreign_key"
          ? [
              `drops the constraint ${op.fix.constraint.name} of ${op.table}, which no migration declares`,
            ]
          : [];
      default:
        return [];
    }
  });
}
