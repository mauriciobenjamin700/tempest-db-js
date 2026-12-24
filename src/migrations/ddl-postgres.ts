/**
 * tempest-db-js — PostgreSQL DDL for what a single clause cannot say.
 *
 * Three things live in the catalog under names the models never wrote: the type of
 * an enum column, the sequence of a numbered key, and the constraint behind a
 * column-level `UNIQUE`, `REFERENCES` or `PRIMARY KEY`. A rename leaves those names
 * behind, and PostgreSQL shortens and numbers them by its own rules, so statements
 * that touch one look it up by what it covers instead of guessing its name.
 */

import type { ColumnType, FkAction } from "../index.js";
import { canonical } from "./canonical.js";
import {
  columnConstraintSuffix,
  isInteger,
  isNumberedKey,
  postgresName,
  quoteId,
  quoteList,
  quoteLiteral,
  renderColumnType,
  renderDefault,
  renderForeignKey,
  renderIdentity,
} from "./ddl-common.js";
import { columnForeignKey } from "./foreign-keys.js";
import type { ColumnIR, ForeignKeyIR, TableIR } from "./ir.js";
import type { Operation, RepairFix } from "./operations.js";

const DIALECT = "postgresql" as const;

/** One table before and after an operation, when the history knows it. */
export interface TableScope {
  readonly before?: TableIR | undefined;
  readonly after?: TableIR | undefined;
  /** What the same transaction runs after it. */
  readonly later?: readonly Operation[] | undefined;
}

const id = (name: string): string => quoteId(name, DIALECT);

/** A `regclass` expression for a table, whatever its name needs quoted. */
const regclass = (table: string): string => `${quoteLiteral(id(table))}::regclass`;

/** Wrap procedural statements that have to look at the catalog first. */
function block(declare: string, body: string): string {
  const variables: string = declare.length > 0 ? `DECLARE ${declare} ` : "";
  return `DO $tempest$ ${variables}BEGIN ${body} END $tempest$`;
}

/** The named type behind an enum column (`<table>_<column>`). */
export function enumTypeName(table: string, column: string): string {
  return postgresName(`${table}_${column}`);
}

/** The values of an enum column. */
const enumValues = (type: ColumnType): readonly string[] => type.meta.values ?? [];

/** The type of a column as written in DDL, its enum type included. */
function columnType(table: string, col: ColumnIR): string {
  return col.type.kind === "enum"
    ? id(enumTypeName(table, col.name))
    : renderColumnType(col.type, DIALECT);
}

/**
 * Create the type of an enum column.
 *
 * A type left behind by an earlier version, which did not drop it with its table,
 * is replaced. Without `CASCADE` that only succeeds when nothing uses it.
 */
function createEnumType(name: string, values: readonly string[]): string[] {
  return [
    `DROP TYPE IF EXISTS ${id(name)}`,
    `CREATE TYPE ${id(name)} AS ENUM (${values.map(quoteLiteral).join(", ")})`,
  ];
}

/** Drop the types of a table's enum columns, or of the ones given. */
export function dropEnumTypes(table: string, columns: readonly ColumnIR[]): string[] {
  return columns
    .filter((col) => col.type.kind === "enum")
    .map((col) => `DROP TYPE IF EXISTS ${id(enumTypeName(table, col.name))}`);
}

/** Rename an enum type, which PostgreSQL leaves alone when its column is renamed. */
function renameEnumType(from: string, to: string): string {
  return block(
    "",
    `IF to_regtype(${quoteLiteral(id(from))}) IS NOT NULL THEN ALTER TYPE ${id(from)} RENAME TO ${id(to)}; END IF;`,
  );
}

/** The auto-incrementing serial type for an integer-family column. */
function serialType(type: ColumnType): string {
  if (type.kind === "bigint") return "BIGSERIAL";
  return type.kind === "smallint" ? "SMALLSERIAL" : "SERIAL";
}

/**
 * Render a column definition, with the statements its type needs first.
 *
 * @param table The table's name.
 * @param col The column.
 * @param numbered Whether the database numbers it as the table's key.
 * @returns The statements to run before, and the definition.
 */
export function postgresColumn(
  table: string,
  col: ColumnIR,
  numbered: boolean,
): { readonly before: string[]; readonly definition: string } {
  const before: string[] =
    col.type.kind === "enum"
      ? createEnumType(enumTypeName(table, col.name), enumValues(col.type))
      : [];
  if (numbered && !col.identity) {
    return {
      before,
      definition: `${id(col.name)} ${serialType(col.type)}${columnConstraintSuffix(col, DIALECT)}`,
    };
  }
  let definition = `${id(col.name)} ${columnType(table, col)}`;
  if (col.notNull) definition += " NOT NULL";
  if (col.identity) definition += ` ${renderIdentity(col, DIALECT)}`;
  if (col.default !== null) {
    definition += ` DEFAULT ${renderDefault(col.default, DIALECT, col.type)}`;
  }
  return { before, definition: definition + columnConstraintSuffix(col, DIALECT) };
}

/** A SQL array of the names, sorted the way {@link constrainedColumns} sorts them. */
function sortedNames(columns: readonly string[]): string {
  const names: string[] = columns.map((name) => `(${quoteLiteral(name)}::text)`);
  return `(SELECT array_agg(v ORDER BY v) FROM (VALUES ${names.join(", ")}) AS w(v))`;
}

/** The sorted columns a `pg_constraint` row covers. */
const constrainedColumns =
  "(SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))";

/**
 * Drop the column-level constraint of a kind over exactly these columns.
 *
 * @param table The table.
 * @param contype `u`, `f` or `p`, as `pg_constraint` spells them.
 * @param columns The columns, or `null` for a primary key, of which there is one.
 * @param keep Table-level constraints over the same columns, to leave alone.
 */
function dropUnnamedConstraint(
  table: string,
  contype: "u" | "f" | "p",
  columns: readonly string[] | null,
  keep: readonly string[],
): string {
  const covers: string = columns
    ? ` AND ${constrainedColumns} = ${sortedNames(columns)}`
    : "";
  const others: string =
    keep.length > 0
      ? ` AND c.conname::text NOT IN (${keep.map((name) => quoteLiteral(postgresName(name))).join(", ")})`
      : "";
  return block(
    "found record;",
    `FOR found IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = '${contype}'${covers}${others} LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP;`,
  );
}

/** Set the owned sequence past the highest value stored, never backwards. */
function catchUpSequence(table: string, column: string, sequence: string): string {
  return `EXECUTE format('SELECT setval(%L::regclass, GREATEST((SELECT COALESCE(max(%I), 0) FROM %s) + 1, (SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM %s), 1), false)', ${sequence}, ${quoteLiteral(column)}, ${regclass(table)}, ${sequence});`;
}

/** The `pg_get_serial_sequence` call for a column. */
const ownedSequence = (table: string, column: string): string =>
  `pg_get_serial_sequence(${quoteLiteral(id(table))}, ${quoteLiteral(column)})`;

/** Whether the database already numbers a column, as a plpgsql condition. */
function isNumbered(table: string, column: string): string {
  return `EXISTS (SELECT 1 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = ${regclass(table)} AND a.attname = ${quoteLiteral(column)} AND (a.attidentity <> '' OR pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%'))`;
}

/**
 * Number a column the way `SERIAL` does, continuing after the rows it has.
 *
 * The sequence an earlier version stopped using still belongs to the column, so it
 * is taken back instead of creating a second one. The usual name may belong to the
 * sequence of a table that was renamed, and then the next free one is taken.
 */
function addNumbering(table: string, col: ColumnIR): string {
  const base: string = quoteLiteral(`${postgresName(`${table}_${col.name}`, 8)}_seq`);
  const type: string = renderColumnType(col.type, DIALECT).toLowerCase();
  const create = `WHILE to_regclass(quote_ident(free)) IS NOT NULL LOOP tries := tries + 1; free := ${base} || tries; END LOOP; EXECUTE format('CREATE SEQUENCE %I OWNED BY %s.%I', free, ${regclass(table)}, ${quoteLiteral(col.name)}); seq := ${ownedSequence(table, col.name)};`;
  return block(
    `seq text; free text := ${base}; tries integer := 0;`,
    `IF NOT ${isNumbered(table, col.name)} THEN seq := ${ownedSequence(table, col.name)}; IF seq IS NULL THEN ${create} END IF; EXECUTE format('ALTER SEQUENCE %s AS ${type}', seq); ${catchUpSequence(table, col.name, "seq")} EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET DEFAULT nextval(%L::regclass)', ${regclass(table)}, ${quoteLiteral(col.name)}, seq); END IF;`,
  );
}

/** Stop numbering a key: the default and the sequence that fed it. */
function removeNumbering(table: string, column: string): string {
  return block(
    "seq text;",
    `seq := ${ownedSequence(table, column)}; ALTER TABLE ${id(table)} ALTER COLUMN ${id(column)} DROP DEFAULT; IF seq IS NOT NULL THEN EXECUTE format('DROP SEQUENCE %s', seq); END IF;`,
  );
}

/** Give the sequence of a numbered key the range of the column's new type. */
function retypeSequence(table: string, col: ColumnIR): string {
  const type: string = renderColumnType(col.type, DIALECT).toLowerCase();
  return block(
    `seq text := ${ownedSequence(table, col.name)};`,
    `IF seq IS NOT NULL THEN EXECUTE format('ALTER SEQUENCE %s AS ${type}', seq); END IF;`,
  );
}

/** The types PostgreSQL converts to without being told how. */
const STRING_KINDS: ReadonlySet<string> = new Set(["varchar", "char", "text"]);

const NUMBER_KINDS: ReadonlySet<string> = new Set([
  "smallint",
  "integer",
  "bigint",
  "real",
  "double",
  "numeric",
]);

/**
 * The `USING` clause of a type change.
 *
 * Only an assignment conversion happens without one, and PostgreSQL has none from
 * text to a number, for instance. A conversion **to** a string type is left without
 * it: there the explicit cast cuts a value that does not fit, while the implicit one
 * refuses it.
 *
 * Two families have no direct cast to go through. An enum's value is its text, and
 * `boolean` only converts to and from `integer`.
 */
function using(from: ColumnType, to: ColumnIR, type: string): string {
  if (STRING_KINDS.has(to.type.kind)) return "";
  const name: string = id(to.name);
  if (from.kind === "enum") return ` USING ${name}::text::${type}`;
  if (from.kind === "boolean" && NUMBER_KINDS.has(to.type.kind)) {
    return ` USING ${name}::integer::${type}`;
  }
  if (NUMBER_KINDS.has(from.kind) && to.type.kind === "boolean") {
    return ` USING ${name} <> 0`;
  }
  return ` USING ${name}::${type}`;
}

/** One value an enum gains, and where it goes. */
interface AddedValue {
  readonly value: string;
  readonly place: string;
}

/**
 * The values that turn one enum into another, when adding is enough.
 *
 * @param from The values it has.
 * @param to The values it should have.
 * @returns The new values, or `null` when one was removed or moved, which PostgreSQL
 *   has no statement for.
 */
function addedEnumValues(
  from: readonly string[],
  to: readonly string[],
): AddedValue[] | null {
  const kept: string[] = to.filter((value) => from.includes(value));
  if (from.length === 0 || canonical(kept) !== canonical(from)) return null;
  return to.flatMap((value, at) => {
    if (from.includes(value)) return [];
    const place: string =
      at === 0
        ? `BEFORE ${quoteLiteral(from[0] as string)}`
        : `AFTER ${quoteLiteral(to[at - 1] as string)}`;
    return [{ value, place }];
  });
}

/**
 * Whether the transaction goes on to use a value it is adding.
 *
 * PostgreSQL refuses a value added by `ALTER TYPE ... ADD VALUE` until the
 * transaction commits, and a migration that adds a status usually writes it too: as
 * the new default, in a `CHECK`, in a data migration.
 */
function usesAdded(
  col: ColumnIR,
  added: readonly AddedValue[],
  later: readonly Operation[],
): boolean {
  const sql: string = later.map((op) => (op.kind === "execute" ? op.up : "")).join("\n");
  const rest: string = canonical([col.default, later]);
  return added.some(
    ({ value }) => rest.includes(canonical(value)) || sql.includes(quoteLiteral(value)),
  );
}

/**
 * Move a column to a new version of its enum type.
 *
 * The values pass through text, so it works from the old version, from another type
 * and from the `TEXT` an earlier version turned the column into. A row holding a
 * value the enum no longer has stops the migration.
 */
function swapEnumType(table: string, col: ColumnIR): string[] {
  const name: string = enumTypeName(table, col.name);
  const next: string = `${postgresName(name, 5)}__new`;
  return [
    ...createEnumType(next, enumValues(col.type)),
    `ALTER TABLE ${id(table)} ALTER COLUMN ${id(col.name)} TYPE ${id(next)} USING ${id(col.name)}::text::${id(next)}`,
    `DROP TYPE IF EXISTS ${id(name)}`,
    `ALTER TYPE ${id(next)} RENAME TO ${id(name)}`,
  ];
}

/** The type part of an ALTER COLUMN, and whether the default has to be off for it. */
function changeType(
  table: string,
  from: ColumnIR,
  to: ColumnIR,
  later: readonly Operation[],
): { readonly statements: string[]; readonly needsNoDefault: boolean } {
  const wasEnum: boolean = from.type.kind === "enum";
  const isEnum: boolean = to.type.kind === "enum";
  const same: boolean =
    wasEnum || isEnum
      ? wasEnum &&
        isEnum &&
        canonical(enumValues(from.type)) === canonical(enumValues(to.type))
      : columnType(table, from) === columnType(table, to);
  if (same) return { statements: [], needsNoDefault: false };
  if (isEnum) {
    const added: AddedValue[] | null = wasEnum
      ? addedEnumValues(enumValues(from.type), enumValues(to.type))
      : null;
    if (added && !usesAdded(to, added, later)) {
      const name: string = id(enumTypeName(table, to.name));
      return {
        statements: added.map(
          ({ value, place }) =>
            `ALTER TYPE ${name} ADD VALUE ${quoteLiteral(value)} ${place}`,
        ),
        needsNoDefault: false,
      };
    }
    return { statements: swapEnumType(table, to), needsNoDefault: true };
  }
  const type: string = columnType(table, to);
  return {
    statements: [
      `ALTER TABLE ${id(table)} ALTER COLUMN ${id(to.name)} TYPE ${type}${using(from.type, to, type)}`,
      ...dropEnumTypes(table, [from]),
    ],
    needsNoDefault: true,
  };
}

/** The table-level constraints over exactly one column, by name. */
function namedOver(
  scope: TableScope,
  list: "uniqueConstraints" | "foreignKeys",
  column: string,
): string[] {
  return [scope.before, scope.after].flatMap((table) =>
    (table?.[list] ?? [])
      .filter((item) => item.columns.length === 1 && item.columns[0] === column)
      .map((item) => item.name),
  );
}

/** Drop the column-level constraints an ALTER COLUMN no longer declares. */
function dropColumnConstraints(
  table: string,
  from: ColumnIR,
  to: ColumnIR,
  scope: TableScope,
): string[] {
  const statements: string[] = [];
  if (from.references && canonical(from.references) !== canonical(to.references)) {
    const keep: string[] = namedOver(scope, "foreignKeys", from.name);
    statements.push(dropUnnamedConstraint(table, "f", [from.name], keep));
  }
  if (from.unique && !to.unique) {
    const keep: string[] = namedOver(scope, "uniqueConstraints", from.name);
    statements.push(dropUnnamedConstraint(table, "u", [from.name], keep));
  }
  return statements;
}

/** Add the column-level constraints an ALTER COLUMN newly declares. */
function addColumnConstraints(table: string, from: ColumnIR, to: ColumnIR): string[] {
  const statements: string[] = [];
  if (to.unique && !from.unique) {
    statements.push(`ALTER TABLE ${id(table)} ADD UNIQUE (${id(to.name)})`);
  }
  const key: ForeignKeyIR | null = columnForeignKey(to);
  if (key && canonical(from.references) !== canonical(to.references)) {
    statements.push(`ALTER TABLE ${id(table)} ADD ${renderForeignKey(key, DIALECT)}`);
  }
  return statements;
}

/**
 * Render an ALTER COLUMN, touching only what differs between the two sides.
 *
 * What is equal is left out on purpose. Setting it again looks harmless and is not:
 * the default of a numbered key is a `nextval` the model never wrote, so "no default"
 * on both sides does not mean there is none to lose.
 *
 * @param table The table.
 * @param from The column as it is.
 * @param to The column as it should be.
 * @param scope The table around it, when the history knows it.
 * @returns The statements.
 */
export function alterPostgresColumn(
  table: string,
  from: ColumnIR,
  to: ColumnIR,
  scope: TableScope,
): string[] {
  const column = `ALTER TABLE ${id(table)} ALTER COLUMN ${id(to.name)}`;
  const wasNumbered: boolean = isNumberedKey(scope.before, from) && !from.identity;
  const numbered: boolean = isNumberedKey(scope.after, to) && !to.identity;
  const type = changeType(table, from, to, scope.later ?? []);
  const defaultChanged: boolean = canonical(from.default) !== canonical(to.default);
  const defaultOff: boolean =
    from.default !== null && (type.needsNoDefault || defaultChanged);

  const statements: string[] = dropColumnConstraints(table, from, to, scope);
  if (from.identity && !to.identity) statements.push(`${column} DROP IDENTITY`);
  if (wasNumbered && !numbered) statements.push(removeNumbering(table, to.name));
  if (defaultOff) statements.push(`${column} DROP DEFAULT`);
  statements.push(...type.statements);
  const mayBeNumbered: boolean = scope.before
    ? wasNumbered && numbered
    : from.default === null && to.default === null && to.primaryKey;
  if (type.statements.length > 0 && mayBeNumbered && isInteger(to.type)) {
    statements.push(retypeSequence(table, to));
  }
  if (from.notNull !== to.notNull) {
    statements.push(`${column} ${to.notNull ? "SET" : "DROP"} NOT NULL`);
  }
  if (to.identity && !from.identity) {
    statements.push(
      `${column} ADD ${renderIdentity(to, DIALECT)}`,
      block(
        `seq text := ${ownedSequence(table, to.name)};`,
        catchUpSequence(table, to.name, "seq"),
      ),
    );
  } else if (to.identity && from.identity !== to.identity) {
    statements.push(
      `${column} SET GENERATED ${to.identity === "always" ? "ALWAYS" : "BY DEFAULT"}`,
    );
  }
  if (numbered && !wasNumbered) statements.push(addNumbering(table, to));
  if (to.default !== null && (defaultChanged || defaultOff)) {
    statements.push(
      `${column} SET DEFAULT ${renderDefault(to.default, DIALECT, to.type)}`,
    );
  }
  statements.push(...addColumnConstraints(table, from, to));
  return statements;
}

/**
 * Replace a primary key, and the numbering that came with it.
 *
 * @param op The operation.
 * @param scope The table around it, when the history knows it.
 * @returns The statements.
 */
export function alterPostgresPrimaryKey(
  op: Extract<Operation, { kind: "alter_primary_key" }>,
  scope: TableScope,
): string[] {
  const numberedIn = (table: TableIR | undefined): ColumnIR[] =>
    Object.values(table?.columns ?? {}).filter(
      (col) => isNumberedKey(table, col) && !col.identity,
    );
  const before: ColumnIR[] = numberedIn(scope.before);
  const after: ColumnIR[] = numberedIn(scope.after);
  const missingFrom = (list: readonly ColumnIR[]) => (col: ColumnIR) =>
    !list.some((other) => other.name === col.name);
  return [
    dropUnnamedConstraint(op.table, "p", null, []),
    ...before
      .filter(missingFrom(after))
      .map((col) => removeNumbering(op.table, col.name)),
    ...(op.to.length > 0
      ? [`ALTER TABLE ${id(op.table)} ADD PRIMARY KEY (${quoteList(op.to, DIALECT)})`]
      : []),
    ...after.filter(missingFrom(before)).map((col) => addNumbering(op.table, col)),
  ];
}

/**
 * Rename a table or a column, and the enum types named after it.
 *
 * @param op The operation.
 * @param table The table before the rename, when the history knows it.
 * @returns The statements.
 */
export function renamePostgres(
  op: Extract<Operation, { kind: "rename_table" | "rename_column" }>,
  table: TableIR | undefined,
): string[] {
  if (op.kind === "rename_table") {
    return [
      `ALTER TABLE ${id(op.from)} RENAME TO ${id(op.to)}`,
      ...Object.values(table?.columns ?? {})
        .filter((col) => col.type.kind === "enum")
        .map((col) =>
          renameEnumType(enumTypeName(op.from, col.name), enumTypeName(op.to, col.name)),
        ),
    ];
  }
  return [
    `ALTER TABLE ${id(op.table)} RENAME COLUMN ${id(op.from)} TO ${id(op.to)}`,
    ...(table?.columns[op.from]?.type.kind === "enum"
      ? [renameEnumType(enumTypeName(op.table, op.from), enumTypeName(op.table, op.to))]
      : []),
  ];
}

/** How `pg_constraint` spells a referential action. */
const ACTION_CODES: Readonly<Record<FkAction, string>> = {
  "no action": "a",
  restrict: "r",
  cascade: "c",
  "set null": "n",
  "set default": "d",
};

/** Whether an enum column has the type and the values it should, as a condition. */
function hasEnumType(table: string, col: ColumnIR): string {
  const values: string = enumValues(col.type)
    .map((value) => `${quoteLiteral(value)}::text`)
    .join(", ");
  return `EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = ${regclass(table)} AND a.attname = ${quoteLiteral(col.name)} AND t.typname = ${quoteLiteral(enumTypeName(table, col.name))} AND (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) = ARRAY[${values}])`;
}

/** Give an enum column the type it lost, unless it has it. */
function repairEnum(table: string, col: ColumnIR): string {
  const column = `ALTER TABLE ${id(table)} ALTER COLUMN ${id(col.name)}`;
  const statements: string[] = [
    `${column} DROP DEFAULT`,
    ...swapEnumType(table, col),
    ...(col.default !== null
      ? [`${column} SET DEFAULT ${renderDefault(col.default, DIALECT, col.type)}`]
      : []),
  ];
  return block(
    "",
    `IF NOT ${hasEnumType(table, col)} THEN ${statements.join("; ")}; END IF;`,
  );
}

/**
 * Give a column the identity it should have, or take away the one it should not.
 *
 * A default that numbers it already goes first: PostgreSQL takes one or the other.
 */
function repairIdentity(table: string, col: ColumnIR): string[] {
  const column = `ALTER TABLE ${id(table)} ALTER COLUMN ${id(col.name)}`;
  if (!col.identity) return [`${column} DROP IDENTITY IF EXISTS`];
  const always: boolean = col.identity === "always";
  return [
    block(
      `found "char" := (SELECT a.attidentity FROM pg_attribute a WHERE a.attrelid = ${regclass(table)} AND a.attname = ${quoteLiteral(col.name)}); seq text;`,
      `IF found = '' THEN ${column} DROP DEFAULT; ${column} ADD ${renderIdentity(col, DIALECT)}; seq := ${ownedSequence(table, col.name)}; ${catchUpSequence(table, col.name, "seq")} ELSIF found <> '${always ? "a" : "d"}' THEN ${column} SET GENERATED ${always ? "ALWAYS" : "BY DEFAULT"}; END IF;`,
    ),
  ];
}

/** Which constraints of a kind cover these columns, as a query. */
function constraintsOver(
  table: string,
  contype: "u" | "f" | "p",
  columns: readonly string[],
  extra = "",
): string {
  return `SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = '${contype}' AND ${constrainedColumns} = ${sortedNames(columns)}${extra}`;
}

/** What makes two foreign keys over the same columns the same, as conditions. */
function sameReference(fk: ForeignKeyIR): string {
  const [onDelete, onUpdate] = [fk.onDelete, fk.onUpdate].map(
    (action) => ACTION_CODES[action ?? "no action"],
  );
  return ` AND c.confrelid = ${regclass(fk.refTable)} AND c.confdeltype = '${onDelete}' AND c.confupdtype = '${onUpdate}'`;
}

/** Drop every constraint a query finds. */
function dropFound(table: string, query: string): string {
  return block(
    "found record;",
    `FOR found IN ${query} LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP;`,
  );
}

/**
 * Bring one thing to what the history already says, or do nothing.
 *
 * @param table The table.
 * @param fix What should be there.
 * @returns The statements, each safe to run where nothing is wrong.
 */
export function renderRepair(table: string, fix: RepairFix): string[] {
  const alter = `ALTER TABLE ${id(table)}`;
  switch (fix.type) {
    case "column":
      return [
        ...(fix.column.type.kind === "enum" ? [repairEnum(table, fix.column)] : []),
        ...(fix.numbered
          ? [retypeSequence(table, fix.column), addNumbering(table, fix.column)]
          : repairIdentity(table, fix.column)),
      ];
    case "primary_key":
      return [
        block(
          "found record;",
          `IF NOT EXISTS (${constraintsOver(table, "p", fix.columns)}) THEN FOR found IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = 'p' LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP; ${alter} ADD PRIMARY KEY (${quoteList(fix.columns, DIALECT)}); END IF;`,
        ),
      ];
    case "add_unique": {
      const { name, columns } = fix.constraint;
      const named: string = name === "" ? "" : `CONSTRAINT ${id(name)} `;
      return [
        block(
          "",
          `IF NOT EXISTS (${constraintsOver(table, "u", columns)}) THEN ${alter} ADD ${named}UNIQUE (${quoteList(columns, DIALECT)}); END IF;`,
        ),
      ];
    }
    case "add_foreign_key": {
      const fk: ForeignKeyIR = fix.constraint;
      const named: string = fk.name === "" ? "" : `CONSTRAINT ${id(fk.name)} `;
      return [
        block(
          "",
          `IF NOT EXISTS (${constraintsOver(table, "f", fk.columns, sameReference(fk))}) THEN ${alter} ADD ${named}${renderForeignKey(fk, DIALECT)}; END IF;`,
        ),
      ];
    }
    case "drop_unique":
      return [dropFound(table, constraintsOver(table, "u", fix.constraint.columns))];
    case "drop_foreign_key": {
      const fk: ForeignKeyIR = fix.constraint;
      return [
        dropFound(table, constraintsOver(table, "f", fk.columns, sameReference(fk))),
      ];
    }
  }
}
