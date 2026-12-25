/**
 * tempest-db-js — Phase 6: the Schema IR (intermediate representation).
 *
 * A canonical, dialect-neutral description of a database schema. Every source of
 * truth — model reflection (here), migration replay, or DB introspection —
 * produces the SAME `SchemaIR`, so the differ compares like with like and SQL is
 * only ever emitted at the dialect edge (the anti-"SQL-stitching" core).
 */

import type { CondNode, ExprNode } from "../conditions.js";
import {
  type ColumnType,
  type DefaultValue,
  type FkAction,
  type ForeignKeyRef,
  type IdentityMode,
  type ModelClass,
  columnNamesOf,
  columnsOf,
} from "../index.js";
import { storedCondition } from "./condition-values.js";

/** A column's default in the IR. */
export type DefaultIR = DefaultValue | null;

/** One column. */
export interface ColumnIR {
  readonly name: string;
  readonly type: ColumnType;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly default: DefaultIR;
  /** A column-level `UNIQUE` constraint. */
  readonly unique: boolean;
  /** A column-level foreign-key reference, or `null` for none. */
  readonly references: ForeignKeyRef | null;
  /**
   * How the database numbers the column. Absent when it does not, and in the
   * migrations written before the field existed.
   */
  readonly identity?: IdentityMode | undefined;
}

/** A (composite) `UNIQUE` table constraint in the IR. */
export interface UniqueConstraintIR {
  readonly name: string;
  readonly columns: readonly string[];
}

/** A `CHECK` constraint in the IR. */
export interface CheckIR {
  readonly name: string;
  /** The invariant, in the condition language — comparable without parsing SQL. */
  readonly expression: CondNode;
}

/** An index in the IR. */
export interface IndexIR {
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  /** The predicate of a partial index, or `null` for a full one. */
  readonly where: CondNode | null;
  /**
   * The predicate as the database spells it. Only introspection sets it: the text
   * cannot be turned back into a condition, so `where` is `null` there.
   */
  readonly predicate?: string | undefined;
}

/** A (composite) foreign-key table constraint in the IR. */
export interface ForeignKeyIR {
  readonly name: string;
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
  readonly onDelete?: FkAction | undefined;
  readonly onUpdate?: FkAction | undefined;
}

/**
 * A named table-level constraint, tagged by kind. Carried whole by the
 * `add_constraint` / `drop_constraint` operations so each is reversible.
 */
export type NamedConstraint =
  | { readonly type: "unique"; readonly constraint: UniqueConstraintIR }
  | { readonly type: "foreignKey"; readonly constraint: ForeignKeyIR }
  | { readonly type: "check"; readonly constraint: CheckIR };

/** One table. */
export interface TableIR {
  readonly name: string;
  readonly columns: Record<string, ColumnIR>;
  /** Primary-key column names (composite = more than one). */
  readonly primaryKey: readonly string[];
  /** Table-level unique constraints (from `tableArgs`). */
  readonly uniqueConstraints: readonly UniqueConstraintIR[];
  /** Table-level foreign-key constraints (from `tableArgs`). */
  readonly foreignKeys: readonly ForeignKeyIR[];
  /** `CHECK` constraints (from `tableArgs`). */
  readonly checks: readonly CheckIR[];
  /** Indexes (from `tableArgs`). Not constraints: they live in their own DDL. */
  readonly indexes: readonly IndexIR[];
}

/** A whole schema, keyed by table name. */
export interface SchemaIR {
  readonly tables: Record<string, TableIR>;
}

/** Deterministic constraint name when the user did not supply one. */
function constraintName(
  prefix: "uq" | "fk" | "ck" | "ix",
  table: string,
  columns: readonly string[],
): string {
  return `${prefix}_${table}_${columns.join("_")}`;
}

/**
 * Rewrite a condition's column references from property names to column names.
 *
 * The IR lives in **database**-name space, so a `CHECK` written against
 * `idempotencyKey` has to come out as `idempotency_key` — otherwise the drift
 * check would compare a model-space expression against a database-space one and
 * report a difference that is not there.
 *
 * @param node The condition as written.
 * @param toColumn The property → column mapping.
 * @returns The same condition in database-name space.
 */
export function renameConditionColumns(
  node: CondNode,
  toColumn: (prop: string) => string,
): CondNode {
  const expr = (current: ExprNode): ExprNode => {
    switch (current.kind) {
      case "column":
        return { kind: "column", name: toColumn(current.name) };
      case "fn":
        return { ...current, args: current.args.map(expr) };
      case "cast":
        return { ...current, operand: expr(current.operand) };
      case "case":
        return {
          ...current,
          branches: current.branches.map((branch) => ({
            when: renameConditionColumns(branch.when, toColumn),
            result: expr(branch.result),
          })),
          fallback: current.fallback ? expr(current.fallback) : null,
        };
      default:
        return current;
    }
  };
  switch (node.kind) {
    case "fields": {
      const fields: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node.fields)) {
        fields[toColumn(key)] = value;
      }
      return { kind: "fields", fields };
    }
    case "and":
    case "or":
      return {
        ...node,
        parts: node.parts.map((part) => renameConditionColumns(part, toColumn)),
      };
    case "not":
      return { kind: "not", part: renameConditionColumns(node.part, toColumn) };
    case "compare":
      return { ...node, left: expr(node.left), right: expr(node.right) };
    default:
      return node;
  }
}

/**
 * The columns a condition mentions.
 *
 * A constraint or a partial index has to be dropped before a column it reads
 * changes type, and the condition is the only place that says which ones it reads.
 *
 * @param node The condition, in database-name space.
 * @returns The column names.
 */
export function columnsInCondition(node: CondNode): Set<string> {
  const found: Set<string> = new Set();
  renameConditionColumns(node, (name) => {
    found.add(name);
    return name;
  });
  return found;
}

/** What a table has that reads a column in a condition. */
export interface ColumnConditions {
  readonly checks: readonly CheckIR[];
  /** The partial indexes. */
  readonly indexes: readonly IndexIR[];
}

/**
 * The conditions of a table that read a column.
 *
 * PostgreSQL ties a condition to the types it was written for, so `status = 'new'` over
 * a `TEXT` column stops the column from becoming an enum.
 *
 * @param table The table.
 * @param column The column's name.
 * @returns The `CHECK` constraints and the partial indexes.
 */
export function conditionsOver(table: TableIR, column: string): ColumnConditions {
  return {
    checks: table.checks.filter((ck) => columnsInCondition(ck.expression).has(column)),
    indexes: table.indexes.filter(
      (ix) => ix.where && columnsInCondition(ix.where).has(column),
    ),
  };
}

/**
 * Reduce a default to what the schema stores.
 *
 * `sql.now()` arrives with the brand and the empty parameter list the query
 * builder needs. Neither survives a migration file, so keeping them here would
 * make a reflected column differ from the same one read back.
 */
function defaultOf(value: DefaultValue | null): DefaultIR {
  return value?.kind === "expression"
    ? { kind: "expression", expression: value.expression }
    : value;
}

/**
 * Reflect one model class into a `TableIR`.
 *
 * The IR is keyed by **database** column names, so a model that maps
 * `consumerName` to `consumer_name` produces the same IR that introspecting the
 * live database does — otherwise the drift check would report every renamed
 * column as missing.
 *
 * @param model The model class.
 * @returns The table IR in database-name space.
 */
export function reflectTable(model: ModelClass): TableIR {
  const names = columnNamesOf(model);
  const toColumn = (prop: string): string => names?.[prop] ?? prop;
  const declared = columnsOf(model);
  const condition = (node: CondNode): CondNode =>
    renameConditionColumns(storedCondition(node, declared), toColumn);
  const columns: Record<string, ColumnIR> = {};
  const primaryKey: string[] = [];
  for (const [prop, col] of Object.entries(declared)) {
    const isPk = col.flags.primaryKey;
    const name = toColumn(prop);
    columns[name] = {
      name,
      type: col.type,
      notNull: col.flags.notNull || isPk,
      primaryKey: isPk,
      default: defaultOf(col.defaultValue),
      unique: col.flags.unique,
      references: col.reference,
      ...(col.identityMode ? { identity: col.identityMode } : {}),
    };
    if (isPk) primaryKey.push(name);
  }

  const uniqueConstraints: UniqueConstraintIR[] = [];
  const foreignKeys: ForeignKeyIR[] = [];
  const checks: CheckIR[] = [];
  const indexes: IndexIR[] = [];
  for (const c of model.tableArgs?.() ?? []) {
    const cols = c.columns.map(toColumn);
    if (c.kind === "unique") {
      uniqueConstraints.push({
        name: c.name ?? constraintName("uq", model.tablename, cols),
        columns: cols,
      });
    } else if (c.kind === "check") {
      checks.push({
        name: c.name ?? constraintName("ck", model.tablename, cols),
        expression: condition(c.expression),
      });
    } else if (c.kind === "index") {
      indexes.push({
        name: c.name ?? constraintName("ix", model.tablename, cols),
        columns: cols,
        unique: c.unique === true,
        where: c.where ? condition(c.where) : null,
      });
    } else {
      foreignKeys.push({
        name: c.name ?? constraintName("fk", model.tablename, cols),
        columns: cols,
        refTable: c.refTable,
        refColumns: c.refColumns,
        onDelete: c.onDelete,
        onUpdate: c.onUpdate,
      });
    }
  }

  return {
    name: model.tablename,
    columns,
    primaryKey,
    uniqueConstraints,
    foreignKeys,
    checks,
    indexes,
  };
}

/**
 * Reflect a set of model classes into a `SchemaIR`. This is the **target** state
 * the differ compares the current (replayed) schema against.
 *
 * @param models The model classes that make up the schema.
 * @returns The reflected schema IR.
 * @throws Error When two models have the same table. Only one could be the target, and
 *   the columns of the other would be dropped.
 */
export function reflectSchema(models: readonly ModelClass[]): SchemaIR {
  const tables: Record<string, TableIR> = {};
  const owners: Map<string, ModelClass> = new Map();
  for (const model of models) {
    const table = reflectTable(model);
    const owner: ModelClass | undefined = owners.get(table.name);
    if (owner && owner !== model) {
      throw new Error(
        `${owner.name} and ${model.name} are both models of the table "${table.name}"`,
      );
    }
    owners.set(table.name, model);
    tables[table.name] = table;
  }
  return { tables };
}

/** An empty schema (the baseline before any migration). */
export function emptySchema(): SchemaIR {
  return { tables: {} };
}
