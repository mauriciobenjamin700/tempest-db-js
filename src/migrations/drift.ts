/**
 * tempest-db-js — comparing a live schema with the models.
 *
 * Every rule here is about telling a difference from a spelling. A database reports
 * what it stored, not what was written, so each side is reduced to what both can
 * say, and nothing that both can say is skipped.
 */

import type { ColumnType } from "../index.js";
import { postgresName } from "./ddl-common.js";
import { isNumberedKey, renderColumnType } from "./ddl-common.js";
import { actionsOf, foreignKeysOf } from "./foreign-keys.js";
import type { PostgresCatalog, PostgresTable } from "./introspect-postgres.js";
import { type SqliteAffinity, sqliteAffinity } from "./introspect-sqlite.js";
import type { ColumnIR, ForeignKeyIR, IndexIR, SchemaIR, TableIR } from "./ir.js";
import { uniqueId, withoutRepeatedKeys } from "./keys.js";

/**
 * Text that is equal for two foreign keys that do the same thing.
 *
 * The columns are paired and sorted, because the order a composite key lists them in
 * changes nothing. An action is only spelled when it is not the default.
 */
export function foreignKeyId(key: ForeignKeyIR): string {
  const pairs: [string, string][] = key.columns
    .map((name, at): [string, string] => [name, key.refColumns[at] ?? ""])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const { onDelete, onUpdate } = actionsOf(key);
  const actions: string = [
    onDelete === "no action" ? "" : ` on delete ${onDelete}`,
    onUpdate === "no action" ? "" : ` on update ${onUpdate}`,
  ].join("");
  return `${pairs.map(([name]) => name).join(",")}=>${key.refTable}(${pairs.map(([, ref]) => ref).join(",")})${actions}`;
}

/**
 * A table's constraints as comparable text.
 *
 * It merges the column-level (`.unique()` / `.references()`) and table-level
 * (`tableArgs`) forms: a database does not remember which one was used.
 */
function constraintIds(table: TableIR): { fks: Set<string>; uniques: Set<string> } {
  return {
    fks: new Set(foreignKeysOf(table).map(({ key }) => foreignKeyId(key))),
    uniques: new Set([
      ...Object.values(table.columns)
        .filter((col) => col.unique)
        .map((col) => uniqueId([col.name])),
      ...table.uniqueConstraints.map((uc) => uniqueId(uc.columns)),
    ]),
  };
}

/** Report what one side has and the other does not. */
function differences(
  expected: Iterable<string>,
  actual: Iterable<string>,
  describe: (id: string) => string,
): string[] {
  const wanted: Set<string> = new Set(expected);
  const found: Set<string> = new Set(actual);
  return [
    ...[...wanted]
      .filter((id) => !found.has(id))
      .map((id) => `${describe(id)} is missing from the database`),
    ...[...found]
      .filter((id) => !wanted.has(id))
      .map((id) => `${describe(id)} exists in the database but not in the model`),
  ];
}

/**
 * Compare the constraints and indexes of one table.
 *
 * An index is compared by name, columns, uniqueness, and whether it is partial. The
 * predicate itself comes back as SQL text, and comparing text with the condition the
 * model has would report every difference in spelling.
 */
function constraintDrift(actual: TableIR, expected: TableIR): string[] {
  const name: string = expected.name;
  const wanted = constraintIds(expected);
  const found = constraintIds(actual);
  const shape = (ix: IndexIR): string =>
    `${ix.columns.join(",")}${ix.unique ? " unique" : ""}${ix.where || ix.predicate !== undefined ? " partial" : ""}`;
  const shapes = (table: TableIR): Map<string, string> =>
    new Map(table.indexes.map((ix) => [ix.name, shape(ix)]));
  const expectedShapes: Map<string, string> = shapes(expected);
  const actualShapes: Map<string, string> = shapes(actual);
  return [
    ...differences(wanted.fks, found.fks, (id) => `foreign key "${name}: ${id}"`),
    ...differences(
      wanted.uniques,
      found.uniques,
      (id) => `unique constraint "${name}: (${(JSON.parse(id) as string[]).join(",")})"`,
    ),
    ...differences(
      expectedShapes.keys(),
      actualShapes.keys(),
      (id) => `index "${name}.${id}"`,
    ),
    ...[...expectedShapes].flatMap(([id, text]) => {
      const other: string | undefined = actualShapes.get(id);
      return other === undefined || other === text
        ? []
        : [`index "${name}.${id}" differs: model (${text}), db (${other})`];
    }),
  ];
}

/** Compare two schemas, with the rules of one database for a column. */
function compareSchemas(
  live: SchemaIR,
  declared: SchemaIR,
  columnDrift: (actual: ColumnIR, expected: ColumnIR, table: TableIR) => string[],
  tableDrift: (expected: TableIR) => string[],
): string[] {
  const actual: SchemaIR = withoutRepeatedKeys(live);
  const expected: SchemaIR = withoutRepeatedKeys(declared);
  const issues: string[] = [];
  for (const [name, table] of Object.entries(expected.tables)) {
    const found: TableIR | undefined = actual.tables[name];
    if (!found) {
      issues.push(`table "${name}" is missing from the database`);
      continue;
    }
    for (const col of Object.values(table.columns)) {
      const column: ColumnIR | undefined = found.columns[col.name];
      const what = `column "${name}.${col.name}"`;
      if (!column) {
        issues.push(`${what} is missing from the database`);
        continue;
      }
      issues.push(...columnDrift(column, col, table).map((issue) => `${what} ${issue}`));
      if (col.notNull !== column.notNull) issues.push(`${what} nullability differs`);
      if (col.primaryKey !== column.primaryKey) {
        issues.push(`${what} primary-key flag differs`);
      }
    }
    for (const column of Object.keys(found.columns)) {
      if (!table.columns[column]) {
        issues.push(
          `column "${name}.${column}" exists in the database but not in the model`,
        );
      }
    }
    issues.push(...constraintDrift(found, table), ...tableDrift(table));
  }
  for (const name of Object.keys(actual.tables)) {
    if (!expected.tables[name]) {
      issues.push(`table "${name}" exists in the database but not in the models`);
    }
  }
  return issues;
}

/**
 * Compare an introspected SQLite schema against the reflected models.
 *
 * Types are compared by affinity: SQLite stores every string as `TEXT`, so `varchar`
 * against `TEXT` is not a difference.
 *
 * `CHECK` constraints are not compared. SQLite keeps them inside the text of the
 * `CREATE TABLE`, and text is not the condition the model has.
 *
 * @param actual The schema read from the database.
 * @param expected The schema reflected from the models.
 * @returns A list of human-readable drift messages — empty means no drift.
 */
export function compareSqliteSchemas(actual: SchemaIR, expected: SchemaIR): string[] {
  const affinity = (type: ColumnType): SqliteAffinity =>
    sqliteAffinity(renderColumnType(type, "sqlite"));
  return compareSchemas(
    actual,
    expected,
    (found, wanted) => {
      const [model, db] = [affinity(wanted.type), affinity(found.type)];
      return model === db ? [] : [`affinity differs: model ${model}, db ${db}`];
    },
    () => [],
  );
}

/** The comparable name of a PostgreSQL type (`varchar(50)`, `text[]`). */
export function describeType(type: ColumnType): string {
  const { kind, meta } = type;
  switch (kind) {
    case "varchar":
      return meta.length === undefined ? "varchar" : `varchar(${meta.length})`;
    case "char":
      return `char(${meta.length ?? 1})`;
    case "numeric":
      return meta.precision === undefined
        ? "numeric"
        : `numeric(${meta.precision}, ${meta.scale ?? 0})`;
    case "time":
      return meta.withTimezone ? "time with time zone" : "time";
    case "datetime":
    case "timestamp":
      return meta.withTimezone ? "timestamp with time zone" : "timestamp";
    case "json":
      return meta.jsonb ? "jsonb" : "json";
    case "enum":
      return `enum(${(meta.values ?? []).join(", ")})`;
    case "array":
      return `${describeElement(meta.element)}[]`;
    default:
      return kind;
  }
}

/**
 * The comparable name of an array's element.
 *
 * PostgreSQL does not keep the number of dimensions, nor a length inside an array it
 * would report, and the values of an enum element are stored as text.
 */
function describeElement(element: ColumnType | undefined): string {
  if (!element) return "unknown";
  if (element.kind === "array") return describeElement(element.meta.element);
  if (element.kind === "enum") return "text";
  if (element.kind === "json" || element.meta.withTimezone) return describeType(element);
  return element.kind === "datetime" ? "timestamp" : element.kind;
}

/** Compare how a column is numbered. */
function numberingDrift(found: ColumnIR, wanted: ColumnIR, table: TableIR): string[] {
  if (wanted.identity) {
    return wanted.identity === found.identity
      ? []
      : [`identity differs: model ${wanted.identity}, db ${found.identity ?? "none"}`];
  }
  const numbered: boolean = isNumberedKey(table, wanted);
  if (numbered && !found.identity) {
    return ["is not numbered by the database, so an insert without it fails"];
  }
  return found.identity && !numbered && wanted.default === null
    ? [`identity differs: model none, db ${found.identity}`]
    : [];
}

/**
 * Compare a live PostgreSQL schema against the reflected models.
 *
 * `CHECK` constraints are compared by name only: PostgreSQL rewrites their text.
 *
 * @param catalog The live tables.
 * @param expected The schema reflected from the models.
 * @returns A list of human-readable drift messages — empty means no drift.
 */
export function comparePostgres(catalog: PostgresCatalog, expected: SchemaIR): string[] {
  const tables: Record<string, TableIR> = {};
  for (const [name, { table }] of Object.entries(catalog)) tables[name] = table;
  const renamed: Record<string, TableIR> = {};
  for (const [name, table] of Object.entries(expected.tables)) {
    renamed[name] = {
      ...table,
      indexes: table.indexes.map((ix) => ({ ...ix, name: postgresName(ix.name) })),
    };
  }
  return compareSchemas(
    { tables },
    { tables: renamed },
    (found, wanted, table) => {
      const live = catalog[table.name] as PostgresTable;
      const model: string = describeType(wanted.type);
      const db: string = live.foreignTypes[found.name] ?? describeType(found.type);
      return [
        ...(model === db ? [] : [`type differs: model ${model}, db ${db}`]),
        ...numberingDrift(found, wanted, table),
      ];
    },
    (table) => {
      const live = catalog[table.name] as PostgresTable;
      return [
        ...differences(
          table.checks.map((ck) => postgresName(ck.name)),
          live.checks,
          (id) => `check constraint "${table.name}.${id}"`,
        ),
        ...live.invalidIndexes.map(
          (id) =>
            `index "${table.name}.${id}" is invalid: a CREATE INDEX CONCURRENTLY failed and left it behind; drop it and create it again`,
        ),
      ];
    },
  );
}
