/**
 * tempest-db-js — Phase 2 feasibility spike: the typed query builder.
 *
 * The builder is PURE AST + phantom types. It does not touch a database — that is
 * Phase 4 (`session.execute`). This file proves that:
 *   - `select(User)` infers the full row type,
 *   - `select(User, ["id", "name"])` infers a `Pick` projection,
 *   - `.where(...)` / `.orderBy(...)` reject keys that are not columns,
 * all at compile time.
 *
 * This is a SPIKE, not the final API.
 */

import { aliasOf } from "./aliased.js";
import {
  type CondNode,
  type Condition,
  type ExprNode,
  type Expression,
  conditionFromNode,
  expressionFromNode,
  narrow,
  toCondNode,
} from "./conditions.js";
import {
  type ColumnKinds,
  type InferModel,
  type ModelClass,
  type NameMap,
  type SqlExpression,
  codecsOf,
  columnNamesOf,
  kindsOf,
} from "./index.js";
import { projectedKeys } from "./projection.js";

// --------------------------------------------------------------------------
// AST
// --------------------------------------------------------------------------

/** The value type an expression produces, for `compute`'s row type. */
export type ExpressionValue<E> = E extends Expression<infer T> ? T : unknown;

/** Flatten an intersection into one object literal, for readable inference. */
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Sort direction for ORDER BY. */
export type SortDirection = "asc" | "desc";

/** One ORDER BY term. */
export interface OrderTerm {
  /** The column to sort by, or an expression (a full-text rank, for instance). */
  readonly column: string | ExprNode;
  readonly direction: SortDirection;
}

/** One aggregate expression in a grouped SELECT (`COUNT(*) AS "n"`). */
export interface AggregateTerm {
  /** The function; `"first"` is {@link firstOf}, which each dialect spells its own way. */
  readonly fn: "count" | "sum" | "avg" | "min" | "max" | "first";
  /**
   * What is aggregated: a column name, `"*"` (only valid for `count`), or an
   * expression — which is how a conditional aggregate
   * (`SUM(CASE WHEN ... END)`) is expressed.
   */
  readonly column: string | "*" | ExprNode;
  /** The result alias. */
  readonly alias: string;
  /** Only the rows matching this enter the aggregate (`FILTER (WHERE ...)`). */
  readonly filter?: CondNode | undefined;
  /** The order rows are read in; only {@link firstOf} has one. */
  readonly orderBy?: readonly OrderTerm[] | undefined;
}

/**
 * A row-level locking clause (`SELECT ... FOR UPDATE`).
 *
 * `wait` decides what happens when another transaction already holds the lock:
 * `"block"` waits, `"skipLocked"` skips those rows (the job-queue claim), and
 * `"noWait"` fails immediately.
 */
export interface LockClause {
  readonly strength: "update" | "share";
  readonly wait: "block" | "skipLocked" | "noWait";
  /** Tables to lock (`FOR UPDATE OF t`); empty locks every table in the query. */
  readonly of: readonly string[];
}

/** Options accepted by {@link SelectBuilder.forUpdate} / {@link SelectBuilder.forShare}. */
export interface LockOptions {
  /** Skip rows another transaction has locked instead of waiting for them. */
  readonly skipLocked?: boolean;
  /** Fail immediately instead of waiting for a locked row. */
  readonly noWait?: boolean;
  /** Restrict the lock to these tables (`FOR UPDATE OF ...`). */
  readonly of?: readonly string[];
}

/** Serializable AST for a SELECT. Dialects (Phase 4) compile this to SQL. */
export interface SelectNode {
  readonly kind: "select";
  readonly table: string;
  /** The name the table is read under (`FROM "users" AS "sub"`), when aliased. */
  readonly alias?: string | undefined;
  /** Projected columns, or "*" for the whole row. */
  readonly columns: readonly string[] | "*";
  /** Emit `SELECT DISTINCT` when true. */
  readonly distinct: boolean;
  /** Aggregate expressions; when non-empty, this is a grouped/aggregate query. */
  readonly aggregates: readonly AggregateTerm[];
  /** `GROUP BY` columns. */
  readonly groupBy: readonly string[];
  readonly where: CondNode | undefined;
  /** `HAVING` condition, keyed by aggregate alias or grouped column. */
  readonly having?: CondNode | undefined;
  readonly orderBy: readonly OrderTerm[];
  /** Per-column codecs for custom types, by property name, when the model has any. */
  readonly codecs?:
    | Readonly<Record<string, import("./index.js").ColumnCodec>>
    | undefined;
  /** The type of each column whose comparisons depend on it, by property name. */
  readonly kinds?: ColumnKinds | undefined;
  /** `WITH` entries this statement carries, in order. */
  readonly with?: readonly import("./cte.js").CteNode[] | undefined;
  /**
   * The keys to project and their order, when another statement pairs the columns by
   * position or takes only one of them. Absent, every column and alias is projected.
   */
  readonly projection?: readonly string[] | undefined;
  /** Extra projected expressions, by result alias (window functions, CASE, …). */
  readonly computed?: Readonly<Record<string, ExprNode>> | undefined;
  readonly limit: number | undefined;
  readonly offset: number | undefined;
  /** Row-level locking clause, or `undefined` for none. */
  readonly lock?: LockClause | undefined;
  /** Property → column map, or `undefined` when every name is the identity. */
  readonly names?: NameMap | undefined;
}

// --------------------------------------------------------------------------
// where input typing (Phase 3 — operators typed per column type)
// --------------------------------------------------------------------------

/**
 * A SELECT projecting exactly one column of type `T`, usable as the operand of
 * `in` / `notIn`.
 *
 * Build it with {@link SelectBuilder.asSubquery}, which both narrows the
 * projection to one column and gives the operand its element type.
 */
export interface Subquery<T> {
  /** Phantom: the element type the subquery yields, read only by the type system. */
  readonly __element?: T;
  /** The AST the outer statement embeds. */
  readonly node: SelectNode;
}

/**
 * `EXISTS (subquery)` — true when the subquery returns at least one row.
 *
 * The right shape for "is there any…" questions: the database can stop at the
 * first match, which an `IN` over a materialized list cannot. Correlate it by
 * referencing an outer column with a qualified `col("users.id")`.
 *
 * @param subquery The inner SELECT, as a builder or a `.asSubquery()` result.
 * @returns A condition, composable with `and`/`or`/`not`.
 *
 * @example
 * ```ts
 * select(User).where(
 *   exists(select(Order).where({ userId: col("users.id"), status: "open" })),
 * );
 * // WHERE EXISTS (SELECT * FROM "orders" WHERE "userId" = "users"."id" AND ...)
 * ```
 */
export function exists(subquery: SubqueryLike): Condition {
  return conditionFromNode({ kind: "exists", select: nodeOf(subquery), negate: false });
}

/**
 * `NOT EXISTS (subquery)` — true when the subquery returns no row.
 *
 * @param subquery The inner SELECT.
 * @returns The condition.
 */
export function notExists(subquery: SubqueryLike): Condition {
  return conditionFromNode({ kind: "exists", select: nodeOf(subquery), negate: true });
}

/**
 * A scalar subquery — a `SELECT` of one column used where a value goes.
 *
 * Takes the result of `.asSubquery(column)` rather than a bare builder, because
 * that is what pins the projection to exactly **one** column: a scalar subquery
 * returning two columns is a runtime error in every database, and this makes it a
 * compile error instead.
 *
 * @param subquery A single-column subquery.
 * @returns An expression usable in `where`, `orderBy` or an aggregate.
 *
 * @example
 * ```ts
 * select(User).where(
 *   scalar(select(Order, ["total"]).where({ userId: col("users.id") })
 *     .orderBy("createdAt", "desc").limit(1).asSubquery("total")).gt(100),
 * );
 * ```
 */
export function scalar<T>(subquery: Subquery<T>): Expression {
  return expressionFromNode({ kind: "scalar", select: subquery.node });
}

/** What the subquery helpers accept: a builder, or a narrowed subquery. */
/* biome-ignore lint/suspicious/noExplicitAny: any select shape may be embedded. */
export type SubqueryLike = SelectBuilder<any, any, any> | Subquery<unknown>;

/**
 * Read the SELECT node out of either accepted shape.
 *
 * @param subquery The builder or subquery.
 * @returns Its AST node.
 */
function nodeOf(subquery: SubqueryLike): SelectNode {
  return (subquery as { node: SelectNode }).node;
}

/** Runtime guard: is this `in`/`notIn` operand a subquery rather than a list? */
export function isSubquery(value: unknown): value is Subquery<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { node?: { kind?: unknown } }).node?.kind === "select"
  );
}

/**
 * A comparison operand: a value of the column's type, another expression, or a
 * `sql.*` fragment (`{ expiresAt: { lt: sql.now() } }`).
 *
 * Accepting an {@link Expression} is what makes a correlated subquery readable —
 * `where({ userId: col("users.id") })` compares two columns instead of binding
 * the string `"users.id"` as a parameter.
 */
export type Operand<T> = T | Expression | SqlExpression;

/** Operators valid on every column type. */
export interface BaseOperators<T> {
  /** Equal to. */
  eq?: Operand<T>;
  /** Not equal to. */
  ne?: Operand<T>;
  /**
   * One of the given values (`IN`) — a list, or a single-column
   * {@link Subquery} built with `.asSubquery(column)`.
   */
  in?: readonly (T | SqlExpression)[] | Subquery<T>;
  /** None of the given values (`NOT IN`), as a list or a {@link Subquery}. */
  notIn?: readonly (T | SqlExpression)[] | Subquery<T>;
  /** `IS NULL` (true) / `IS NOT NULL` (false). */
  isNull?: boolean;
}

/** Extra operators for ordered types (numbers, bigint, dates). */
export interface OrderedOperators<T> extends BaseOperators<T> {
  /** Greater than. */
  gt?: Operand<T>;
  /** Greater than or equal. */
  gte?: Operand<T>;
  /** Less than. */
  lt?: Operand<T>;
  /** Less than or equal. */
  lte?: Operand<T>;
  /** Inclusive range `BETWEEN lo AND hi`. */
  between?: readonly [T | SqlExpression, T | SqlExpression];
}

/** Extra operators for string-like types. */
export interface StringOperators<T> extends BaseOperators<T> {
  /**
   * `LIKE` pattern. `%` and `_` are wildcards, and `\` escapes them (`escapeLike`).
   *
   * Whether case matters is the database's answer: it does on PostgreSQL, and does
   * not on SQLite (for ASCII letters) or under MySQL's default collations.
   */
  like?: string;
  /**
   * `ILIKE` **pattern** (case-insensitive). This is pattern matching, not
   * equality: `%` and `_` in the operand are wildcards, so `{ ilike: "%" }`
   * matches every row. Never feed it unescaped user input — for a
   * case-insensitive *equality* test use {@link StringOperators.ieq}, and to
   * match a literal that may contain wildcards, wrap it in `escapeLike`.
   */
  ilike?: string;
  /**
   * Case-insensitive equality — compiles to `lower(col) = lower($1)`, with no
   * wildcards. The safe operator for a case-insensitive lookup (login, email),
   * and the one that matches a `lower(col)` functional index.
   */
  ieq?: Operand<T>;
  /**
   * Case-insensitive **substring** match of a literal — the safe operator for a
   * search box.
   *
   * The operand is text the user typed, not a pattern: `%` and `_` in it are
   * escaped, so searching for `100%` matches `100%` instead of every row. It
   * compiles to `ILIKE '%…%' ESCAPE '\\'` (`LIKE` where there is no `ILIKE`).
   */
  iContains?: string;
}

/** Extra operators for array columns (PostgreSQL). */
export interface ArrayOperators<T> extends BaseOperators<T> {
  /** `@>` — the column contains every element of the operand. */
  contains?: T;
  /** `<@` — every element of the column is in the operand. */
  containedBy?: T;
  /** `&&` — the column and the operand share at least one element. */
  overlaps?: T;
}

/**
 * The operator object allowed for a column of (non-null) type `T`:
 *   - `T[]` → equality, `in`, `contains`/`containedBy`/`overlaps` (PostgreSQL)
 *   - `string` → equality, `in`, `like`/`ilike`/`ieq`
 *   - `number` / `bigint` / `Date` → equality, `in`, ordered comparisons, `between`
 *   - `boolean` → equality, `isNull`
 *   - anything else (json/blob) → equality and `in` only
 */
export type OperatorsFor<T> = [T] extends [readonly unknown[]]
  ? ArrayOperators<T>
  : [T] extends [string]
    ? StringOperators<T>
    : [T] extends [number]
      ? OrderedOperators<T>
      : [T] extends [bigint]
        ? OrderedOperators<T>
        : [T] extends [Date]
          ? OrderedOperators<T>
          : [T] extends [boolean]
            ? BaseOperators<T>
            : BaseOperators<T>;

/**
 * `where` shape: each key must be a real column; each value accepts either a
 * bare value (shorthand for `eq`) or an operator object restricted to operators
 * valid for that column's type. A `like` on a `number` column, or `gt` on a
 * `string`, is a compile error.
 */
export type WhereInput<Row = Record<string, unknown>> = {
  [K in keyof Row]?: Operand<Row[K]> | OperatorsFor<NonNullable<Row[K]>>;
};

/** The full set of operator keys, for the dialect compiler to recognize. */
export const OPERATORS = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "ieq",
  "iContains",
  "in",
  "notIn",
  "between",
  "isNull",
  "contains",
  "containedBy",
  "overlaps",
] as const;

/** One supported operator name. */
export type Operator = (typeof OPERATORS)[number];

// --------------------------------------------------------------------------
// aggregate expressions
// --------------------------------------------------------------------------

/**
 * An aggregate expression carrying its result type as a phantom.
 *
 * @typeParam T - the result type when it does not depend on the model.
 * @typeParam K - the column whose own type the result takes ({@link min},
 *   {@link max}, {@link firstOf}), or `never` when the result is always `T`.
 */
export class Agg<T, K extends string = never> {
  declare readonly __t: T;
  declare readonly __column: K;
  constructor(
    readonly fn: AggregateTerm["fn"],
    readonly column: string | "*" | ExprNode,
    /** The condition a row has to meet to be aggregated, or `null` for all. */
    readonly condition: CondNode | null = null,
    /** The order rows are read in, for {@link firstOf}. */
    readonly order: readonly OrderTerm[] = [],
  ) {}

  /**
   * Aggregate only the rows matching a condition (`FILTER (WHERE ...)`).
   *
   * Several aggregates with different filters read the table once, where one
   * query per condition would read it once each. PostgreSQL and SQLite; MySQL
   * has no such clause and its dialect throws.
   *
   * @param condition The object form, or an `and`/`or`/`not`.
   * @returns The same aggregate, narrowed. A second call replaces the first.
   *
   * @example
   * ```ts
   * select(Order).aggregate(["region"], {
   *   all: count(),
   *   paid: count().filter({ status: "paid" }),
   * });
   * // COUNT(*) AS "all", COUNT(*) FILTER (WHERE "status" = $1) AS "paid"
   * ```
   */
  filter(condition: Record<string, unknown> | Condition): Agg<T, K> {
    return new Agg<T, K>(this.fn, this.column, toCondNode(condition), this.order);
  }
}

/** `COUNT(*)` — the number of rows in the group (never null). */
export function count(): Agg<number> {
  return new Agg<number>("count", "*");
}
/** `SUM(column)` — null when the group has no non-null values. */
export function sum(column: string | Expression): Agg<number | null> {
  return new Agg<number | null>("sum", typeof column === "string" ? column : column.node);
}
/** `AVG(column)` — null when the group has no non-null values. */
export function avg(column: string | Expression): Agg<number | null> {
  return new Agg<number | null>("avg", typeof column === "string" ? column : column.node);
}
/**
 * `MIN(column)` — null on an empty group.
 *
 * Named by column, the result has the **column's** type: the earliest `Date`, the
 * smallest `bigint`, the first string. Over an expression the model has no type
 * to offer, so it is `number | null`.
 *
 * @param column The column, or an expression.
 * @returns The aggregate.
 */
export function min<const K extends string>(column: K): Agg<number | null, K>;
export function min(column: Expression): Agg<number | null>;
export function min(column: string | Expression): Agg<number | null> {
  return new Agg<number | null>("min", typeof column === "string" ? column : column.node);
}
/**
 * `MAX(column)` — null on an empty group. Typed the way {@link min} is.
 *
 * @param column The column, or an expression.
 * @returns The aggregate.
 */
export function max<const K extends string>(column: K): Agg<number | null, K>;
export function max(column: Expression): Agg<number | null>;
export function max(column: string | Expression): Agg<number | null> {
  return new Agg<number | null>("max", typeof column === "string" ? column : column.node);
}

/** How {@link firstOf} decides which row of the group comes first. */
export interface FirstOfOptions {
  /** The ordering, most significant first. A bare name sorts ascending. */
  readonly orderBy: readonly (string | readonly [string, SortDirection])[];
}

/**
 * The value a column has in the **first row** of each group, by an ordering.
 *
 * `max(name)` answers the alphabetically last name; this answers the name in the
 * latest row — the "current value per group" question, without a self-join or a
 * window query wrapped in another one. Null when the group is empty, and also when
 * that row holds null: add `.filter({ column: { isNull: false } })` to skip those.
 *
 * PostgreSQL renders `(ARRAY_AGG(x ORDER BY ...))[1]`. SQLite (3.44+, the first
 * with `ORDER BY` inside an aggregate) renders `json_extract(json_group_array(x
 * ORDER BY ...), '$[0]')`, which cannot carry a blob. MySQL throws.
 *
 * @param column The column to read.
 * @param options The ordering that picks the row.
 * @returns The aggregate, typed as the column.
 * @throws Error When `orderBy` is empty — without an order there is no first row.
 *
 * @example
 * ```ts
 * select(Message).aggregate(["author"], {
 *   name: firstOf("authorName", { orderBy: [["sentAt", "desc"]] }),
 *   last: max("sentAt"),
 * });
 * ```
 */
export function firstOf<const K extends string>(
  column: K,
  options: FirstOfOptions,
): Agg<unknown, K> {
  if (options.orderBy.length === 0) {
    throw new Error("firstOf needs an orderBy — without one there is no first row.");
  }
  return new Agg<unknown, K>(
    "first",
    column,
    null,
    options.orderBy.map((term) =>
      typeof term === "string"
        ? { column: term, direction: "asc" as const }
        : { column: term[0], direction: term[1] },
    ),
  );
}

/**
 * The result type of an aggregate over rows of type `Full`: the column's own type
 * when the aggregate returns one of its values, its phantom type otherwise.
 */
type AggResult<A, Full> = A extends Agg<infer T, infer K>
  ? [K] extends [never]
    ? T
    : K extends keyof Full
      ? Full[K] | null
      : T
  : never;

/** Flatten an intersection into a single object literal. */
type SimplifyProj<T> = { [K in keyof T]: T[K] } & {};

// --------------------------------------------------------------------------
// builder
// --------------------------------------------------------------------------

/**
 * Immutable, chainable SELECT builder.
 *
 * @typeParam Full - the complete row type (constrains where/orderBy keys).
 * @typeParam Proj - the projected result type returned on execution.
 */
export class SelectBuilder<Full, Proj = Full, Grouped extends boolean = false> {
  /** Phantom: the result element type, read only by the type system. */
  declare readonly __row: Proj;
  /** Phantom: `true` once `aggregate()` has made `having()` meaningful. */
  declare readonly __grouped: Grouped;

  constructor(
    readonly node: SelectNode,
    /** The source model, used to coerce rows on execution. */
    readonly source: ModelClass,
  ) {}

  private with(patch: Partial<SelectNode>): SelectBuilder<Full, Proj, Grouped> {
    return new SelectBuilder<Full, Proj, Grouped>(
      { ...this.node, ...patch },
      this.source,
    );
  }

  /**
   * Add a WHERE filter: the object form (keys typed) or an `and`/`or`/`not`.
   *
   * A second call narrows the first — both have to match.
   */
  where(input: WhereInput<Full> | Condition): SelectBuilder<Full, Proj, Grouped> {
    return this.with({
      where: narrow(this.node.where, input as Record<string, unknown>),
    });
  }

  /**
   * Filter by the result of the aggregation (`HAVING`).
   *
   * Only available on a grouped builder — `.having()` before `.aggregate()` is a
   * compile error, not invalid SQL at runtime. Keys are the aggregate aliases you
   * named plus the grouped columns; `WHERE` still filters rows *before* grouping,
   * which is a different question. A second call narrows the first.
   *
   * @param input The condition, keyed by alias or grouped column.
   * @returns A builder carrying the `HAVING` clause.
   *
   * @example
   * ```ts
   * select(Outbound)
   *   .where({ status: "queued" })
   *   .aggregate(["consumer"], { n: count() })
   *   .having({ n: { gt: 100 } });
   * // ... GROUP BY "consumer" HAVING COUNT(*) > $2
   * ```
   */
  having(
    this: SelectBuilder<Full, Proj, true>,
    input: WhereInput<Proj> | Condition,
  ): SelectBuilder<Full, Proj, true> {
    return new SelectBuilder<Full, Proj, true>(
      {
        ...this.node,
        having: narrow(this.node.having, input as Record<string, unknown>),
      },
      this.source,
    );
  }

  /** Emit `SELECT DISTINCT` — drop duplicate rows. */
  distinct(): SelectBuilder<Full, Proj, Grouped> {
    return this.with({ distinct: true });
  }

  /**
   * Group by columns and compute aggregates. The result row is the grouped
   * columns (typed from the model) plus one field per aggregate alias.
   *
   * @param groupBy The columns to group by (checked against the model). Pass `[]`
   *   for a whole-table aggregate.
   * @param spec A map of result alias → aggregate expression ({@link count},
   *   {@link sum}, {@link avg}, {@link min}, {@link max}, {@link firstOf}).
   * @returns A builder whose row is `Pick<Full, K> & { [alias]: aggResult }`.
   *
   * @example
   * ```ts
   * select(Order).aggregate(["status"], { n: count(), total: sum("amount") });
   * // rows: { status: string; n: number; total: number | null }[]
   * ```
   */
  aggregate<
    K extends keyof Full & string,
    S extends Record<string, Agg<unknown, string>>,
  >(
    groupBy: readonly K[],
    spec: S,
  ): SelectBuilder<
    Full,
    SimplifyProj<Pick<Full, K> & { [A in keyof S]: AggResult<S[A], Full> }>,
    true
  > {
    const aggregates: AggregateTerm[] = Object.entries(spec).map(([alias, agg]) => ({
      fn: agg.fn,
      column: agg.column,
      alias,
      ...(agg.condition ? { filter: agg.condition } : {}),
      ...(agg.order.length > 0 ? { orderBy: agg.order } : {}),
    }));
    return new SelectBuilder(
      { ...this.node, aggregates, groupBy },
      this.source,
    ) as unknown as SelectBuilder<
      Full,
      SimplifyProj<Pick<Full, K> & { [A in keyof S]: AggResult<S[A], Full> }>,
      true
    >;
  }

  /**
   * Order by a column of the model, or — on a grouped query — by an aggregate
   * alias. Unlike `HAVING`, every dialect accepts the output alias in `ORDER BY`,
   * so the alias is emitted as written.
   *
   * @param column A model column, or a projected alias.
   * @param direction `"asc"` (default) or `"desc"`.
   * @returns A builder carrying the ordering term.
   */
  /**
   * Project extra expressions alongside the columns, by alias.
   *
   * This is where a window function lands: unlike `aggregate()`, it does **not**
   * group — every row stays, with the computed value attached.
   *
   * @param map Alias → expression.
   * @returns A builder whose row type carries the aliases.
   *
   * @example
   * ```ts
   * select(Sale).compute({
   *   rank: over(rowNumber(), { partitionBy: ["region"], orderBy: [["total", "desc"]] }),
   * });
   * ```
   */
  compute<M extends Record<string, Expression<unknown>>>(
    map: M,
  ): SelectBuilder<
    Full,
    Simplify<Proj & { [K in keyof M]: ExpressionValue<M[K]> }>,
    Grouped
  > {
    const computed: Record<string, ExprNode> = { ...(this.node.computed ?? {}) };
    for (const [alias, expression] of Object.entries(map)) {
      computed[alias] = expression.node;
    }
    return this.with({ computed }) as unknown as SelectBuilder<
      Full,
      Simplify<Proj & { [K in keyof M]: ExpressionValue<M[K]> }>,
      Grouped
    >;
  }

  orderBy(
    column: (keyof Full & string) | (keyof Proj & string) | Expression,
    direction: SortDirection = "asc",
  ): SelectBuilder<Full, Proj, Grouped> {
    return this.with({
      orderBy: [
        ...this.node.orderBy,
        { column: typeof column === "string" ? column : column.node, direction },
      ],
    });
  }

  /** Limit the number of rows. */
  limit(n: number): SelectBuilder<Full, Proj, Grouped> {
    return this.with({ limit: n });
  }

  /** Skip the first `n` rows. */
  offset(n: number): SelectBuilder<Full, Proj, Grouped> {
    return this.with({ offset: n });
  }

  /**
   * Narrow this SELECT to a single column and mark it as a subquery, so it can be
   * the operand of `in` / `notIn`.
   *
   * The whole query — `where`, `orderBy`, `limit`, and a locking clause — is
   * embedded in the outer statement, which is what collapses the claim-a-batch
   * pattern into one round trip instead of selecting ids and sending them back.
   *
   * On a grouped query it is one of the grouped columns or an aggregate's alias; an
   * alias the subquery only filters or sorts by does not have to be projected.
   *
   * @param column The single column or alias to project.
   * @returns A subquery carrying that column's type.
   * @throws Error When the query is grouped and does not have that column.
   *
   * @example
   * ```ts
   * update(Outbound)
   *   .set({ status: "sending", attempts: sql.raw("attempts + 1") })
   *   .where({
   *     id: {
   *       in: select(Outbound)
   *         .where({ status: "queued" })
   *         .orderBy("nextAttemptAt")
   *         .limit(10)
   *         .forUpdate({ skipLocked: true })
   *         .asSubquery("id"),
   *     },
   *   })
   *   .returning();
   * ```
   */
  asSubquery<K extends keyof Full & string>(column: K): Subquery<Full[K]>;
  /** Narrow to one of the query's own aliases (`max("total")` as `top`). */
  asSubquery<K extends keyof Proj & string>(column: K): Subquery<Proj[K]>;
  asSubquery(column: string): Subquery<unknown> {
    const grouped = this.node.aggregates.length > 0 || this.node.groupBy.length > 0;
    if (grouped && !projectedKeys(this.node, this.source)?.includes(column)) {
      throw new Error(
        `asSubquery("${column}"): the query on "${this.node.table}" is grouped, and "${column}" is neither a grouped column nor one of its aggregates.`,
      );
    }
    return { node: { ...this.node, projection: [column] } };
  }

  /**
   * Lock the selected rows for update (`SELECT ... FOR UPDATE`), à la
   * SQLAlchemy's `with_for_update()`.
   *
   * `{ skipLocked: true }` is the job-queue claim: competing workers each take a
   * disjoint batch instead of blocking on — or worse, double-processing — the
   * same rows.
   *
   * PostgreSQL and MySQL 8.0+ only. SQLite has no row-level locking, and its
   * dialect throws rather than emitting a `SELECT` that silently locks nothing —
   * a lock that does not exist only fails under production concurrency.
   *
   * @param options `skipLocked` / `noWait` wait behavior, and `of` to restrict
   *   the lock to specific tables.
   * @returns A builder carrying the locking clause.
   * @throws Error When both `skipLocked` and `noWait` are set.
   *
   * @example
   * ```ts
   * const batch = await session.execute(
   *   select(Outbound)
   *     .where({ status: "queued" })
   *     .orderBy("nextAttemptAt")
   *     .limit(10)
   *     .forUpdate({ skipLocked: true }),
   * ).all();
   * ```
   */
  forUpdate(options?: LockOptions): SelectBuilder<Full, Proj, Grouped> {
    return this.with({ lock: buildLock("update", options) });
  }

  /**
   * Take a shared read lock on the selected rows (`SELECT ... FOR SHARE`), the
   * weaker counterpart of {@link SelectBuilder.forUpdate}.
   *
   * @param options `skipLocked` / `noWait` wait behavior, and `of` tables.
   * @returns A builder carrying the locking clause.
   * @throws Error When both `skipLocked` and `noWait` are set.
   */
  forShare(options?: LockOptions): SelectBuilder<Full, Proj, Grouped> {
    return this.with({ lock: buildLock("share", options) });
  }
}

/** Normalize {@link LockOptions} into the AST's {@link LockClause}. */
function buildLock(
  strength: LockClause["strength"],
  options: LockOptions | undefined,
): LockClause {
  if (options?.skipLocked && options?.noWait) {
    throw new Error("forUpdate/forShare accept skipLocked or noWait, not both.");
  }
  const wait: LockClause["wait"] = options?.skipLocked
    ? "skipLocked"
    : options?.noWait
      ? "noWait"
      : "block";
  return { strength, wait, of: options?.of ?? [] };
}

// --------------------------------------------------------------------------
// entrypoint
// --------------------------------------------------------------------------

/** Build a SELECT over every column of the model. */
export function select<C extends ModelClass>(
  model: C,
): SelectBuilder<InferModel<C>, InferModel<C>>;

/** Build a SELECT projecting only the given columns. */
export function select<C extends ModelClass, K extends keyof InferModel<C> & string>(
  model: C,
  columns: readonly K[],
): SelectBuilder<InferModel<C>, Pick<InferModel<C>, K>>;

export function select(
  model: ModelClass,
  columns?: readonly string[],
): SelectBuilder<unknown, unknown> {
  const base = aliasOf(model);
  return new SelectBuilder(
    {
      kind: "select",
      table: base ? base.tablename : model.tablename,
      alias: base ? model.tablename : undefined,
      columns: columns ?? "*",
      distinct: false,
      aggregates: [],
      groupBy: [],
      where: undefined,
      orderBy: [],
      limit: undefined,
      offset: undefined,
      names: columnNamesOf(model) ?? undefined,
      codecs: codecsOf(model) ?? undefined,
      kinds: kindsOf(model) ?? undefined,
    },
    model,
  );
}
