/**
 * tempest-db-js — the type behind a PostgreSQL enum column.
 *
 * A migration names it `<table>_<column>`, and that is not always its name. Version
 * 0.11 renamed tables and columns without it, a long name used to be cut, and
 * somebody may have renamed it by hand. So a type that already exists is taken from
 * the column that uses it, and only a new one is named here.
 *
 * It is dropped when nothing uses it any more, and only from the current schema.
 */

import type { ColumnType } from "../index.js";
import { canonical } from "./canonical.js";
import {
  quoteLiteral,
  renderConstraint,
  renderCreateIndex,
  renderDefault,
} from "./ddl-common.js";
import type { ColumnConditions, ColumnIR } from "./ir.js";
import { postgresName, storedNames } from "./names.js";
import type { Operation } from "./operations.js";
import { block, id, nested, qualified, regclass } from "./postgres-sql.js";

/** The name of the type behind an enum column. */
export function enumTypeName(table: string, column: string): string {
  return postgresName(`${table}_${column}`);
}

/** The names that are right for the type behind an enum column. */
export function enumTypeNames(table: string, column: string): readonly string[] {
  return storedNames(`${table}_${column}`);
}

/** The values of an enum column. */
export const enumValues = (type: ColumnType): readonly string[] => type.meta.values ?? [];

/** A type of the current schema by its name, or null, as an expression. */
const typeNamed = (name: string): string => `to_regtype(${qualified(name)})`;

/** The type a column has right now, as an expression. */
const typeOf = (table: string, column: string): string =>
  `(SELECT a.atttypid::regtype FROM pg_attribute a WHERE a.attrelid = ${regclass(table)} AND a.attname = ${quoteLiteral(column)} AND NOT a.attisdropped)`;

/** Whether a type is an enum of the current schema, as a condition. */
const isOurs = (type: string): string =>
  `EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = ${type} AND t.typtype = 'e' AND n.nspname = current_schema())`;

/** How many table columns have a type, as an expression. */
const usesOf = (type: string): string =>
  `(SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.atttypid = ${type} AND NOT a.attisdropped AND c.relkind IN ('r', 'p'))`;

/** Drop a type nothing uses any more, and leave one that is still used. */
const dropUnused = (type: string): string =>
  `IF ${isOurs(type)} THEN BEGIN EXECUTE format('DROP TYPE %s', ${type}); EXCEPTION WHEN dependent_objects_still_exist THEN NULL; END; END IF;`;

/**
 * Drop the type that has a name a new one needs.
 *
 * An earlier version did not drop a type with its table. One that is still used stops
 * the migration, and the error names what uses it.
 */
const makeRoom = (name: string): string =>
  `IF ${isOurs(typeNamed(name))} THEN EXECUTE format('DROP TYPE %s', ${typeNamed(name)}); END IF;`;

/** The statement that creates a type. */
const createType = (name: string, values: readonly string[]): string =>
  `CREATE TYPE ${id(name)} AS ENUM (${values.map(quoteLiteral).join(", ")})`;

/** Create the type of a new enum column. */
export function createEnumType(name: string, values: readonly string[]): string[] {
  return [block("", makeRoom(name)), createType(name, values)];
}

/**
 * Run a statement that takes enum columns away, and drop the types they leave.
 *
 * @param table The table.
 * @param columns The columns that go, or change to another type.
 * @param statement What takes them away.
 * @returns The statement, with the types when any of the columns has one.
 */
export function withoutEnumTypes(
  table: string,
  columns: readonly ColumnIR[],
  statement: string,
): string[] {
  const names: string[] = columns
    .filter((col) => col.type.kind === "enum")
    .map((col) => col.name);
  if (names.length === 0) return [statement];
  const list: string = names.map(quoteLiteral).join(", ");
  const used = `SELECT a.atttypid FROM pg_attribute a WHERE a.attrelid = ${regclass(table)} AND a.attname IN (${list}) AND NOT a.attisdropped`;
  const named: string = names
    .flatMap((name) => enumTypeNames(table, name))
    .map((name) => ` UNION SELECT ${typeNamed(name)}::oid`)
    .join("");
  return [
    block(
      `kinds oid[] := ARRAY(${used}${named}); kind regtype;`,
      `${statement}; FOREACH kind IN ARRAY kinds LOOP ${dropUnused("kind")} END LOOP;`,
    ),
  ];
}

/**
 * Give the type of a column the name it should have.
 *
 * It does nothing when the name is right, when other columns share the type, or when
 * another type that is in use has the name.
 *
 * @param table The table, under the name it has now.
 * @param column The column, under the name it has now.
 * @param accepted The names to leave as they are.
 */
function alignTypeName(
  table: string,
  column: string,
  accepted: readonly string[],
): string {
  const name: string = enumTypeName(table, column);
  const wrong = `(SELECT t.typname NOT IN (${accepted.map(quoteLiteral).join(", ")}) FROM pg_type t WHERE t.oid = kind)`;
  return nested(
    `kind regtype := ${typeOf(table, column)};`,
    `IF ${isOurs("kind")} AND ${wrong} AND ${usesOf("kind")} = 1 THEN ${dropUnused(typeNamed(name))} IF ${typeNamed(name)} IS NULL THEN EXECUTE format('ALTER TYPE %s RENAME TO %I', kind, ${quoteLiteral(name)}); END IF; END IF;`,
  );
}

/** Rename the type of an enum column after its table or itself was renamed. */
export function followRename(table: string, column: string): string {
  return block("", `${alignTypeName(table, column, [enumTypeName(table, column)])};`);
}

/** One value an enum gains, and where it goes. */
export interface AddedValue {
  readonly value: string;
  readonly side: "BEFORE" | "AFTER";
  readonly neighbour: string;
}

/**
 * The values that turn one enum into another, when adding is enough.
 *
 * @param from The values it has.
 * @param to The values it should have.
 * @returns The new values, or `null` when one was removed or moved, which PostgreSQL
 *   has no statement for.
 */
export function addedEnumValues(
  from: readonly string[],
  to: readonly string[],
): AddedValue[] | null {
  const kept: string[] = to.filter((value) => from.includes(value));
  if (from.length === 0 || canonical(kept) !== canonical(from)) return null;
  return to.flatMap((value, at): AddedValue[] => {
    if (from.includes(value)) return [];
    return at === 0
      ? [{ value, side: "BEFORE", neighbour: from[0] as string }]
      : [{ value, side: "AFTER", neighbour: to[at - 1] as string }];
  });
}

/**
 * Whether the transaction goes on to use a value it is adding.
 *
 * PostgreSQL refuses a value added by `ALTER TYPE ... ADD VALUE` until the
 * transaction commits, and a migration that adds a status usually writes it too: as
 * the new default, in a `CHECK`, in a data migration.
 */
export function usesAdded(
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
 * Add values to the type a column has.
 *
 * Two columns that share a type both ask for the value, so the second finds it.
 */
export function addEnumValues(
  table: string,
  column: string,
  added: readonly AddedValue[],
): string {
  const statements: string = added
    .map(
      ({ value, side, neighbour }) =>
        `EXECUTE format('ALTER TYPE %s ADD VALUE IF NOT EXISTS %L ${side} %L', kind, ${quoteLiteral(value)}, ${quoteLiteral(neighbour)});`,
    )
    .join(" ");
  return block(`kind regtype := ${typeOf(table, column)};`, statements);
}

/**
 * Move a column to a new version of its enum type.
 *
 * The values pass through text, so it works from the old version, from another type
 * and from the `TEXT` an earlier version turned the column into. A row holding a
 * value the enum no longer has stops the migration.
 */
function swapType(table: string, col: ColumnIR): string {
  const name: string = enumTypeName(table, col.name);
  const next: string = `${postgresName(name, 5)}__new`;
  const column: string = id(col.name);
  return nested(
    `kind regtype := ${typeOf(table, col.name)};`,
    [
      makeRoom(next),
      `${createType(next, enumValues(col.type))};`,
      `ALTER TABLE ${id(table)} ALTER COLUMN ${column} TYPE ${id(next)} USING ${column}::text::${id(next)};`,
      dropUnused("kind"),
      makeRoom(name),
      `ALTER TYPE ${id(next)} RENAME TO ${id(name)};`,
    ].join(" "),
  );
}

/** Replace the type of an enum column, for what `ADD VALUE` cannot do. */
export function swapEnumType(table: string, col: ColumnIR): string {
  return block("", `${swapType(table, col)};`);
}

/** Whether an enum column has the type and the values it should, as a condition. */
function hasEnumType(table: string, col: ColumnIR): string {
  const values: string = enumValues(col.type)
    .map((value) => `${quoteLiteral(value)}::text`)
    .join(", ");
  const names: string = enumTypeNames(table, col.name).map(quoteLiteral).join(", ");
  return `EXISTS (SELECT 1 FROM pg_type t WHERE t.oid = ${typeOf(table, col.name)} AND t.typname IN (${names}) AND (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) = ARRAY[${values}])`;
}

/**
 * Give an enum column the type it lost, or its type the right name.
 *
 * @param table The table.
 * @param col The column.
 * @param conditions What reads the column, written again for the new type. They are
 *   dropped if they are there: nobody knows what else the database is missing.
 */
export function repairEnum(
  table: string,
  col: ColumnIR,
  conditions: ColumnConditions = { checks: [], indexes: [] },
): string {
  const column = `ALTER TABLE ${id(table)} ALTER COLUMN ${id(col.name)}`;
  const statements: string[] = [
    ...conditions.checks
      .flatMap((check) => storedNames(check.name))
      .map((name) => `ALTER TABLE ${id(table)} DROP CONSTRAINT IF EXISTS ${id(name)}`),
    ...conditions.indexes
      .flatMap((index) => storedNames(index.name))
      .map((name) => `EXECUTE format('DROP INDEX IF EXISTS %s', ${qualified(name)})`),
    `${column} DROP DEFAULT`,
    swapType(table, col),
    ...(col.default !== null
      ? [`${column} SET DEFAULT ${renderDefault(col.default, "postgresql", col.type)}`]
      : []),
    ...conditions.checks.map(
      (constraint) =>
        `ALTER TABLE ${id(table)} ADD ${renderConstraint({ type: "check", constraint }, "postgresql")}`,
    ),
    ...conditions.indexes.map((index) => renderCreateIndex(table, index, "postgresql")),
  ];
  return block(
    "",
    `${alignTypeName(table, col.name, enumTypeNames(table, col.name))}; IF NOT ${hasEnumType(table, col)} THEN ${statements.join("; ")}; END IF;`,
  );
}
