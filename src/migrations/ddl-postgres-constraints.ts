/**
 * tempest-db-js — adding and dropping the named objects of a PostgreSQL table.
 */

import { quoteLiteral, renderConstraint } from "./ddl-common.js";
import type { NamedConstraint, TableIR, UniqueConstraintIR } from "./ir.js";
import { keyConstraintsOf, uniqueId } from "./keys.js";
import { postgresName, storedNames } from "./names.js";
import type { Operation } from "./operations.js";
import {
  block,
  constrainedColumns,
  id,
  qualified,
  regclass,
  sortedNames,
} from "./postgres-sql.js";

const DIALECT = "postgresql" as const;

/** One table before and after an operation, when the history knows it. */
export interface TableScope {
  readonly before?: TableIR | undefined;
  readonly after?: TableIR | undefined;
  /** What the same transaction runs after it. */
  readonly later?: readonly Operation[] | undefined;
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

/** The name of the key that stays when a unique constraint that repeats it goes. */
function nameLeft(
  table: string,
  unique: UniqueConstraintIR,
  after: TableIR | undefined,
): string {
  const wanted: string = uniqueId(unique.columns);
  const other = after?.uniqueConstraints.find((uc) => uniqueId(uc.columns) === wanted);
  return postgresName(other?.name ?? [table, ...unique.columns, "key"].join("_"));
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
 * one is looked up. So is a unique constraint that repeats another key. When the two
 * were folded there is one constraint for both: a primary key stays as it is, and a
 * unique one takes the name of the key that is left.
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
  const unique: UniqueConstraintIR | null =
    named.type === "unique"
      ? (scope.before?.uniqueConstraints.find((uc) => uc.name === name) ??
        named.constraint)
      : null;
  if (unique && isRepeated(scope.before, unique)) {
    const over = `c.conrelid = ${regclass(table)} AND ${constrainedColumns} = ${sortedNames(unique.columns)}`;
    const left: string = nameLeft(table, unique, scope.after);
    return block(
      "found name;",
      [
        `SELECT c.conname INTO found FROM pg_constraint c WHERE c.contype = 'u' AND c.conname IN (${list}) AND ${over};`,
        "IF found IS NULL THEN RETURN; END IF;",
        `IF (SELECT count(*) FROM pg_constraint c WHERE c.contype IN ('p', 'u') AND ${over}) > 1 THEN ${drop("found")}`,
        `ELSIF to_regclass(${qualified(left)}) IS NULL THEN EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', ${regclass(table)}, found, ${quoteLiteral(left)}); END IF;`,
      ].join(" "),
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
