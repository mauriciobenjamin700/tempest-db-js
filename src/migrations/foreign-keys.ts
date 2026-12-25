/**
 * tempest-db-js — foreign keys as edges between tables.
 *
 * A foreign key is declared on a column or on the table, and either way it decides
 * what may be created, changed and dropped first. This module gives both forms one
 * shape, answers what an edge depends on, and orders tables by it.
 */

import { canonical } from "./canonical.js";
import type { ColumnIR, ForeignKeyIR, SchemaIR, TableIR } from "./ir.js";

/** One foreign key, wherever it was declared. */
export interface ForeignKeyEdge {
  /** The table that holds it. */
  readonly table: string;
  /** The column it was declared on, or `null` for a table-level one. */
  readonly column: string | null;
  /** The key in the table-level shape; a column-level one has no name. */
  readonly key: ForeignKeyIR;
}

/**
 * The column-level foreign key of a column, in the table-level shape.
 *
 * @param col The column.
 * @returns The key without a name, or `null` when the column references nothing.
 */
export function columnForeignKey(col: ColumnIR): ForeignKeyIR | null {
  if (!col.references) return null;
  const { table, column, onDelete, onUpdate } = col.references;
  return {
    name: "",
    columns: [col.name],
    refTable: table,
    refColumns: [column],
    onDelete,
    onUpdate,
  };
}

/** Every foreign key a table holds. */
export function foreignKeysOf(table: TableIR): ForeignKeyEdge[] {
  const onColumns: ForeignKeyEdge[] = Object.values(table.columns).flatMap((col) => {
    const key: ForeignKeyIR | null = columnForeignKey(col);
    return key ? [{ table: table.name, column: col.name, key }] : [];
  });
  return [
    ...onColumns,
    ...table.foreignKeys.map((key) => ({ table: table.name, column: null, key })),
  ];
}

/** Text that is equal for two edges that are the same foreign key. */
export function edgeId(edge: ForeignKeyEdge): string {
  return canonical({ ...edge, key: { ...edge.key, ...actionsOf(edge.key) } });
}

/** The referential actions, with the default spelled out. */
export function actionsOf(key: Pick<ForeignKeyIR, "onDelete" | "onUpdate">): {
  readonly onDelete: string;
  readonly onUpdate: string;
} {
  return {
    onDelete: key.onDelete ?? "no action",
    onUpdate: key.onUpdate ?? "no action",
  };
}

/** Whether two column lists name the same columns, in any order. */
export function sameColumns(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && canonical([...a].sort()) === canonical([...b].sort());
}

/**
 * What guarantees some columns unique, as comparable text.
 *
 * A unique index counts: PostgreSQL accepts one under a foreign key, and picks it even
 * when there is a primary key over the same columns, if it is the older of the two.
 */
function keysOver(table: TableIR, columns: readonly string[]): string {
  const [only] = columns;
  return canonical([
    sameColumns(table.primaryKey, columns),
    columns.length === 1 && table.columns[only as string]?.unique === true,
    [...table.uniqueConstraints, ...table.indexes.filter((ix) => ix.unique && !ix.where)]
      .filter((unique) => sameColumns(unique.columns, columns))
      .map((unique) => unique.name)
      .sort(),
  ]);
}

/**
 * Whether the key an edge points at is the same before and after a migration.
 *
 * When it is not, the foreign key cannot stay in place while the key is replaced or
 * its columns change type, even if the model never touched the foreign key itself.
 * PostgreSQL ties it to one constraint, so a second one over the same columns does not
 * keep it alive.
 *
 * @param edge The foreign key.
 * @param current The schema before.
 * @param target The schema after.
 * @returns True when nothing under the edge moves.
 */
export function pointsAtStableKey(
  edge: ForeignKeyEdge,
  current: SchemaIR,
  target: SchemaIR,
): boolean {
  const before: TableIR | undefined = current.tables[edge.key.refTable];
  const after: TableIR | undefined = target.tables[edge.key.refTable];
  if (!before || !after) return false;
  return (
    keysOver(before, edge.key.refColumns) === keysOver(after, edge.key.refColumns) &&
    sameColumns(before.primaryKey, after.primaryKey) &&
    edge.key.refColumns.every(
      (name) =>
        canonical(before.columns[name]?.type) === canonical(after.columns[name]?.type),
    )
  );
}

/**
 * Order tables so each comes after the ones it references.
 *
 * @param tables The tables, all created or all dropped by one migration.
 * @returns The tables in creation order, and the edges that point forward because
 *   the tables reference each other in a cycle.
 */
export function creationOrder(tables: readonly TableIR[]): {
  readonly order: readonly TableIR[];
  readonly cyclic: readonly ForeignKeyEdge[];
} {
  const byName: Map<string, TableIR> = new Map(tables.map((t) => [t.name, t]));
  const order: TableIR[] = [];
  const cyclic: ForeignKeyEdge[] = [];
  const started: Set<string> = new Set();
  const visit = (table: TableIR): void => {
    started.add(table.name);
    for (const edge of foreignKeysOf(table)) {
      const parent: TableIR | undefined = byName.get(edge.key.refTable);
      if (!parent || parent === table) continue;
      if (!started.has(parent.name)) visit(parent);
      else if (!order.includes(parent)) cyclic.push(edge);
    }
    order.push(table);
  };
  for (const table of tables) if (!started.has(table.name)) visit(table);
  return { order, cyclic };
}
