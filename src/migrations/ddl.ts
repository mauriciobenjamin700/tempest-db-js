/**
 * tempest-db-js — Phase 6/9: DDL rendering.
 *
 * Renders the dialect-neutral IR + operations to concrete SQL per dialect. The same
 * operation yields the right DDL for SQLite, PostgreSQL or MySQL, and every
 * statement a migration runs comes from here or from the modules this one is built
 * on.
 */

import type { Dialect } from "../url.js";
import {
  columnConstraintSuffix,
  isNumberedKey,
  quoteId,
  quoteList,
  renderColumnType,
  renderConstraint,
  renderCreateIndex,
  renderDefault,
  renderDropIndex,
  renderIdentity,
  tableConstraintClauses,
} from "./ddl-common.js";
import {
  type TableScope,
  addNamedConstraint,
  dropNamedConstraint,
  dropPostgresIndex,
} from "./ddl-postgres-constraints.js";
import { withoutEnumTypes } from "./ddl-postgres-enum.js";
import { renderRepair } from "./ddl-postgres-repair.js";
import {
  alterPostgresColumn,
  alterPostgresPrimaryKey,
  postgresColumn,
  renamePostgres,
} from "./ddl-postgres.js";
import { createSqliteTable, rebuildSqliteTable, sameSqliteTable } from "./ddl-sqlite.js";
import { type ColumnIR, type SchemaIR, type TableIR, emptySchema } from "./ir.js";
import { lowerOperation, tableOf } from "./lower.js";
import type { Operation } from "./operations.js";
import { applyOperation } from "./state.js";

export {
  renderColumnType,
  renderCreateIndex,
  renderDefault,
  renderDropIndex,
  renderPredicate,
} from "./ddl-common.js";

/**
 * Render one column definition: `"name" TYPE [NOT NULL] [DEFAULT x] [UNIQUE]
 * [REFERENCES ...]`.
 *
 * @param col The column.
 * @param dialect The target dialect.
 * @returns The definition. A PostgreSQL enum column comes out as `TEXT`, because its
 *   type is named after a table this function is not given; the operations render it
 *   with its type.
 */
export function renderColumnDef(col: ColumnIR, dialect: Dialect): string {
  let sql = `${quoteId(col.name, dialect)} ${renderColumnType(col.type, dialect)}`;
  if (col.notNull) sql += " NOT NULL";
  if (col.identity) sql += ` ${renderIdentity(col, dialect)}`;
  if (col.default !== null) {
    sql += ` DEFAULT ${renderDefault(col.default, dialect, col.type)}`;
  }
  return sql + columnConstraintSuffix(col, dialect);
}

/** Render a MySQL column definition, numbered when it is the table's lone key. */
function mysqlColumn(col: ColumnIR, numbered: boolean): string {
  return numbered
    ? `${quoteId(col.name, "mysql")} ${renderColumnType(col.type, "mysql")} NOT NULL AUTO_INCREMENT${columnConstraintSuffix(col, "mysql")}`
    : renderColumnDef(col, "mysql");
}

/**
 * Render a CREATE TABLE and what comes with it.
 *
 * On PostgreSQL the types of the enum columns come first. Indexes come last: they
 * are statements of their own, not table clauses.
 *
 * Auto-increment for a lone integer-family primary key (SQLAlchemy semantics):
 *   - SQLite: free via `INTEGER PRIMARY KEY` (rowid alias).
 *   - PostgreSQL: `SERIAL`/`BIGSERIAL`.
 *   - MySQL: `AUTO_INCREMENT` on the column (which must also be a key).
 */
function renderCreateTable(table: TableIR, dialect: Dialect): string[] {
  const indexes: string[] = table.indexes.map((ix) =>
    renderCreateIndex(table.name, ix, dialect),
  );
  if (dialect === "sqlite") return [createSqliteTable(table), ...indexes];
  const before: string[] = [];
  const clauses: string[] = Object.values(table.columns).map((col) => {
    const numbered: boolean = isNumberedKey(table, col);
    if (dialect === "mysql") return mysqlColumn(col, numbered);
    const rendered = postgresColumn(table.name, col, numbered);
    before.push(...rendered.before);
    return rendered.definition;
  });
  if (table.primaryKey.length > 0) {
    clauses.push(`PRIMARY KEY (${quoteList(table.primaryKey, dialect)})`);
  }
  clauses.push(...tableConstraintClauses(table, dialect));
  return [
    ...before,
    `CREATE TABLE ${quoteId(table.name, dialect)} (\n  ${clauses.join(",\n  ")}\n)`,
    ...indexes,
  ];
}

/**
 * The error for a change SQLite only makes by rebuilding a table nobody described.
 */
function needsRebuild(op: Operation): Error {
  const subject: string =
    op.kind === "add_constraint" || op.kind === "drop_constraint"
      ? `constraint ${op.constraint.constraint.name} on ${op.table}`
      : `table ${tableOf(op) ?? ""}`;
  return new Error(
    `${op.kind} on SQLite needs a table-rebuild (recreate_table); ${subject}. The runner does it by itself for a table the migrations created with operations; for one created by op.execute(), rebuild it there too.`,
  );
}

/** Render an operation in a dialect that alters columns in place. */
function renderAlteration(
  op: Extract<
    Operation,
    { kind: "alter_column" | "alter_primary_key" | "drop_constraint" }
  >,
  dialect: Exclude<Dialect, "sqlite">,
  scope: TableScope,
): string[] {
  const table: string = quoteId(op.table, dialect);
  if (op.kind === "drop_constraint") {
    if (dialect === "postgresql") {
      return [dropNamedConstraint(op.table, op.constraint, scope)];
    }
    const name: string = quoteId(op.constraint.constraint.name, dialect);
    const clauses = { unique: "INDEX", check: "CHECK", foreignKey: "FOREIGN KEY" };
    return [`ALTER TABLE ${table} DROP ${clauses[op.constraint.type]} ${name}`];
  }
  if (dialect === "postgresql") {
    return op.kind === "alter_column"
      ? alterPostgresColumn(op.table, op.from, op.to, scope)
      : alterPostgresPrimaryKey(op, scope);
  }
  return op.kind === "alter_column"
    ? alterMysqlColumn(op, scope)
    : alterMysqlPrimaryKey(op, scope);
}

/**
 * Render a MySQL column change.
 *
 * `MODIFY COLUMN` replaces the whole definition, so the numbering has to be written
 * again or it is lost. A `UNIQUE` in it would add another index every time; it is
 * added and dropped by itself, under the column name MySQL gives it.
 */
function alterMysqlColumn(
  op: Extract<Operation, { kind: "alter_column" }>,
  scope: TableScope,
): string[] {
  const table: string = quoteId(op.table, "mysql");
  const bare: ColumnIR = { ...op.to, unique: false, references: null };
  const name: string = quoteId(op.name, "mysql");
  return [
    ...(op.from.unique && !op.to.unique
      ? [`ALTER TABLE ${table} DROP INDEX ${name}`]
      : []),
    `ALTER TABLE ${table} MODIFY COLUMN ${mysqlColumn(bare, isNumberedKey(scope.after, bare))}`,
    ...(op.to.unique && !op.from.unique
      ? [`ALTER TABLE ${table} ADD UNIQUE (${name})`]
      : []),
  ];
}

/**
 * Render a MySQL primary key change, as one statement.
 *
 * An `AUTO_INCREMENT` column has to be a key at every moment, so the numbering, the
 * old key and the new one change together.
 */
function alterMysqlPrimaryKey(
  op: Extract<Operation, { kind: "alter_primary_key" }>,
  scope: TableScope,
): string[] {
  const numbered = (owner: TableIR | undefined, name: string): boolean => {
    const col: ColumnIR | undefined = owner?.columns[name];
    return col !== undefined && isNumberedKey(owner, col);
  };
  const modified: string[] = Object.values(scope.after?.columns ?? {})
    .filter((col) => numbered(scope.before, col.name) !== numbered(scope.after, col.name))
    .map((col) => {
      const bare: ColumnIR = { ...col, unique: false, references: null };
      return `MODIFY COLUMN ${mysqlColumn(bare, isNumberedKey(scope.after, col))}`;
    });
  const clauses: string[] = [
    ...(op.from.length > 0 ? ["DROP PRIMARY KEY"] : []),
    ...modified,
    ...(op.to.length > 0 ? [`ADD PRIMARY KEY (${quoteList(op.to, "mysql")})`] : []),
  ];
  return [`ALTER TABLE ${quoteId(op.table, "mysql")} ${clauses.join(", ")}`];
}

/** Render one operation the dialect has statements for. */
function renderNative(op: Operation, dialect: Dialect, scope: TableScope): string[] {
  switch (op.kind) {
    case "create_table":
      return renderCreateTable(op.table, dialect);
    case "drop_table": {
      const statement = `DROP TABLE ${quoteId(op.table.name, dialect)}`;
      return dialect === "postgresql"
        ? withoutEnumTypes(op.table.name, Object.values(op.table.columns), statement)
        : [statement];
    }
    case "rename_table":
      if (dialect === "postgresql") return renamePostgres(op, scope.before);
      return dialect === "mysql"
        ? [`RENAME TABLE ${quoteId(op.from, dialect)} TO ${quoteId(op.to, dialect)}`]
        : [
            `ALTER TABLE ${quoteId(op.from, dialect)} RENAME TO ${quoteId(op.to, dialect)}`,
          ];
    case "rename_column":
      return dialect === "postgresql"
        ? renamePostgres(op, scope.before)
        : [
            `ALTER TABLE ${quoteId(op.table, dialect)} RENAME COLUMN ${quoteId(op.from, dialect)} TO ${quoteId(op.to, dialect)}`,
          ];
    case "add_column": {
      const { before, definition } =
        dialect === "postgresql"
          ? postgresColumn(op.table, op.column, false)
          : { before: [], definition: renderColumnDef(op.column, dialect) };
      return [
        ...before,
        `ALTER TABLE ${quoteId(op.table, dialect)} ADD COLUMN ${definition}`,
      ];
    }
    case "drop_column": {
      const statement = `ALTER TABLE ${quoteId(op.table, dialect)} DROP COLUMN ${quoteId(op.column.name, dialect)}`;
      return dialect === "postgresql"
        ? withoutEnumTypes(op.table, [op.column], statement)
        : [statement];
    }
    case "recreate_table":
      return sameSqliteTable(op.from, op.to)
        ? []
        : [
            "PRAGMA foreign_keys=off",
            ...rebuildSqliteTable(op.from, op.to),
            "PRAGMA foreign_keys=on",
          ];
    case "add_constraint":
      if (dialect === "sqlite") throw needsRebuild(op);
      return [
        dialect === "postgresql"
          ? addNamedConstraint(op.table, op.constraint, scope)
          : `ALTER TABLE ${quoteId(op.table, dialect)} ADD ${renderConstraint(op.constraint, dialect)}`,
      ];
    case "alter_column":
    case "alter_primary_key":
    case "drop_constraint":
      if (dialect === "sqlite") throw needsRebuild(op);
      return renderAlteration(op, dialect, scope);
    case "create_index":
      return [renderCreateIndex(op.table, op.index, dialect)];
    case "drop_index":
      return [
        dialect === "postgresql"
          ? dropPostgresIndex(op.table, op.index.name)
          : renderDropIndex(op.table, op.index, dialect),
      ];
    case "repair":
      return dialect === "postgresql" ? renderRepair(op.table, op.fix) : [];
    case "execute":
      return [op.up];
  }
}

/** What surrounds an operation when it is rendered. */
export interface RenderContext {
  /**
   * The schema right before the operation. Without it a change is rendered from the
   * operation alone: SQLite refuses the ones that need the whole table, and a
   * PostgreSQL enum type is not renamed along with its column.
   */
  readonly schema?: SchemaIR | undefined;
  /** The operations before it in the same migration. */
  readonly earlier?: readonly Operation[] | undefined;
  /** The operations after it in the same transaction. */
  readonly later?: readonly Operation[] | undefined;
}

/**
 * Render an operation to one or more SQL statements for the dialect.
 *
 * @param op The operation.
 * @param dialect The target dialect.
 * @param context The schema around it, when it is known.
 * @returns The SQL statements, in order. Empty when the database already is what the
 *   operation asks for.
 * @throws Error When the operation is unsupported on the dialect (e.g. SQLite
 *   `alter_column` on a table the schema does not describe).
 */
export function renderOperation(
  op: Operation,
  dialect: Dialect,
  context: RenderContext = {},
): string[] {
  let schema: SchemaIR =
    context.schema ??
    (op.kind === "recreate_table"
      ? { tables: { [op.from.name]: op.from } }
      : emptySchema());
  const statements: string[] = [];
  for (const step of lowerOperation(op, dialect, schema, context.earlier)) {
    const next: SchemaIR = applyOperation(schema, step);
    const name: string = step.kind === "rename_table" ? step.from : (tableOf(step) ?? "");
    statements.push(
      ...renderNative(step, dialect, {
        before: schema.tables[name],
        after: next.tables[name],
        later: context.later,
      }),
    );
    schema = next;
  }
  return statements;
}
