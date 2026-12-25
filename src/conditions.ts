/**
 * tempest-db-js — logical combinators for `where` (and/or/not).
 *
 * A `where` value is either the object form (an implicit AND of its fields) or a
 * `Condition` built with `and`/`or`/`not`. Both normalize to a `CondNode` tree
 * that every builder stores and the dialect compiles recursively — so select,
 * update, delete and join all share one condition language.
 */

import { hasBrand } from "./brand.js";
import type { SqlExpression } from "./index.js";
import type { Operator, WhereInput } from "./query.js";

/** Field-map condition (implicit AND of its entries). */
export interface CondFields {
  readonly kind: "fields";
  readonly fields: Record<string, unknown>;
}

/**
 * One side of a comparison: a column reference, a bound value, or a SQL function
 * applied to other expressions.
 *
 * A column reference carries the **property** name, not the database column —
 * the dialect resolves it through the node's name map, so `col()` cannot become a
 * back door around an explicit `.name()` mapping.
 */
export type ExprNode =
  | { readonly kind: "column"; readonly name: string }
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "fn"; readonly name: string; readonly args: readonly ExprNode[] }
  | {
      readonly kind: "case";
      readonly branches: readonly {
        readonly when: CondNode;
        readonly result: ExprNode;
      }[];
      readonly fallback: ExprNode | null;
    }
  | { readonly kind: "cast"; readonly operand: ExprNode; readonly to: CastType }
  | { readonly kind: "scalar"; readonly select: unknown }
  | { readonly kind: "star" }
  | {
      readonly kind: "window";
      /** The function being windowed (`row_number()`, `sum(total)`, …). */
      readonly fn: ExprNode;
      /** `PARTITION BY` columns, by property name. */
      readonly partitionBy: readonly string[];
      /** `ORDER BY` inside the window. */
      readonly orderBy: readonly {
        readonly column: string;
        readonly direction: "asc" | "desc";
      }[];
      /** An explicit frame clause (`ROWS BETWEEN …`), or `null` for the default. */
      readonly frame: string | null;
    }
  | {
      readonly kind: "rank";
      readonly columns: readonly string[];
      readonly term: string;
      readonly language: string;
    };

/**
 * A target type for {@link cast}.
 *
 * Kept as a portable vocabulary rather than raw SQL: each dialect maps it to the
 * name it actually accepts (`integer` is `INTEGER` on PostgreSQL and `SIGNED` on
 * MySQL), so the same model does not need a different cast per database.
 */
export type CastType =
  | "integer"
  | "bigint"
  | "real"
  | "numeric"
  | "text"
  | "boolean"
  | "date"
  | "datetime"
  | "timestamp"
  | "timestamptz"
  | "uuid"
  | "json"
  | "jsonb"
  | "blob";

/** Logical condition nodes. */
export type CondNode =
  | CondFields
  | { readonly kind: "and"; readonly parts: readonly CondNode[] }
  | { readonly kind: "or"; readonly parts: readonly CondNode[] }
  | { readonly kind: "not"; readonly part: CondNode }
  | {
      readonly kind: "compare";
      readonly left: ExprNode;
      readonly op: Operator;
      readonly right: ExprNode;
    }
  | {
      readonly kind: "exists";
      /** The subquery's SELECT node. */
      readonly select: unknown;
      /** True for `NOT EXISTS`. */
      readonly negate: boolean;
    }
  | {
      readonly kind: "fullText";
      readonly columns: readonly string[];
      readonly term: string;
      readonly language: string;
      /**
       * The substring condition to compile where there is no text-search engine.
       * Built once, here, so the dialects do not each reimplement the fallback.
       */
      readonly fallback: CondNode;
    };

const CONDITION = Symbol.for("tempest-db-js.condition");

/** The mark of an {@link Expression}. */
const OPERAND = Symbol.for("tempest-db-js.operand");

/** A composed condition produced by `and`/`or`/`not`. */
export interface Condition {
  readonly [CONDITION]: true;
  readonly node: CondNode;
}

/** Runtime guard: is this value a composed `Condition`? */
export function isCondition(value: unknown): value is Condition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[CONDITION] === true
  );
}

/** Normalize a where argument (object form or `Condition`) to a `CondNode`. */
export function toCondNode(input: Condition | Record<string, unknown>): CondNode {
  return isCondition(input) ? input.node : { kind: "fields", fields: input };
}

/**
 * Add a condition to the one a builder already carries.
 *
 * A second `.where()` narrows: replacing the first would drop a filter without a
 * trace, and on an `UPDATE` or a `DELETE` that widens what is written.
 *
 * @param current The condition so far, if any.
 * @param input The condition to add.
 * @returns Both, joined by `AND`.
 */
export function narrow(
  current: CondNode | undefined,
  input: Condition | Record<string, unknown>,
): CondNode {
  const added: CondNode = toCondNode(input);
  if (!current) return added;
  const parts = current.kind === "and" ? current.parts : [current];
  return { kind: "and", parts: [...parts, added] };
}

/**
 * Whether a condition has the same answer for every row, whatever the row holds.
 *
 * An empty object and an empty `and()` are always true, an empty `or()` is always
 * false, and `not` swaps the two. It has to be known **before** rendering: a branch
 * that makes its siblings irrelevant must not leave their parameters behind.
 *
 * @param node The condition.
 * @returns The constant answer, or `undefined` when it depends on the row.
 */
export function constantCondition(node: CondNode): boolean | undefined {
  switch (node.kind) {
    case "fields":
      return Object.keys(node.fields).length === 0 ? true : undefined;
    case "not": {
      const inner = constantCondition(node.part);
      return inner === undefined ? undefined : !inner;
    }
    case "and":
    case "or": {
      const decisive = node.kind === "or";
      const parts = node.parts.map(constantCondition);
      if (parts.includes(decisive)) return decisive;
      return parts.includes(undefined) ? undefined : !decisive;
    }
    default:
      return undefined;
  }
}

function wrap(node: CondNode): Condition {
  return { [CONDITION]: true, node };
}

/**
 * A `where` argument: the object form (keys typed against `Row`) or a `Condition`.
 *
 * @typeParam Row - the row type whose columns the field keys are checked against.
 *   Defaults to a permissive shape; pass it explicitly (e.g. `or<UserRow>(...)`)
 *   for full key + operator checking inside combinators.
 */
export type WhereArg<Row = Record<string, unknown>> = WhereInput<Row> | Condition;

/** Normalize a comparison operand: an {@link Expression}, or a bound value. */
function toExprNode(operand: unknown): ExprNode {
  return isExpression(operand) ? operand.node : { kind: "value", value: operand };
}

/**
 * Reject an {@link Expression} among operands that are bound as values.
 *
 * `IN` and `BETWEEN` bind their operands, so an expression slipped into the list
 * would be serialized by the driver instead of rendered as SQL — the same silent
 * corruption that `set()` guards against.
 *
 * @param op The operator name, for the message.
 * @param operands The operands to check.
 * @throws Error When any operand is an expression.
 */
function assertValueOperands(op: string, operands: readonly unknown[]): void {
  if (operands.some(isExpression)) {
    throw new Error(
      `The "${op}" operator binds its operands, so it takes values, not expressions.`,
    );
  }
}

/** Runtime guard: is this operand a built {@link Expression}? */
export function isExpression(value: unknown): value is Expression {
  return value instanceof Expression;
}

/**
 * One side of a comparison, built with {@link col}, {@link val} or {@link fn}.
 *
 * The comparison methods mirror the `where` operators, but both sides are
 * expressions — which is what makes `col("total").gt(col("paid"))` and a
 * functional-index lookup like `fn.lower("email").eq(fn.lower(val(probe)))`
 * expressible at all. An operand that is not an `Expression` is bound as a
 * parameter, so `.eq(probe)` stays safe by default.
 */
export class Expression<T = unknown> {
  /** Recognise an instance of another copy of the library. See {@link hasBrand}. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return hasBrand(value, OPERAND);
  }

  /** The mark {@link hasBrand} looks for. */
  get [OPERAND](): true {
    return true;
  }

  /** Phantom: the value type this expression produces, read only by the types. */
  declare readonly __t?: T;

  constructor(
    /** The expression AST the dialect renders. */
    readonly node: ExprNode,
  ) {}

  /** Compare this expression against another expression or a bound value. */
  private compare(op: Operator, operand: unknown): Condition {
    return wrap({ kind: "compare", left: this.node, op, right: toExprNode(operand) });
  }

  /** `=` (or `IS NULL` for a null value). */
  eq(operand: unknown): Condition {
    return this.compare("eq", operand);
  }
  /** `<>` (or `IS NOT NULL` for a null value). */
  ne(operand: unknown): Condition {
    return this.compare("ne", operand);
  }
  /** `>`. */
  gt(operand: unknown): Condition {
    return this.compare("gt", operand);
  }
  /** `>=`. */
  gte(operand: unknown): Condition {
    return this.compare("gte", operand);
  }
  /** `<`. */
  lt(operand: unknown): Condition {
    return this.compare("lt", operand);
  }
  /** `<=`. */
  lte(operand: unknown): Condition {
    return this.compare("lte", operand);
  }
  /**
   * `LIKE` — `%` and `_` in the operand are wildcards, `\` escapes them. Case-sensitive
   * on PostgreSQL; not on SQLite, for ASCII letters.
   */
  like(pattern: string | Expression): Condition {
    return this.compare("like", pattern);
  }
  /** `ILIKE` — case-insensitive **pattern** matching, wildcards included. */
  ilike(pattern: string | Expression): Condition {
    return this.compare("ilike", pattern);
  }
  /** Case-insensitive equality (`lower(a) = lower(b)`), with no wildcards. */
  ieq(operand: unknown): Condition {
    return this.compare("ieq", operand);
  }
  /**
   * `IN (...)` over a list of values.
   *
   * @param values The values to test against.
   * @returns The condition.
   * @throws Error When an entry is an {@link Expression} — a list operand is
   *   bound, so an expression there would be serialized as a parameter instead of
   *   rendered as SQL.
   */
  in(values: readonly unknown[]): Condition {
    assertValueOperands("in", values);
    return this.compare("in", values);
  }
  /**
   * `NOT IN (...)` over a list of values.
   *
   * @param values The values to exclude.
   * @returns The condition.
   * @throws Error When an entry is an {@link Expression} (see {@link Expression.in}).
   */
  notIn(values: readonly unknown[]): Condition {
    assertValueOperands("notIn", values);
    return this.compare("notIn", values);
  }
  /**
   * `BETWEEN lo AND hi` (inclusive).
   *
   * @param lo The lower bound.
   * @param hi The upper bound.
   * @returns The condition.
   * @throws Error When a bound is an {@link Expression} (see {@link Expression.in}).
   */
  between(lo: unknown, hi: unknown): Condition {
    assertValueOperands("between", [lo, hi]);
    return this.compare("between", [lo, hi]);
  }
  /** `IS NULL` (true) / `IS NOT NULL` (false). */
  isNull(value = true): Condition {
    return this.compare("isNull", value);
  }
}

/**
 * Wrap a raw condition node as a {@link Condition}.
 *
 * The escape hatch for the helpers that build a node kind of their own (full-text
 * search), so they do not have to re-export the brand.
 *
 * @param node The node to wrap.
 * @returns The branded condition.
 */
export function conditionFromNode(node: CondNode): Condition {
  return wrap(node);
}

/**
 * Wrap a raw expression node as an {@link Expression}.
 *
 * @param node The node to wrap.
 * @returns The expression.
 */
export function expressionFromNode<T = unknown>(node: ExprNode): Expression<T> {
  return new Expression<T>(node);
}

/**
 * A column reference, by **property** name.
 *
 * Pass the row type for key-safety: `col<UserRow>("total")` rejects a name that
 * is not a column. The name is resolved through the model's column-name map at
 * compile time, exactly like the object form of `where`.
 *
 * @param name The model property name.
 * @returns An expression referencing that column.
 *
 * @example
 * ```ts
 * select(Order).where(col<OrderRow>("total").gt(col<OrderRow>("paid")));
 * // SELECT * FROM "orders" WHERE "total" > "paid"
 * ```
 */
export function col<Row = Record<string, unknown>>(name: keyof Row & string): Expression {
  return new Expression({ kind: "column", name });
}

/**
 * A bound value, for the places that take an expression and would otherwise read
 * a bare string as a column name (the arguments of {@link fn}).
 *
 * @param value The value to bind as a parameter.
 * @returns An expression that renders as a placeholder.
 */
export function val(value: unknown): Expression {
  return new Expression({ kind: "value", value });
}

/**
 * A `CASE WHEN ... THEN ... ELSE ... END` expression.
 *
 * The branch conditions are the same `where` language used everywhere else — the
 * object form or a `Condition` — so no second grammar shows up just for `CASE`.
 * The branch results are expressions, and a bare value there is **bound**, not
 * interpolated.
 *
 * The classic use is a conditional aggregate: summing only the rows that match,
 * in one pass over the table instead of one query per bucket.
 *
 * @param branches `[condition, result]` pairs, evaluated in order.
 * @param fallback The `ELSE` result. Omitted, a row matching no branch is `NULL`.
 * @returns An expression usable anywhere an expression is.
 * @throws Error When no branch is given — `CASE END` is not valid SQL.
 *
 * @example
 * ```ts
 * select(Order).aggregate(["customer"], {
 *   paid: sum(caseWhen([[{ status: "paid" }, col("total")]], val(0))),
 * });
 * // SUM(CASE WHEN "status" = $1 THEN "total" ELSE $2 END) AS "paid"
 * ```
 */
export function caseWhen<Row = Record<string, unknown>>(
  branches: readonly (readonly [WhereArg<Row>, unknown])[],
  fallback?: unknown,
): Expression {
  if (branches.length === 0) {
    throw new Error("caseWhen() needs at least one [condition, result] branch.");
  }
  return new Expression({
    kind: "case",
    branches: branches.map(([when, result]) => ({
      when: toCondNode(when as Condition | Record<string, unknown>),
      result: toExprNode(result),
    })),
    fallback: fallback === undefined ? null : toExprNode(fallback),
  });
}

/**
 * A `CAST(x AS type)` expression.
 *
 * @param operand The expression to convert; a bare string is a column name.
 * @param to The target type, from the portable {@link CastType} vocabulary.
 * @returns An expression for the cast.
 *
 * @example
 * ```ts
 * select(Event).where(cast("externalId", "integer").eq(42));
 * // WHERE CAST("externalId" AS INTEGER) = $1
 * ```
 */
export function cast(operand: FunctionArg, to: CastType): Expression {
  return new Expression({ kind: "cast", operand: toArg(operand), to });
}

/** Function names are interpolated verbatim, so they must be plain identifiers. */
const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a function takes: a column name, an expression, or a `sql.*` fragment. */
export type FunctionArg = Expression | SqlExpression | string;

/** Coerce a function argument: a bare string is a column, everything else a value. */
function toArg(arg: FunctionArg): ExprNode {
  return typeof arg === "string" ? { kind: "column", name: arg } : toExprNode(arg);
}

/**
 * Build a call to a SQL function.
 *
 * A bare string argument is a **column name** — that is the useful default here
 * (`fn.lower("username")`), and it is why a literal has to be wrapped in
 * {@link val}. The function name is interpolated into the statement, so it is
 * validated as a plain identifier and must never come from user input; the
 * arguments are always rendered through the expression compiler.
 *
 * @param name The SQL function name.
 * @param args Column names or expressions.
 * @returns An expression for the call.
 * @throws Error When `name` is not a plain SQL identifier.
 */
function call(name: string, ...args: FunctionArg[]): Expression {
  if (!FUNCTION_NAME.test(name)) {
    throw new Error(
      `fn.call() takes a plain SQL function name; got ${JSON.stringify(name)}.`,
    );
  }
  return new Expression({ kind: "fn", name, args: args.map(toArg) });
}

/**
 * SQL functions usable on either side of a comparison.
 *
 * The named entries are the ones every supported dialect implements. Anything
 * else — `date_trunc`, `strftime`, a custom function — goes through
 * {@link fn.call}, which does not pretend to be portable.
 *
 * @example
 * ```ts
 * select(AdminUser).where(fn.lower("username").eq(fn.lower(val(probe))));
 * // WHERE lower("username") = lower($1)
 * ```
 */
export const fn = {
  /** `lower(x)`. */
  lower: (arg: FunctionArg): Expression => call("lower", arg),
  /** `upper(x)`. */
  upper: (arg: FunctionArg): Expression => call("upper", arg),
  /** `trim(x)`. */
  trim: (arg: FunctionArg): Expression => call("trim", arg),
  /** `length(x)`. */
  length: (arg: FunctionArg): Expression => call("length", arg),
  /** `abs(x)`. */
  abs: (arg: FunctionArg): Expression => call("abs", arg),
  /** `coalesce(a, b, ...)`. */
  coalesce: (...args: FunctionArg[]): Expression => call("coalesce", ...args),
  /**
   * Any other SQL function, by name. Portability is the caller's problem —
   * `date_trunc` is PostgreSQL, `strftime` is SQLite.
   */
  call,
} as const;

/**
 * Combine conditions with `AND`.
 *
 * With no condition at all it is always true, as an empty conjunction is: a list of
 * filters built at runtime can end up empty and still mean "no restriction".
 *
 * @param inputs The conditions.
 * @returns The combined condition.
 */
export function and<Row = Record<string, unknown>>(
  ...inputs: WhereArg<NoInfer<Row>>[]
): Condition {
  return wrap({
    kind: "and",
    parts: inputs.map((i) => toCondNode(i as Record<string, unknown>)),
  });
}

/**
 * Combine conditions with `OR`.
 *
 * With no condition at all it is always **false**: "any of these" over an empty list
 * matches nothing, the way `{ in: [] }` does. A part that is always true (an empty
 * object, an empty `and()`) makes the whole `OR` always true.
 *
 * @param inputs The conditions.
 * @returns The combined condition.
 */
export function or<Row = Record<string, unknown>>(
  ...inputs: WhereArg<NoInfer<Row>>[]
): Condition {
  return wrap({
    kind: "or",
    parts: inputs.map((i) => toCondNode(i as Record<string, unknown>)),
  });
}

/**
 * Negate a condition with `NOT`.
 *
 * The negation of a condition that is always true (`{}`, `and()`) matches nothing.
 *
 * @param input The condition.
 * @returns Its negation.
 */
export function not<Row = Record<string, unknown>>(
  input: WhereArg<NoInfer<Row>>,
): Condition {
  return wrap({ kind: "not", part: toCondNode(input as Record<string, unknown>) });
}
