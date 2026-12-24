/**
 * tempest-db-js — the pieces every DDL statement is made of.
 *
 * Identifiers, literals, types, defaults, predicates, constraints and indexes, each
 * rendered for one dialect. The statements built out of them live in `ddl.ts`,
 * `ddl-postgres.ts` and `ddl-sqlite.ts`.
 */

import type { CondNode } from "../conditions.js";
import { LiteralParams, getDialect } from "../dialect.js";
import { type PortableToken, renderPortableToken } from "../expressions.js";
import type { ColumnType, DefaultValue, FkAction } from "../index.js";
import type { Dialect } from "../url.js";
import { isExpressionShape } from "./canonical.js";
import type {
  CheckIR,
  ColumnIR,
  ForeignKeyIR,
  IndexIR,
  NamedConstraint,
  TableIR,
  UniqueConstraintIR,
} from "./ir.js";

/** Quote an identifier for the dialect (backticks on MySQL, double-quotes else). */
export function quoteId(name: string, dialect: Dialect): string {
  return dialect === "mysql"
    ? `\`${name.replace(/`/g, "``")}\``
    : `"${name.replace(/"/g, '""')}"`;
}

/** Quote a string literal. */
export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Quote and join a list of identifiers. */
export function quoteList(names: readonly string[], dialect: Dialect): string {
  return names.map((name) => quoteId(name, dialect)).join(", ");
}

/** How many bytes of a name PostgreSQL keeps. */
const POSTGRES_NAME_BYTES = 63;

/**
 * The name PostgreSQL stores for an identifier.
 *
 * It cuts a longer one with a notice instead of an error, so a generated
 * `ix_<table>_<columns>` is not always the name the catalog answers with.
 *
 * @param name The name as written.
 * @param room Bytes to leave free for a suffix.
 * @returns The name, cut at a character boundary.
 */
export function postgresName(name: string, room = 0): string {
  const limit: number = POSTGRES_NAME_BYTES - room;
  if (Buffer.byteLength(name) <= limit) return name;
  let kept = "";
  let bytes = 0;
  for (const char of name) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    kept += char;
  }
  return kept;
}

/**
 * Map a column type to its SQL type string for the dialect.
 *
 * A PostgreSQL enum column has a named type of its own, which needs the table's
 * name; without it — an element of an array — the values are stored as `TEXT`.
 *
 * @param type The column type.
 * @param dialect The target dialect.
 * @returns The type as written in DDL.
 */
export function renderColumnType(type: ColumnType, dialect: Dialect): string {
  const { kind, meta } = type;
  if (dialect === "sqlite") {
    switch (kind) {
      case "smallint":
      case "integer":
      case "bigint":
      case "boolean":
        return "INTEGER";
      case "real":
      case "double":
        return "REAL";
      case "numeric":
        return "NUMERIC";
      case "blob":
        return "BLOB";
      case "array":
        throw new Error(unsupportedArray("sqlite"));
      default:
        return "TEXT";
    }
  }
  if (dialect === "mysql") {
    switch (kind) {
      case "smallint":
        return "SMALLINT";
      case "integer":
        return "INT";
      case "bigint":
        return "BIGINT";
      case "numeric":
        return meta.precision !== undefined
          ? `DECIMAL(${meta.precision}${meta.scale !== undefined ? `, ${meta.scale}` : ""})`
          : "DECIMAL";
      case "real":
        return "FLOAT";
      case "double":
        return "DOUBLE";
      case "varchar":
        return `VARCHAR(${meta.length ?? 255})`;
      case "char":
        return `CHAR(${meta.length ?? 255})`;
      case "text":
        return "TEXT";
      case "boolean":
        return "TINYINT(1)";
      case "date":
        return "DATE";
      case "time":
        return "TIME";
      case "datetime":
      case "timestamp":
        return "DATETIME";
      case "blob":
        return "BLOB";
      case "json":
        return "JSON";
      case "uuid":
        return "CHAR(36)";
      case "enum":
        return `ENUM(${(meta.values ?? []).map(quoteLiteral).join(", ")})`;
      case "array":
        throw new Error(unsupportedArray("mysql"));
    }
  }
  switch (kind) {
    case "smallint":
      return "SMALLINT";
    case "integer":
      return "INTEGER";
    case "bigint":
      return "BIGINT";
    case "numeric":
      return meta.precision !== undefined
        ? `NUMERIC(${meta.precision}${meta.scale !== undefined ? `, ${meta.scale}` : ""})`
        : "NUMERIC";
    case "real":
      return "REAL";
    case "double":
      return "DOUBLE PRECISION";
    case "varchar":
      return meta.length !== undefined ? `VARCHAR(${meta.length})` : "VARCHAR";
    case "char":
      return meta.length !== undefined ? `CHAR(${meta.length})` : "CHAR";
    case "text":
      return "TEXT";
    case "boolean":
      return "BOOLEAN";
    case "date":
      return "DATE";
    case "time":
      return meta.withTimezone ? "TIME WITH TIME ZONE" : "TIME";
    case "datetime":
    case "timestamp":
      return meta.withTimezone ? "TIMESTAMP WITH TIME ZONE" : "TIMESTAMP";
    case "blob":
      return "BYTEA";
    case "json":
      return meta.jsonb ? "JSONB" : "JSON";
    case "uuid":
      return "UUID";
    case "enum":
      return "TEXT";
    case "array":
      return `${renderColumnType(arrayElement(meta.element), dialect)}[]`;
  }
}

/** The message for an array column on a dialect without native arrays. */
function unsupportedArray(dialect: Dialect): string {
  return `column.array() is PostgreSQL-only — ${dialect} has no native array type. Model the column as JSON there, accepting that array operators will not work.`;
}

/** The element type of an array column, or a hard error when it is missing. */
function arrayElement(element: ColumnType | undefined): ColumnType {
  if (!element) {
    throw new Error(
      "An array column has no element type — build it with column.array().",
    );
  }
  return element;
}

/** The bytes of a `blob` default, whichever way it reached here. */
function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { type, data } = value as { type?: unknown; data?: unknown };
  const source: object = type === "Buffer" && Array.isArray(data) ? data : value;
  const entries: [string, unknown][] = Object.entries(source);
  return entries.every(
    ([key, item], at) => key === String(at) && typeof item === "number",
  )
    ? Uint8Array.from(entries.map(([, item]) => item as number))
    : null;
}

/** Render bytes as a literal of the dialect. */
function renderBytes(bytes: Uint8Array, dialect: Dialect): string {
  const hex: string = Buffer.from(bytes).toString("hex");
  return dialect === "postgresql" ? `'\\x${hex}'` : `X'${hex}'`;
}

/**
 * The day a default of a `date` column stands for.
 *
 * @param value A `Date`, or the text one became in a migration file.
 * @returns The day as `YYYY-MM-DD`, or `null` when the value is something else.
 */
export function dayOf(value: unknown): string | null {
  const text: unknown = value instanceof Date ? value.toISOString() : value;
  return typeof text === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(text)
    ? text.slice(0, 10)
    : null;
}

/** Text SQLite accepts after `DEFAULT` without parentheses. */
const BARE_DEFAULT = /^(?:[+-]?[\w.]+|'(?:[^']|'')*')$/;

/** Render a server-side default expression. */
function renderDefaultExpression(
  expression: Extract<DefaultValue, { kind: "expression" }>["expression"],
  dialect: Dialect,
  type: ColumnType | undefined,
): string {
  let rendered: string;
  if (typeof expression !== "object") {
    rendered = renderPortableToken(expression, dialect, type?.kind);
  } else if ("raw" in expression) {
    rendered = expression.raw;
  } else {
    throw new Error(
      "sql.expr`...` binds parameters and cannot be rendered as a DEFAULT — use sql.raw().",
    );
  }
  return dialect === "sqlite" && !BARE_DEFAULT.test(rendered) && !isWrapped(rendered)
    ? `(${rendered})`
    : rendered;
}

/** Whether one pair of parentheses already encloses the whole text. */
function isWrapped(text: string): boolean {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    if (text[at] === ")") depth -= 1;
    if (depth === 0) return at === text.length - 1;
  }
  return false;
}

/**
 * Render a default value into a SQL `DEFAULT` expression for the dialect.
 *
 * The column type decides how a literal is written: `true` is a boolean on a
 * boolean column and the JSON document `true` on a JSON one, and SQLite keeps a day as
 * midnight UTC, the way the query builder stores it.
 *
 * @param def The default.
 * @param dialect The target dialect.
 * @param type The column type, when it is known.
 * @returns The expression.
 */
export function renderDefault(
  def: DefaultValue,
  dialect: Dialect,
  type?: ColumnType,
): string {
  if (def.kind === "expression") {
    return renderDefaultExpression(def.expression, dialect, type);
  }
  const value: unknown = def.value;
  if (value === null || value === undefined) return "NULL";
  if (type?.kind === "date") {
    const day: string | null = dayOf(value);
    if (day)
      return quoteLiteral(dialect === "sqlite" ? new Date(day).toISOString() : day);
  }
  if (type?.kind === "json") return quoteLiteral(JSON.stringify(value));
  if (type?.kind === "blob") {
    const bytes: Uint8Array | null = asBytes(value);
    if (bytes) return renderBytes(bytes, dialect);
  }
  if (Array.isArray(value) && type?.kind === "array") {
    const element: ColumnType = arrayElement(type.meta.element);
    const items: string[] = value.map((item) =>
      renderDefault({ kind: "literal", value: item }, dialect, element),
    );
    return `ARRAY[${items.join(", ")}]::${renderColumnType(type, dialect)}`;
  }
  if (typeof value === "boolean") {
    return dialect === "postgresql" ? (value ? "TRUE" : "FALSE") : value ? "1" : "0";
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return quoteLiteral(String(value));
  }
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return quoteLiteral(value.toISOString());
  if (typeof value === "object") return quoteLiteral(JSON.stringify(value));
  return quoteLiteral(String(value));
}

/** Render the `[ON DELETE ..] [ON UPDATE ..]` tail shared by inline + table FKs. */
export function renderFkActions(fk: {
  readonly onDelete?: FkAction | undefined;
  readonly onUpdate?: FkAction | undefined;
}): string {
  let sql = "";
  if (fk.onDelete) sql += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
  if (fk.onUpdate) sql += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
  return sql;
}

/** One element of a PostgreSQL array literal. */
function arrayLiteralItem(item: unknown): string {
  if (item === null || item === undefined) return "NULL";
  if (Array.isArray(item)) return `{${item.map(arrayLiteralItem).join(",")}}`;
  const text: string = item instanceof Date ? item.toISOString() : String(item);
  return `"${text.replace(/[\\"]/g, "\\$&")}"`;
}

/** Write one value only a schema carries: bytes, an array, or a `sql.*` fragment. */
function renderSchemaValue(value: object, dialect: Dialect): string {
  if (value instanceof Uint8Array) return renderBytes(value, dialect);
  if (Array.isArray(value)) return quoteLiteral(arrayLiteralItem(value));
  if (isExpressionShape(value)) {
    const { expression } = value;
    if (typeof expression === "string") {
      return renderPortableToken(expression as PortableToken, dialect);
    }
    const raw: unknown = (expression as { raw?: unknown } | null)?.raw;
    if (typeof raw === "string") return `(${raw})`;
  }
  throw new Error(
    `A CHECK or a partial index cannot hold ${JSON.stringify(value)}: write a value, a column, or sql.raw().`,
  );
}

/**
 * Collects the values of a schema predicate by writing them into its text.
 *
 * On top of what {@link LiteralParams} knows, it renders the values only a schema
 * carries: a `sql.raw()` fragment, which a migration file keeps as plain data with
 * no brand, and an array operand. Anything it cannot write is an error, because the
 * text would otherwise reach the database as `'[object Object]'` and the rule would
 * never hold.
 *
 * It wraps an instance instead of extending the class because this module and the
 * dialects import each other through the package root, and a base class is read
 * while that import is still under way.
 */
function schemaLiterals(dialect: Dialect): LiteralParams {
  const literals = new LiteralParams();
  const plain = (value: unknown): string => LiteralParams.prototype.bind(value);
  return Object.assign(literals, {
    bind: (value: unknown): string =>
      typeof value !== "object" || value === null || value instanceof Date
        ? plain(value)
        : renderSchemaValue(value, dialect),
  });
}

/**
 * Render a condition as **literal** SQL, with no placeholders.
 *
 * A `CHECK` clause and a partial index's predicate live in the schema, where
 * there is nothing to bind a parameter to — so the values are inlined, quoted by
 * the same rules a default literal uses.
 *
 * @param node The condition.
 * @param dialect The target dialect.
 * @returns The rendered predicate.
 */
export function renderPredicate(node: CondNode, dialect: Dialect): string {
  return getDialect(dialect).renderConditionLiteral(node, schemaLiterals(dialect));
}

/** Render a foreign key without its name. */
export function renderForeignKey(fk: ForeignKeyIR, dialect: Dialect): string {
  return `FOREIGN KEY (${quoteList(fk.columns, dialect)}) REFERENCES ${quoteId(fk.refTable, dialect)} (${quoteList(fk.refColumns, dialect)})${renderFkActions(fk)}`;
}

/** Render a named table-level constraint clause. */
export function renderConstraint(named: NamedConstraint, dialect: Dialect): string {
  const prefix = `CONSTRAINT ${quoteId(named.constraint.name, dialect)}`;
  switch (named.type) {
    case "unique":
      return `${prefix} UNIQUE (${quoteList(named.constraint.columns, dialect)})`;
    case "check":
      return `${prefix} CHECK (${renderPredicate(named.constraint.expression, dialect)})`;
    case "foreignKey":
      return `${prefix} ${renderForeignKey(named.constraint, dialect)}`;
  }
}

/** The table-level constraint clauses (unique + foreign key + check) of a table. */
export function tableConstraintClauses(table: TableIR, dialect: Dialect): string[] {
  const named: NamedConstraint[] = [
    ...table.uniqueConstraints.map(
      (constraint: UniqueConstraintIR): NamedConstraint => ({
        type: "unique",
        constraint,
      }),
    ),
    ...table.foreignKeys.map(
      (constraint: ForeignKeyIR): NamedConstraint => ({ type: "foreignKey", constraint }),
    ),
    ...table.checks.map(
      (constraint: CheckIR): NamedConstraint => ({ type: "check", constraint }),
    ),
  ];
  return named.map((constraint) => renderConstraint(constraint, dialect));
}

/**
 * The column-level constraint suffix: ` UNIQUE` and/or an inline
 * ` REFERENCES "table" ("column") [ON DELETE ..] [ON UPDATE ..]`.
 */
export function columnConstraintSuffix(col: ColumnIR, dialect: Dialect): string {
  let sql = "";
  if (col.unique) sql += " UNIQUE";
  if (col.references) {
    const ref = col.references;
    sql += ` REFERENCES ${quoteId(ref.table, dialect)} (${quoteId(ref.column, dialect)})`;
    sql += renderFkActions(ref);
  }
  return sql;
}

/**
 * Render `CREATE [UNIQUE] INDEX ... [WHERE ...]`.
 *
 * @param table The table the index is on.
 * @param ix The index.
 * @param dialect The target dialect.
 * @returns The statement.
 * @throws Error For a partial index on MySQL, which has no such thing.
 */
export function renderCreateIndex(table: string, ix: IndexIR, dialect: Dialect): string {
  if (ix.where && dialect === "mysql") {
    throw new Error(
      `MySQL has no partial index; ${ix.name} on ${table} declares a WHERE predicate.`,
    );
  }
  const unique = ix.unique ? "UNIQUE " : "";
  const where = ix.where ? ` WHERE ${renderPredicate(ix.where, dialect)}` : "";
  return `CREATE ${unique}INDEX ${quoteId(ix.name, dialect)} ON ${quoteId(table, dialect)} (${quoteList(ix.columns, dialect)})${where}`;
}

/**
 * Render `DROP INDEX`.
 *
 * MySQL needs the table (`DROP INDEX x ON t`); PostgreSQL and SQLite do not.
 *
 * @param table The table the index is on.
 * @param ix The index.
 * @param dialect The target dialect.
 * @returns The statement.
 */
export function renderDropIndex(table: string, ix: IndexIR, dialect: Dialect): string {
  return dialect === "mysql"
    ? `DROP INDEX ${quoteId(ix.name, dialect)} ON ${quoteId(table, dialect)}`
    : `DROP INDEX ${quoteId(ix.name, dialect)}`;
}

/**
 * Render the `GENERATED ... AS IDENTITY` clause.
 *
 * @param col The column, whose `identity` is set.
 * @param dialect The target dialect.
 * @returns The clause.
 * @throws Error On a dialect that cannot number a column that is not its key.
 *   Creating the column without the numbering would only fail later, on the first
 *   insert.
 */
export function renderIdentity(col: ColumnIR, dialect: Dialect): string {
  if (dialect !== "postgresql") {
    throw new Error(
      `${dialect === "sqlite" ? "SQLite" : "MySQL"} only numbers a lone integer primary key; column ${col.name} declares identity().`,
    );
  }
  return `GENERATED ${col.identity === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
}

/** Whether a type is one of the integers a database can number. */
export function isInteger(type: ColumnType): boolean {
  return type.kind === "smallint" || type.kind === "integer" || type.kind === "bigint";
}

/**
 * Whether the database numbers a column because it is the table's lone integer key.
 *
 * It depends on the whole table, not on the column: the same column stops being
 * numbered when a second one joins the key.
 *
 * @param table The table, when it is known.
 * @param col The column.
 * @returns True when a row can leave the column out.
 */
export function isNumberedKey(table: TableIR | undefined, col: ColumnIR): boolean {
  return (
    table?.primaryKey.length === 1 &&
    table.primaryKey[0] === col.name &&
    col.default === null &&
    isInteger(col.type)
  );
}
