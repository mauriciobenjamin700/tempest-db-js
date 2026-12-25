/**
 * tempest-db-js — one constraint for each set of columns that has to be unique.
 *
 * A model can say the same thing twice: `.primaryKey().unique()`, or `.unique()` on a
 * column that `tableArgs` lists as well. `CREATE TABLE` folds the repetition, in
 * PostgreSQL and SQLite alike, and `ALTER TABLE` does not. A migration that believed
 * the model would drop a constraint that was never there, or leave a second one
 * behind that a database created from the models does not have.
 */

import type { ColumnIR, SchemaIR, TableIR, UniqueConstraintIR } from "./ir.js";

/**
 * Text that is equal for two unique constraints over the same columns, whatever the
 * order.
 */
export function uniqueId(columns: readonly string[]): string {
  return JSON.stringify([...columns].sort());
}

/** The keys of a table that are constraints: its primary key and the unique ones. */
export function keyConstraintsOf(table: TableIR): (readonly string[])[] {
  return [
    ...(table.primaryKey.length > 0 ? [table.primaryKey] : []),
    ...Object.values(table.columns)
      .filter((col) => col.unique)
      .map((col) => [col.name]),
    ...table.uniqueConstraints.map((unique) => unique.columns),
  ];
}

/** Every key a foreign key may point at: the constraints, and the unique indexes. */
export function keysOf(table: TableIR): (readonly string[])[] {
  return [
    ...keyConstraintsOf(table),
    ...table.indexes.filter((ix) => ix.unique && !ix.where).map((ix) => ix.columns),
  ];
}

/**
 * Leave out the unique constraints that repeat another key of their table.
 *
 * The primary key wins, then the first constraint declared on the table, because it
 * has a name, then the one on the column.
 *
 * @param schema The schema, as declared or as read from a database.
 * @returns The schema with each key once.
 */
export function withoutRepeatedKeys(schema: SchemaIR): SchemaIR {
  const tables: Record<string, TableIR> = {};
  for (const [name, table] of Object.entries(schema.tables)) {
    const seen: Set<string> = new Set([uniqueId(table.primaryKey)]);
    const uniqueConstraints: UniqueConstraintIR[] = table.uniqueConstraints.filter(
      ({ columns }) => {
        const id: string = uniqueId(columns);
        const repeated: boolean = seen.has(id);
        seen.add(id);
        return !repeated;
      },
    );
    const columns: Record<string, ColumnIR> = {};
    for (const [key, col] of Object.entries(table.columns)) {
      const repeated: boolean = col.unique && seen.has(uniqueId([col.name]));
      columns[key] = repeated ? { ...col, unique: false } : col;
    }
    tables[name] = { ...table, columns, uniqueConstraints };
  }
  return { tables };
}
