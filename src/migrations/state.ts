/**
 * tempest-db-js — the schema an operation leaves behind.
 *
 * Applies one operation to an in-memory `SchemaIR`. The differ uses it to know the
 * state between two operations, replay uses it to rebuild the current schema from
 * the migration files, and the runner uses it to know what a table looks like when
 * an operation only carries its name.
 */

import {
  type CheckIR,
  type ColumnIR,
  type ForeignKeyIR,
  type IndexIR,
  type SchemaIR,
  type TableIR,
  type UniqueConstraintIR,
  columnsInCondition,
  renameConditionColumns,
} from "./ir.js";
import type { Operation } from "./operations.js";

/** Replace one table, leaving a table the schema does not know alone. */
function withTable(
  schema: SchemaIR,
  name: string,
  change: (table: TableIR) => TableIR,
): SchemaIR {
  const table: TableIR | undefined = schema.tables[name];
  if (!table) return schema;
  return { tables: { ...schema.tables, [name]: change(table) } };
}

/** Put `item` in a named list, replacing the one with the same name. */
function put<T extends { readonly name: string }>(list: readonly T[], item: T): T[] {
  return [...without(list, item.name), item];
}

/** Take the named item out of a list. */
function without<T extends { readonly name: string }>(
  list: readonly T[],
  name: string,
): T[] {
  return list.filter((item) => item.name !== name);
}

/** Point the foreign keys of every table at a renamed table or column. */
function repointForeignKeys(
  schema: SchemaIR,
  target: string,
  renamed: { readonly table: string; readonly column: (name: string) => string },
): SchemaIR {
  const tables: Record<string, TableIR> = {};
  for (const [name, table] of Object.entries(schema.tables)) {
    const columns: Record<string, ColumnIR> = {};
    for (const [key, col] of Object.entries(table.columns)) {
      columns[key] =
        col.references?.table === target
          ? {
              ...col,
              references: {
                ...col.references,
                table: renamed.table,
                column: renamed.column(col.references.column),
              },
            }
          : col;
    }
    const foreignKeys: ForeignKeyIR[] = table.foreignKeys.map((fk) =>
      fk.refTable === target
        ? {
            ...fk,
            refTable: renamed.table,
            refColumns: fk.refColumns.map(renamed.column),
          }
        : fk,
    );
    tables[name] = { ...table, columns, foreignKeys };
  }
  return { tables };
}

/** Rename a table, and every foreign key that points at it. */
function renameTable(schema: SchemaIR, from: string, to: string): SchemaIR {
  if (!schema.tables[from]) return schema;
  const tables: Record<string, TableIR> = {};
  for (const [name, table] of Object.entries(schema.tables)) {
    tables[name === from ? to : name] = name === from ? { ...table, name: to } : table;
  }
  return repointForeignKeys({ tables }, from, { table: to, column: (name) => name });
}

/** Rename a column everywhere the schema mentions it. */
function renameColumn(
  schema: SchemaIR,
  tableName: string,
  from: string,
  to: string,
): SchemaIR {
  if (!schema.tables[tableName]?.columns[from]) return schema;
  const rename = (name: string): string => (name === from ? to : name);
  const renamed: SchemaIR = withTable(schema, tableName, (table) => {
    const columns: Record<string, ColumnIR> = {};
    for (const [name, col] of Object.entries(table.columns)) {
      columns[rename(name)] = name === from ? { ...col, name: to } : col;
    }
    return {
      ...table,
      columns,
      primaryKey: table.primaryKey.map(rename),
      uniqueConstraints: table.uniqueConstraints.map(
        (uc): UniqueConstraintIR => ({ ...uc, columns: uc.columns.map(rename) }),
      ),
      foreignKeys: table.foreignKeys.map(
        (fk): ForeignKeyIR => ({ ...fk, columns: fk.columns.map(rename) }),
      ),
      checks: table.checks.map(
        (ck): CheckIR => ({
          ...ck,
          expression: renameConditionColumns(ck.expression, rename),
        }),
      ),
      indexes: table.indexes.map(
        (ix): IndexIR => ({
          ...ix,
          columns: ix.columns.map(rename),
          where: ix.where ? renameConditionColumns(ix.where, rename) : null,
        }),
      ),
    };
  });
  return repointForeignKeys(renamed, tableName, { table: tableName, column: rename });
}

/**
 * Drop a column and what cannot exist without it.
 *
 * PostgreSQL drops the constraints and indexes that involve the column, the whole
 * primary key included. Keeping them here would leave a table no database can
 * create.
 */
function dropColumn(table: TableIR, name: string): TableIR {
  const columns: Record<string, ColumnIR> = { ...table.columns };
  delete columns[name];
  return {
    ...table,
    columns,
    primaryKey: table.primaryKey.includes(name) ? [] : table.primaryKey,
    uniqueConstraints: table.uniqueConstraints.filter((uc) => !uc.columns.includes(name)),
    foreignKeys: table.foreignKeys.filter((fk) => !fk.columns.includes(name)),
    checks: table.checks.filter((ck) => !columnsInCondition(ck.expression).has(name)),
    indexes: table.indexes.filter(
      (ix) =>
        !ix.columns.includes(name) &&
        !(ix.where && columnsInCondition(ix.where).has(name)),
    ),
  };
}

/** Give a table another primary key; its columns become `NOT NULL`. */
function changePrimaryKey(table: TableIR, primaryKey: readonly string[]): TableIR {
  const columns: Record<string, ColumnIR> = {};
  for (const [name, col] of Object.entries(table.columns)) {
    const member: boolean = primaryKey.includes(name);
    columns[name] = { ...col, primaryKey: member, notNull: col.notNull || member };
  }
  return { ...table, columns, primaryKey };
}

/**
 * Apply one operation to a schema.
 *
 * @param schema The schema before it.
 * @param op The operation.
 * @returns The schema after it; `schema` is not changed.
 */
export function applyOperation(schema: SchemaIR, op: Operation): SchemaIR {
  switch (op.kind) {
    case "create_table":
      return { tables: { ...schema.tables, [op.table.name]: op.table } };
    case "drop_table": {
      const tables: Record<string, TableIR> = { ...schema.tables };
      delete tables[op.table.name];
      return { tables };
    }
    case "rename_table":
      return renameTable(schema, op.from, op.to);
    case "recreate_table": {
      const tables: Record<string, TableIR> = { ...schema.tables };
      delete tables[op.from.name];
      tables[op.to.name] = op.to;
      return { tables };
    }
    case "add_column":
      return withTable(schema, op.table, (table) => ({
        ...table,
        columns: { ...table.columns, [op.column.name]: op.column },
      }));
    case "drop_column":
      return withTable(schema, op.table, (table) => dropColumn(table, op.column.name));
    case "alter_column":
      return withTable(schema, op.table, (table) => ({
        ...table,
        columns: { ...table.columns, [op.name]: op.to },
      }));
    case "rename_column":
      return renameColumn(schema, op.table, op.from, op.to);
    case "alter_primary_key":
      return withTable(schema, op.table, (table) => changePrimaryKey(table, op.to));
    case "create_index":
      return withTable(schema, op.table, (table) => ({
        ...table,
        indexes: put(table.indexes, op.index),
      }));
    case "drop_index":
      return withTable(schema, op.table, (table) => ({
        ...table,
        indexes: without(table.indexes, op.index.name),
      }));
    case "add_constraint":
    case "drop_constraint":
      return withTable(schema, op.table, (table) => changeConstraint(table, op));
    case "repair":
    case "execute":
      return schema;
  }
}

/** Add or drop one table-level constraint. */
function changeConstraint(
  table: TableIR,
  op: Extract<Operation, { kind: "add_constraint" | "drop_constraint" }>,
): TableIR {
  const add: boolean = op.kind === "add_constraint";
  const named = op.constraint;
  switch (named.type) {
    case "unique":
      return {
        ...table,
        uniqueConstraints: add
          ? put(table.uniqueConstraints, named.constraint)
          : without(table.uniqueConstraints, named.constraint.name),
      };
    case "check":
      return {
        ...table,
        checks: add
          ? put(table.checks, named.constraint)
          : without(table.checks, named.constraint.name),
      };
    case "foreignKey":
      return {
        ...table,
        foreignKeys: add
          ? put(table.foreignKeys, named.constraint)
          : without(table.foreignKeys, named.constraint.name),
      };
  }
}
