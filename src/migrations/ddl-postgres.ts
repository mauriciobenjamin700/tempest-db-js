/**
 * tempest-db-js — PostgreSQL DDL for what a single clause cannot say.
 *
 * Three things live in the catalog under names the models never wrote: the type of
 * an enum column, the sequence of a numbered key, and the constraint behind a
 * column-level `UNIQUE`, `REFERENCES` or `PRIMARY KEY`. A rename leaves those names
 * behind, and PostgreSQL shortens and numbers them by its own rules, so statements
 * that touch one look it up by what it covers instead of guessing its name.
 */

import type { ColumnType } from "../index.js";
import { canonical } from "./canonical.js";
import {
  columnConstraintSuffix,
  isInteger,
  isNumberedKey,
  quoteList,
  quoteLiteral,
  renderColumnType,
  renderConstraint,
  renderCreateIndex,
  renderDefault,
  renderForeignKey,
  renderIdentity,
} from "./ddl-common.js";
import {
  type AddedValue,
  addEnumValues,
  addedEnumValues,
  createEnumType,
  enumTypeName,
  enumValues,
  followRename,
  swapEnumType,
  usesAdded,
  withoutEnumTypes,
} from "./ddl-postgres-enum.js";
import { columnForeignKey } from "./foreign-keys.js";
import {
  type ColumnIR,
  type ForeignKeyIR,
  type NamedConstraint,
  type TableIR,
  type UniqueConstraintIR,
  conditionsOver,
} from "./ir.js";
import { keyConstraintsOf, uniqueId } from "./keys.js";
import { postgresName, storedNames } from "./names.js";
import type { Operation } from "./operations.js";
import { block, id, qualified, regclass } from "./postgres-sql.js";

const DIALECT = "postgresql" as const;

/** One table before and after an operation, when the history knows it. */
export interface TableScope {
  readonly before?: TableIR | undefined;
  readonly after?: TableIR | undefined;
  /** What the same transaction runs after it. */
  readonly later?: readonly Operation[] | undefined;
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
  let definition = `${id(col.name)} ${col.type.kind === "enum" ? id(enumTypeName(table, col.name)) : renderColumnType(col.type, DIALECT)}`;
  if (col.notNull) definition += " NOT NULL";
  if (col.identity) definition += ` ${renderIdentity(col, DIALECT)}`;
  if (col.default !== null) {
    definition += ` DEFAULT ${renderDefault(col.default, DIALECT, col.type)}`;
  }
  return { before, definition: definition + columnConstraintSuffix(col, DIALECT) };
}

/** A SQL array of the names, sorted the way {@link constrainedColumns} sorts them. */
export function sortedNames(columns: readonly string[]): string {
  const names: string[] = columns.map((name) => `(${quoteLiteral(name)}::text)`);
  return `(SELECT array_agg(v ORDER BY v) FROM (VALUES ${names.join(", ")}) AS w(v))`;
}

/** The sorted columns a `pg_constraint` row covers. */
export const constrainedColumns =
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
      ? ` AND c.conname::text NOT IN (${keep.flatMap(storedNames).map(quoteLiteral).join(", ")})`
      : "";
  return block(
    "found record;",
    `FOR found IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = '${contype}'${covers}${others} LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP;`,
  );
}

/** Set the owned sequence past the highest value stored, never backwards. */
export function catchUpSequence(table: string, column: string, sequence: string): string {
  return `EXECUTE format('SELECT setval(%L::regclass, GREATEST((SELECT COALESCE(max(%I), 0) FROM %s) + 1, (SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM %s), 1), false)', ${sequence}, ${quoteLiteral(column)}, ${regclass(table)}, ${sequence});`;
}

/** The `pg_get_serial_sequence` call for a column. */
export const ownedSequence = (table: string, column: string): string =>
  `pg_get_serial_sequence(${qualified(table)}, ${quoteLiteral(column)})`;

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
export function addNumbering(table: string, col: ColumnIR): string {
  const base: string = quoteLiteral(`${postgresName(`${table}_${col.name}`, 8)}_seq`);
  const type: string = renderColumnType(col.type, DIALECT).toLowerCase();
  const create = `WHILE to_regclass(format('%I.%I', current_schema(), free)) IS NOT NULL LOOP tries := tries + 1; free := ${base} || tries; END LOOP; EXECUTE format('CREATE SEQUENCE %I OWNED BY %s.%I', free, ${regclass(table)}, ${quoteLiteral(col.name)}); seq := ${ownedSequence(table, col.name)};`;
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
export function retypeSequence(table: string, col: ColumnIR): string {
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

/** The type part of an ALTER COLUMN. */
interface TypeChange {
  readonly statements: string[];
  /** Whether the default and the conditions over the column have to be off for it. */
  readonly rewrites: boolean;
}

/** Render the type part of an ALTER COLUMN. */
function changeType(
  table: string,
  from: ColumnIR,
  to: ColumnIR,
  later: readonly Operation[],
): TypeChange {
  const wasEnum: boolean = from.type.kind === "enum";
  const isEnum: boolean = to.type.kind === "enum";
  const same: boolean =
    wasEnum || isEnum
      ? wasEnum &&
        isEnum &&
        canonical(enumValues(from.type)) === canonical(enumValues(to.type))
      : renderColumnType(from.type, DIALECT) === renderColumnType(to.type, DIALECT);
  if (same) return { statements: [], rewrites: false };
  if (isEnum) {
    const added: AddedValue[] | null = wasEnum
      ? addedEnumValues(enumValues(from.type), enumValues(to.type))
      : null;
    if (added && !usesAdded(to, added, later)) {
      return {
        statements: added.length > 0 ? [addEnumValues(table, to.name, added)] : [],
        rewrites: false,
      };
    }
    return { statements: [swapEnumType(table, to)], rewrites: true };
  }
  const type: string = renderColumnType(to.type, DIALECT);
  return {
    statements: withoutEnumTypes(
      table,
      [from],
      `ALTER TABLE ${id(table)} ALTER COLUMN ${id(to.name)} TYPE ${type}${using(from.type, to, type)}`,
    ),
    rewrites: true,
  };
}

/**
 * Take the conditions over a column away around a change of its type.
 *
 * A migration of this version drops and adds them itself, so there is nothing left to
 * do here. One of an earlier version does not.
 */
function aroundConditions(
  table: string,
  column: string,
  scope: TableScope,
): { readonly before: string[]; readonly after: string[] } {
  const { checks, indexes } = scope.before
    ? conditionsOver(scope.before, column)
    : { checks: [], indexes: [] };
  const named = checks.map(
    (constraint): NamedConstraint => ({ type: "check", constraint }),
  );
  return {
    before: [
      ...named.map((constraint) => dropNamedConstraint(table, constraint, scope)),
      ...indexes.map((index) => dropPostgresIndex(table, index.name)),
    ],
    after: [
      ...named.map((constraint) => addNamedConstraint(table, constraint, scope)),
      ...indexes.map((index) => renderCreateIndex(table, index, DIALECT)),
    ],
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
  const defaultOff: boolean = from.default !== null && (type.rewrites || defaultChanged);
  const conditions = type.rewrites
    ? aroundConditions(table, to.name, scope)
    : { before: [], after: [] };

  const statements: string[] = dropColumnConstraints(table, from, to, scope);
  if (from.identity && !to.identity) statements.push(`${column} DROP IDENTITY`);
  if (wasNumbered && !numbered) statements.push(removeNumbering(table, to.name));
  if (defaultOff) statements.push(`${column} DROP DEFAULT`);
  statements.push(...conditions.before, ...type.statements);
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
  statements.push(...conditions.after, ...addColumnConstraints(table, from, to));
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
        .map((col) => followRename(op.to, col.name)),
    ];
  }
  return [
    `ALTER TABLE ${id(op.table)} RENAME COLUMN ${id(op.from)} TO ${id(op.to)}`,
    ...(table?.columns[op.from]?.type.kind === "enum"
      ? [followRename(op.table, op.to)]
      : []),
  ];
}

/**
 * Whether a table has another key over the columns of a unique constraint.
 *
 * `CREATE TABLE` folds the two into one and gives a primary key the name of the
 * constraint, while `ALTER TABLE` adds a second one. The history does not tell which
 * it was, so the database has to.
 */
function isRepeated(table: TableIR | undefined, unique: UniqueConstraintIR): boolean {
  const wanted: string = uniqueId(unique.columns);
  return (
    table !== undefined &&
    keyConstraintsOf(table).filter((columns) => uniqueId(columns) === wanted).length > 1
  );
}

/**
 * Add a table-level constraint.
 *
 * @param table The table.
 * @param named The constraint.
 * @param scope The table around it, when the history knows it.
 * @returns The statement.
 */
export function addNamedConstraint(
  table: string,
  named: NamedConstraint,
  scope: TableScope,
): string {
  const statement = `ALTER TABLE ${id(table)} ADD ${renderConstraint(named, DIALECT)}`;
  const mayExist: boolean =
    named.type === "unique" &&
    (isRepeated(scope.after, named.constraint) ||
      scope.before?.uniqueConstraints.some((uc) => uc.name === named.constraint.name) ===
        true);
  if (!mayExist) return statement;
  const names: string = storedNames(named.constraint.name).map(quoteLiteral).join(", ");
  return block(
    "",
    `IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.conname IN (${names})) THEN ${statement}; END IF;`,
  );
}

/**
 * Drop a table-level constraint.
 *
 * A name PostgreSQL has no room for may have been cut by an earlier version, so that
 * one is looked up. So is a unique constraint that repeats another key: when the two
 * were folded, its name belongs to the primary key.
 *
 * @param table The table.
 * @param named The constraint, with the name the models have.
 * @param scope The table around it, when the history knows it.
 * @returns The statement.
 */
export function dropNamedConstraint(
  table: string,
  named: NamedConstraint,
  scope: TableScope,
): string {
  const { name } = named.constraint;
  const names: readonly string[] = storedNames(name);
  const list: string = names.map(quoteLiteral).join(", ");
  const drop = (found: string): string =>
    `EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, ${found});`;
  if (named.type === "unique" && isRepeated(scope.before, named.constraint)) {
    const over = `c.conrelid = ${regclass(table)} AND ${constrainedColumns} = ${sortedNames(named.constraint.columns)}`;
    return block(
      "found record;",
      `IF (SELECT count(*) FROM pg_constraint c WHERE c.contype IN ('p', 'u') AND ${over}) > 1 THEN FOR found IN SELECT c.conname FROM pg_constraint c WHERE c.contype = 'u' AND c.conname IN (${list}) AND ${over} LOOP ${drop("found.conname")} END LOOP; END IF;`,
    );
  }
  if (names.length === 1) {
    return `ALTER TABLE ${id(table)} DROP CONSTRAINT ${id(name)}`;
  }
  const now: string = quoteLiteral(postgresName(name));
  return block(
    "",
    drop(
      `coalesce((SELECT c.conname::text FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.conname IN (${list}) ORDER BY c.conname = ${now} DESC LIMIT 1), ${now})`,
    ),
  );
}

/** Drop an index, under the same rule for a long name. */
export function dropPostgresIndex(table: string, name: string): string {
  const names: readonly string[] = storedNames(name);
  if (names.length === 1) return `DROP INDEX ${id(name)}`;
  const [now] = names.map(quoteLiteral);
  return block(
    "",
    `EXECUTE format('DROP INDEX %I.%I', current_schema(), coalesce((SELECT c.relname::text FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid WHERE x.indrelid = ${regclass(table)} AND c.relname IN (${names.map(quoteLiteral).join(", ")}) ORDER BY c.relname = ${now} DESC LIMIT 1), ${now}));`,
  );
}
