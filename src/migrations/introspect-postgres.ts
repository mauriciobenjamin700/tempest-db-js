/**
 * tempest-db-js — reading the live schema of a PostgreSQL database.
 *
 * It reads the catalogs by object id, in the schema unqualified names resolve to. A
 * table looked up by its name goes wrong for `"Users"`, which has to be quoted, and
 * for any schema other than `public`.
 */

import type { ColumnType, FkAction, IdentityMode } from "../index.js";
import { type Steps, query } from "./effects.js";
import type { ColumnIR, ForeignKeyIR, IndexIR, SchemaIR, TableIR } from "./ir.js";
import { VERSION_TABLE } from "./version-table.js";

/** One live table, with what the IR has no place for. */
export interface PostgresTable {
  readonly table: TableIR;
  /** The types the IR has no kind for, by column, as PostgreSQL names them. */
  readonly foreignTypes: Readonly<Record<string, string>>;
  /** The name of the type behind each enum column, with its schema if it is another. */
  readonly enumTypes: Readonly<Record<string, string>>;
  /** The names of the `CHECK` constraints; their text is not compared. */
  readonly checks: readonly string[];
  /** Indexes a failed `CREATE INDEX CONCURRENTLY` left behind. */
  readonly invalidIndexes: readonly string[];
}

/** Every table of the current schema, by name. */
export type PostgresCatalog = Readonly<Record<string, PostgresTable>>;

/** The IR kind of each built-in type, by its catalog name. */
const KINDS: Readonly<Record<string, ColumnType["kind"]>> = {
  int2: "smallint",
  int4: "integer",
  int8: "bigint",
  float4: "real",
  float8: "double",
  numeric: "numeric",
  varchar: "varchar",
  bpchar: "char",
  text: "text",
  bool: "boolean",
  date: "date",
  time: "time",
  timetz: "time",
  timestamp: "timestamp",
  timestamptz: "timestamp",
  bytea: "blob",
  json: "json",
  jsonb: "json",
  uuid: "uuid",
};

/** The size of the header `atttypmod` counts in its lengths. */
const MODIFIER_HEADER = 4;

interface ColumnRow {
  readonly table_name: string;
  readonly name: string;
  readonly not_null: boolean;
  readonly identity: string;
  readonly column_default: string | null;
  readonly type_name: string;
  readonly is_array: boolean;
  readonly is_enum: boolean;
  readonly enum_name: string;
  readonly modifier: number;
  readonly labels: unknown;
}

interface ConstraintRow {
  readonly table_name: string;
  readonly name: string;
  readonly kind: string;
  readonly columns: unknown;
  readonly ref_table: string | null;
  readonly ref_columns: unknown;
  readonly on_delete: string;
  readonly on_update: string;
}

interface IndexRow {
  readonly table_name: string;
  readonly name: string;
  readonly is_unique: boolean;
  readonly is_valid: boolean;
  readonly predicate: string | null;
  readonly columns: unknown;
}

/** The tables unqualified names resolve to, joined to whatever hangs from them. */
const LIVE_TABLES = `pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = current_schema() AND t.relkind IN ('r', 'p') AND t.relname <> '${VERSION_TABLE}'`;

/** A list of column names, in the order a key or index has them. */
const columnList = (numbers: string, relation: string, last = "true"): string =>
  `(SELECT array_to_json(array_agg(a.attname::text ORDER BY k.ord)) FROM unnest(${numbers}) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = ${relation} AND a.attnum = k.attnum WHERE ${last})`;

const COLUMNS_SQL = `
  SELECT t.relname::text AS table_name, a.attname::text AS name,
         a.attnotnull AS not_null, a.attidentity::text AS identity,
         pg_get_expr(d.adbin, d.adrelid) AS column_default,
         coalesce(e.typname, y.typname)::text AS type_name,
         e.oid IS NOT NULL AS is_array,
         coalesce(e.typtype, y.typtype) = 'e' AS is_enum,
         CASE WHEN y.typnamespace = t.relnamespace THEN y.typname::text
              ELSE y.oid::regtype::text END AS enum_name,
         a.atttypmod AS modifier,
         (SELECT array_to_json(array_agg(v.enumlabel::text ORDER BY v.enumsortorder))
            FROM pg_enum v WHERE v.enumtypid = y.oid) AS labels
    FROM ${LIVE_TABLES}
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_type y ON y.oid = a.atttypid
    LEFT JOIN pg_type e ON e.oid = y.typelem AND y.typcategory = 'A'
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   ORDER BY t.relname, a.attnum`;

const CONSTRAINTS_SQL = `
  SELECT t.relname::text AS table_name, c.conname::text AS name, c.contype::text AS kind,
         ${columnList("c.conkey", "c.conrelid")} AS columns,
         CASE WHEN r.relnamespace = t.relnamespace THEN r.relname::text
              ELSE c.confrelid::regclass::text END AS ref_table,
         ${columnList("c.confkey", "c.confrelid")} AS ref_columns,
         c.confdeltype::text AS on_delete, c.confupdtype::text AS on_update
    FROM ${LIVE_TABLES}
    JOIN pg_constraint c ON c.conrelid = t.oid AND c.contype IN ('p', 'u', 'f', 'c')
    LEFT JOIN pg_class r ON r.oid = c.confrelid
   ORDER BY t.relname, c.conname`;

const INDEXES_SQL = `
  SELECT t.relname::text AS table_name, i.relname::text AS name,
         x.indisunique AS is_unique, x.indisvalid AS is_valid,
         pg_get_expr(x.indpred, x.indrelid) AS predicate,
         ${columnList("x.indkey", "x.indrelid", "k.ord <= x.indnkeyatts")} AS columns
    FROM ${LIVE_TABLES}
    JOIN pg_index x ON x.indrelid = t.oid AND x.indexprs IS NULL
    JOIN pg_class i ON i.oid = x.indexrelid
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conindid = x.indexrelid AND c.contype IN ('p', 'u', 'x'))
   ORDER BY t.relname, i.relname`;

/** Read a JSON list, parsed or not: drivers differ in what they do with `json`. */
function names(value: unknown): string[] {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

/** The IR type of a live column, or `null` when the IR has no kind for it. */
function typeOf(row: ColumnRow): ColumnType | null {
  if (row.is_array) {
    const element: ColumnType | null = typeOf({ ...row, is_array: false, modifier: -1 });
    return element && { kind: "array", meta: { element } };
  }
  if (row.is_enum) return { kind: "enum", meta: { values: names(row.labels) } };
  const kind: ColumnType["kind"] | undefined = KINDS[row.type_name];
  if (!kind) return null;
  const size: number = row.modifier - MODIFIER_HEADER;
  switch (row.type_name) {
    case "varchar":
    case "bpchar":
      return { kind, meta: size >= 0 ? { length: size } : {} };
    case "numeric":
      return {
        kind,
        meta: size >= 0 ? { precision: (size >> 16) & 0xffff, scale: size & 0x7ff } : {},
      };
    case "timetz":
    case "timestamptz":
      return { kind, meta: { withTimezone: true } };
    case "jsonb":
      return { kind, meta: { jsonb: true } };
    default:
      return { kind, meta: {} };
  }
}

/**
 * How PostgreSQL numbers a column.
 *
 * A `SERIAL` column is not an identity to the catalog — it is a default calling
 * `nextval` — but it numbers rows the same way, so it reads as `"byDefault"`.
 */
function identityOf(row: ColumnRow): IdentityMode | undefined {
  if (row.identity === "a") return "always";
  if (row.identity === "d") return "byDefault";
  return row.column_default?.startsWith("nextval(") ? "byDefault" : undefined;
}

/** The referential actions, by the letter `pg_constraint` keeps. */
const ACTIONS: Readonly<Record<string, FkAction>> = {
  r: "restrict",
  c: "cascade",
  n: "set null",
  d: "set default",
};

/** Turn a constraint row into a foreign key. */
function foreignKeyOf(row: ConstraintRow): ForeignKeyIR {
  const onDelete: FkAction | undefined = ACTIONS[row.on_delete];
  const onUpdate: FkAction | undefined = ACTIONS[row.on_update];
  return {
    name: row.name,
    columns: names(row.columns),
    refTable: row.ref_table ?? "",
    refColumns: names(row.ref_columns),
    ...(onDelete ? { onDelete } : {}),
    ...(onUpdate ? { onUpdate } : {}),
  };
}

/** Turn an index row into an index. */
function indexOf(row: IndexRow): IndexIR {
  return {
    name: row.name,
    columns: names(row.columns),
    unique: row.is_unique === true,
    where: null,
    ...(row.predicate === null ? {} : { predicate: row.predicate }),
  };
}

/** Put together the rows of one table. */
function assemble(
  name: string,
  columnRows: readonly ColumnRow[],
  constraints: readonly ConstraintRow[],
  indexes: readonly IndexRow[],
): PostgresTable {
  const ofKind = (kind: string): ConstraintRow[] =>
    constraints.filter((row) => row.kind === kind);
  const primaryKey: string[] = names(ofKind("p")[0]?.columns);
  const columns: Record<string, ColumnIR> = {};
  const foreignTypes: Record<string, string> = {};
  const enumTypes: Record<string, string> = {};
  for (const row of columnRows) {
    const type: ColumnType | null = typeOf(row);
    const identity: IdentityMode | undefined = identityOf(row);
    if (!type) foreignTypes[row.name] = `${row.type_name}${row.is_array ? "[]" : ""}`;
    if (type?.kind === "enum") enumTypes[row.name] = row.enum_name;
    columns[row.name] = {
      name: row.name,
      type: type ?? { kind: "text", meta: {} },
      notNull: row.not_null === true,
      primaryKey: primaryKey.includes(row.name),
      default: null,
      unique: false,
      references: null,
      ...(identity ? { identity } : {}),
    };
  }
  return {
    table: {
      name,
      columns,
      primaryKey,
      uniqueConstraints: ofKind("u").map((row) => ({
        name: row.name,
        columns: names(row.columns),
      })),
      foreignKeys: ofKind("f").map(foreignKeyOf),
      checks: [],
      indexes: indexes.filter((row) => row.is_valid !== false).map(indexOf),
    },
    foreignTypes,
    enumTypes,
    checks: ofKind("c").map((row) => row.name),
    invalidIndexes: indexes
      .filter((row) => row.is_valid === false)
      .map((row) => row.name),
  };
}

/**
 * Read every table of the current schema.
 *
 * @returns The tables, without the one migrations are recorded in.
 */
export function* readPostgresCatalog(): Steps<PostgresCatalog> {
  const tables = yield* query<{ name: string }>(
    `SELECT t.relname::text AS name FROM ${LIVE_TABLES} ORDER BY t.relname`,
  );
  const columns: ColumnRow[] = yield* query(COLUMNS_SQL);
  const constraints: ConstraintRow[] = yield* query(CONSTRAINTS_SQL);
  const indexes: IndexRow[] = yield* query(INDEXES_SQL);
  const catalog: Record<string, PostgresTable> = {};
  for (const { name } of tables) {
    const mine = <Row extends { readonly table_name: string }>(rows: Row[]): Row[] =>
      rows.filter((row) => row.table_name === name);
    catalog[name] = assemble(name, mine(columns), mine(constraints), mine(indexes));
  }
  return catalog;
}

/** The part of a catalog the IR describes. */
export function schemaOfCatalog(catalog: PostgresCatalog): SchemaIR {
  const tables: Record<string, TableIR> = {};
  for (const [name, { table }] of Object.entries(catalog)) tables[name] = table;
  return { tables };
}
