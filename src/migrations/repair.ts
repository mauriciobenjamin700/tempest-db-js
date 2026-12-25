/**
 * tempest-db-js — repairing a PostgreSQL database that is not what its history says.
 *
 * Some earlier versions recorded a change as applied without making it: an enum column
 * became `TEXT`, a numbered key lost its `nextval`, a unique or foreign key never
 * changed. The history is right and the database is wrong, so comparing the models
 * with the history finds nothing. This compares the database with the history instead,
 * and plans what is missing.
 */

import { isNumberedKey } from "./ddl-common.js";
import { describeType, enumNameDrift, foreignKeyId } from "./drift.js";
import { type ForeignKeyEdge, foreignKeysOf } from "./foreign-keys.js";
import type { PostgresCatalog, PostgresTable } from "./introspect-postgres.js";
import {
  type ColumnIR,
  type SchemaIR,
  type TableIR,
  type UniqueConstraintIR,
  conditionsOver,
} from "./ir.js";
import { uniqueId, withoutRepeatedKeys } from "./keys.js";
import type { Operation, RepairFix } from "./operations.js";

/** The fixes of one table, in the order they can run across all of them. */
type Phase = readonly Operation[];

/** The unique constraints of a table in the table-level shape. */
function uniquesOf(table: TableIR): UniqueConstraintIR[] {
  return [
    ...Object.values(table.columns)
      .filter((col) => col.unique)
      .map((col) => ({ name: "", columns: [col.name] })),
    ...table.uniqueConstraints,
  ];
}

/** Whether an enum column has the values the history gives it, in a type of its own. */
function enumIsRight(entry: PostgresTable, live: ColumnIR, col: ColumnIR): boolean {
  return (
    describeType(live.type) === describeType(col.type) &&
    enumNameDrift(entry, entry.table.name, col.name) === null
  );
}

/** Whether a live column is numbered the way the history says. */
function numberingIsRight(live: ColumnIR, col: ColumnIR, numbered: boolean): boolean {
  if (numbered) return live.identity !== undefined;
  if (col.identity) return live.identity === col.identity;
  return live.identity === undefined || col.default !== null;
}

/**
 * Plan the fixes of one table.
 *
 * A foreign key to a table outside the schema was not made by a migration, so it is
 * reported by `check` and left alone here.
 */
function repairTable(
  entry: PostgresTable,
  live: TableIR,
  table: TableIR,
  schema: SchemaIR,
): Phase[] {
  const fix = (entry: RepairFix): Operation => ({
    kind: "repair",
    table: table.name,
    fix: entry,
  });

  const wantedKeys: ForeignKeyEdge[] = foreignKeysOf(table);
  const wantedKeyIds: Set<string> = new Set(
    wantedKeys.map(({ key }) => foreignKeyId(key)),
  );
  const liveKeyIds: Set<string> = new Set(live.foreignKeys.map(foreignKeyId));
  const wantedUniques: UniqueConstraintIR[] = uniquesOf(table);
  const wantedUniqueIds: Set<string> = new Set(
    wantedUniques.map(({ columns }) => uniqueId(columns)),
  );
  const liveUniqueIds: Set<string> = new Set(
    live.uniqueConstraints.map(({ columns }) => uniqueId(columns)),
  );
  const samePrimaryKey: boolean =
    uniqueId(live.primaryKey) === uniqueId(table.primaryKey);

  return [
    live.foreignKeys
      .filter(
        (key) => schema.tables[key.refTable] && !wantedKeyIds.has(foreignKeyId(key)),
      )
      .map((constraint) => fix({ type: "drop_foreign_key", constraint })),
    live.uniqueConstraints
      .filter(({ columns }) => !wantedUniqueIds.has(uniqueId(columns)))
      .map((constraint) => fix({ type: "drop_unique", constraint })),
    Object.values(table.columns).flatMap((col) => {
      const found: ColumnIR | undefined = live.columns[col.name];
      const numbered: boolean = isNumberedKey(table, col) && !col.identity;
      if (!found) return [];
      const right: boolean =
        numberingIsRight(found, col, numbered) &&
        (col.type.kind !== "enum" || enumIsRight(entry, found, col));
      if (right) return [];
      const { checks, indexes } = conditionsOver(table, col.name);
      const tied: boolean =
        col.type.kind === "enum" && checks.length + indexes.length > 0;
      return [
        fix({
          type: "column",
          column: col,
          numbered,
          ...(tied ? { conditions: { checks, indexes } } : {}),
        }),
      ];
    }),
    samePrimaryKey || table.primaryKey.length === 0
      ? []
      : [fix({ type: "primary_key", columns: table.primaryKey })],
    wantedUniques
      .filter(({ columns }) => !liveUniqueIds.has(uniqueId(columns)))
      .map((constraint) => fix({ type: "add_unique", constraint })),
    wantedKeys
      .filter(({ key }) => !liveKeyIds.has(foreignKeyId(key)))
      .map(({ key }) => fix({ type: "add_foreign_key", constraint: key })),
  ];
}

/**
 * Plan what brings a database back to its history.
 *
 * It covers what earlier versions skipped: the type and values of an enum column, the
 * numbering of a column, the primary key, and unique and foreign keys with their
 * actions. Every operation checks before it acts, so the same migration does nothing
 * on a database that is right, and it is its own way back.
 *
 * @param catalog The live tables, after every migration ran.
 * @param history The schema the migrations describe.
 * @returns The operations; empty when there is nothing of the kind to repair.
 */
export function planRepairs(catalog: PostgresCatalog, history: SchemaIR): Operation[] {
  const live: Record<string, TableIR> = {};
  for (const [name, entry] of Object.entries(catalog)) live[name] = entry.table;
  const actual: SchemaIR = withoutRepeatedKeys({ tables: live });
  const wanted: SchemaIR = withoutRepeatedKeys(history);
  const tables: Phase[][] = Object.values(wanted.tables).flatMap((table) => {
    const entry: PostgresTable | undefined = catalog[table.name];
    const found: TableIR | undefined = actual.tables[table.name];
    return entry && found ? [repairTable(entry, found, table, actual)] : [];
  });
  const phases: number = Math.max(0, ...tables.map((phase) => phase.length));
  return Array.from({ length: phases }, (_, at) => at).flatMap((at) =>
    tables.flatMap((phase) => phase[at] ?? []),
  );
}
