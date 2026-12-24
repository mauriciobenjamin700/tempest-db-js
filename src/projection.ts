/**
 * tempest-db-js — lining up the columns of queries that SQL matches by position.
 *
 * `INSERT ... SELECT` and `UNION` pair columns by **position**, while every type in
 * this package pairs them by **name**. Two queries with the same row type and their
 * columns in another order compile, run, and put each value under the wrong name, so
 * the order is settled here, from the names, before any SQL exists.
 */

import type { ExprNode } from "./conditions.js";
import { type ModelClass, type NameMap, columnsOf } from "./index.js";
import type { JoinNode } from "./join.js";
import type { SelectNode } from "./query.js";
import type { AliasShape } from "./serialize.js";
import type { SetNode } from "./setops.js";

/** A query that yields rows. */
export type RowQuery = SelectNode | JoinNode | SetNode;

/** A builder whose rows feed another statement. */
export interface RowSource {
  readonly node: unknown;
  /** The model of a single-table query, which is what `*` stands for. */
  readonly source?: ModelClass | undefined;
}

/**
 * The keys a query's rows have, in the order the columns come out.
 *
 * @param node The query.
 * @param model The model `*` stands for.
 * @returns The keys, or `null` when `*` is projected and the model is not known.
 */
export function projectedKeys(
  node: RowQuery,
  model: ModelClass | undefined,
): readonly string[] | null {
  if (node.kind === "set_op") {
    return projectedKeys(node.branches[0] as SelectNode | JoinNode, model);
  }
  if (node.kind === "join_select") {
    return node.selections.map(({ alias, column }) =>
      node.pick ? column : `${alias}.${column}`,
    );
  }
  if (node.projection) return node.projection;
  const aliases = [
    ...node.aggregates.map(({ alias }) => alias),
    ...Object.keys(node.computed ?? {}),
  ];
  const grouped = node.aggregates.length > 0 || node.groupBy.length > 0;
  const columns = grouped ? node.groupBy : node.columns;
  if (columns !== "*") return [...new Set([...columns, ...aliases])];
  return model ? [...new Set([...Object.keys(columnsOf(model)), ...aliases])] : null;
}

/**
 * The column names a query comes out with, for the keys whose name differs.
 *
 * An alias is written as it is; a column carries its database name, and a set
 * operation takes the names of its first branch.
 *
 * @param node The query.
 * @param keys Its keys.
 * @returns Key → column name, or `undefined` when every name is the key itself.
 */
export function outputNames(
  node: RowQuery,
  keys: readonly string[],
): NameMap | undefined {
  if (node.kind === "set_op") {
    return outputNames(node.branches[0] as SelectNode | JoinNode, keys);
  }
  const names =
    node.kind === "select" ? node.names : node.pick && node.names?.[node.pick];
  if (!names) return undefined;
  const aliases =
    node.kind === "select"
      ? new Set([
          ...node.aggregates.map(({ alias }) => alias),
          ...Object.keys(node.computed ?? {}),
        ])
      : new Set();
  const renamed = keys.flatMap((key): [string, string][] => {
    const name = aliases.has(key) ? undefined : names[key];
    return name === undefined || name === key ? [] : [[key, name]];
  });
  return renamed.length > 0 ? Object.fromEntries(renamed) : undefined;
}

/** Functions that answer a number, whatever they are given. */
const NUMBER_FUNCTIONS: ReadonlySet<string> = new Set([
  "count",
  "sum",
  "avg",
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
]);

/** Functions that answer one of the values of the column they are given. */
const COLUMN_FUNCTIONS: ReadonlySet<string> = new Set([
  "min",
  "max",
  "first",
  "lag",
  "lead",
  "first_value",
  "last_value",
]);

/** Whether an expression is a number written in the query, or a choice among some. */
function isNumber(node: ExprNode): boolean {
  if (node.kind === "value") return typeof node.value === "number";
  if (node.kind !== "case") return false;
  const results = node.branches.map((branch) => branch.result);
  return [...results, ...(node.fallback ? [node.fallback] : [])].every(isNumber);
}

/** Say how the value of a function call is read, given the column it is over. */
function functionShape(alias: string, name: string, over: unknown): AliasShape {
  if (NUMBER_FUNCTIONS.has(name)) return { alias, column: null };
  const known = COLUMN_FUNCTIONS.has(name) && typeof over === "string";
  return { alias, column: known ? over : undefined };
}

/**
 * Say how the value of a computed expression is read.
 *
 * @param alias Its alias.
 * @param node The expression.
 * @returns The shape, or `undefined` for an expression that does not settle it.
 */
function expressionShape(alias: string, node: ExprNode): AliasShape | undefined {
  if (node.kind === "column") return { alias, column: node.name };
  if (node.kind === "window" && node.fn.kind === "fn") {
    const [first] = node.fn.args;
    return functionShape(alias, node.fn.name, first?.kind === "column" && first.name);
  }
  return isNumber(node) ? { alias, column: null } : undefined;
}

/** The shapes of each query, which every one of its rows asks for. */
const shapeCache = new WeakMap<RowQuery, readonly AliasShape[]>();

/**
 * How the values under a query's aliases are read.
 *
 * A row arrives with the types the driver chose, and an alias has no column to say
 * what they should be. The expression behind it often does: `count()` is a number,
 * and `max("createdAt")` is a `createdAt`.
 *
 * @param node The query. A set operation reads like its first branch.
 * @returns One shape for each aggregate, and for each computed expression that
 *   settles its own.
 */
export function aliasShapes(node: RowQuery): readonly AliasShape[] {
  if (node.kind === "set_op") {
    return aliasShapes(node.branches[0] as SelectNode | JoinNode);
  }
  if (node.kind === "join_select") return [];
  let shapes = shapeCache.get(node);
  if (!shapes) {
    shapes = [
      ...node.aggregates.map(({ alias, fn, column }) => functionShape(alias, fn, column)),
      ...Object.entries(node.computed ?? {}).flatMap(
        ([alias, expr]) => expressionShape(alias, expr) ?? [],
      ),
    ];
    shapeCache.set(node, shapes);
  }
  return shapes;
}

/** The same query, projecting `keys` in that order. */
function reorder<Q extends RowQuery>(node: Q, keys: readonly string[]): Q {
  if (node.kind === "set_op") {
    return { ...node, branches: node.branches.map((branch) => reorder(branch, keys)) };
  }
  if (node.kind === "select") return { ...node, projection: keys };
  const position = new Map(keys.map((key, index) => [key, index]));
  const place = ({ alias, column }: JoinNode["selections"][number]): number =>
    position.get(node.pick ? column : `${alias}.${column}`) ?? 0;
  return {
    ...node,
    selections: [...node.selections].sort((a, b) => place(a) - place(b)),
  };
}

/**
 * Make a query project exactly `keys`, in that order.
 *
 * @param node The query.
 * @param model The model `*` stands for.
 * @param keys The keys the other side of the statement has.
 * @param context What is being lined up, for the message.
 * @returns The query with its columns in order.
 * @throws Error When the query has a column `keys` lacks, or lacks one it has.
 */
export function alignProjection<Q extends RowQuery>(
  node: Q,
  model: ModelClass | undefined,
  keys: readonly string[],
  context: string,
): Q {
  const own = projectedKeys(node, model);
  if (!own) return node;
  const quoted = (names: readonly string[]): string =>
    names.map((name) => JSON.stringify(name)).join(", ");
  const missing = keys.filter((key) => !own.includes(key));
  const extra = own.filter((key) => !keys.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    const problems = [
      missing.length > 0 ? `it does not project ${quoted(missing)}` : "",
      extra.length > 0 ? `it also projects ${quoted(extra)}` : "",
    ].filter((problem) => problem !== "");
    throw new Error(
      `${context} pairs columns by name, so the query has to project exactly ${quoted(keys)}: ${problems.join(" and ")}.`,
    );
  }
  return reorder(node, keys);
}
