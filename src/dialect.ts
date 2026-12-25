/**
 * tempest-db-js — Phase 4a: dialect SQL compilation.
 *
 * Turns the dialect-neutral AST (`SelectNode`, `InsertNode`, `UpdateNode`,
 * `DeleteNode` from Phases 1-2) into `{ sql, params }`. This is the ONLY place
 * SQL is produced — always parameterized (`?` for SQLite, `$1` for PostgreSQL),
 * never string interpolation, so it is injection-safe by construction.
 *
 * It does NOT touch a database — execution is Phase 4b (`session.execute`).
 */

import { BoundedCache } from "./bounded-cache.js";
import {
  CalendarDate,
  type Ordering,
  dayComparison,
  isWithinDay,
  toCalendarDate,
} from "./calendar-date.js";
import {
  type ColumnScope,
  NO_SOURCES,
  type SourceColumns,
  type SourceMap,
  TableScope,
  assertOperand,
  withSource,
} from "./column-scope.js";
import {
  type CastType,
  type CondNode,
  type ExprNode,
  constantCondition,
  expressionFromNode,
  isExpression,
} from "./conditions.js";
import type { CteNode } from "./cte.js";
import type { TransactionOptions } from "./engine.js";
import { renderExcluded, renderPortableToken } from "./expressions.js";
import {
  type ColumnTypeKind,
  type NameMap,
  type SqlExpression,
  isSqlExpression,
  sql,
} from "./index.js";
import type { JoinNode } from "./join.js";
import { JsonValue } from "./json-value.js";
import type { DeleteNode, ExtraSource, InsertNode, UpdateNode } from "./mutations.js";
import { isDecimalText } from "./numbers.js";
import type { RowQuery } from "./projection.js";
import {
  type AggregateTerm,
  type LockClause,
  OPERATORS,
  type Operator,
  type SelectNode,
  isSubquery,
} from "./query.js";
import { escapeLike } from "./search.js";
import type { SetNode, SetOperator } from "./setops.js";
import {
  type DayRange,
  dayBound,
  dayOf,
  dayRange,
  daysOf,
  onDays,
  orderDays,
  sameDay,
} from "./sqlite-day.js";
import { orderInstant, sameInstant } from "./sqlite-instant.js";
import { jsonTexts } from "./sqlite-json.js";
import { markerFor } from "./storage-marks.js";
import type { Dialect } from "./url.js";

/** A compiled, parameterized statement ready to hand to a driver. */
export interface CompiledQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** Any compilable AST node. */
export type QueryNode =
  | SelectNode
  | InsertNode
  | UpdateNode
  | DeleteNode
  | JoinNode
  | SetNode;

const OPERATOR_SET: ReadonlySet<string> = new Set(OPERATORS);

/** Characters of INSERT text to keep: hundreds of statements, or a few bulk ones. */
const MAX_CACHED_TEMPLATES = 1_000_000;

/** Characters of quoted identifiers to keep: more names than a schema has. */
const MAX_CACHED_IDENTIFIERS = 200_000;

/** The largest value a 32-bit `INTEGER` holds. */
const MAX_INTEGER = 2_147_483_647;

/**
 * The score where there is no ranking. A bare `0` in `ORDER BY` is a **position** in
 * the projection, and an invalid one.
 */
const UNRANKED = "0 + 0";

/** A predicate every row passes, where the grammar does not let one be left out. */
const ALWAYS_TRUE = "1 = 1";

/** A predicate no row passes. */
const ALWAYS_FALSE = "1 = 0";

/**
 * The left-hand side of a comparison, and what the other side has to become.
 *
 * `render` is a function because one entry can produce several predicates
 * (`{ gte: 1, lt: 5 }`) or none that mentions it (`{ in: [] }`). When the left side
 * binds parameters of its own, rendering it once would leave a placeholder without a
 * value, or a value without a placeholder.
 */
interface LeftSide {
  /** Render the left side, binding whatever it carries. */
  render(): string;
  /** Convert a value into what the left side holds. */
  encode(value: unknown): unknown;
  /** The type of what it holds, when a comparison depends on it. */
  readonly kind: ColumnTypeKind | undefined;
  /** The column it is, or `undefined` when it is computed. */
  readonly column: string | undefined;
  /** How to name it in an error. */
  readonly subject: string;
}

/** The result aliases of a query, each with a way to render what it stands for. */
type AliasedExpressions = ReadonlyMap<string, () => string>;

/** The aliases of a query that has none, as most do. */
const NO_ALIASES: AliasedExpressions = new Map();

/** Operators whose operand is a list, a pair or a flag, never a built expression. */
const VALUE_ONLY_OPERATORS: ReadonlySet<string> = new Set([
  "in",
  "notIn",
  "between",
  "isNull",
]);

/** Aggregates whose result is one of the column's own values. */
const VALUE_AGGREGATES: ReadonlySet<string> = new Set(["min", "max", "first"]);

/** Functions that answer one of their arguments, so the type of any is that of all. */
const CHOICE_FUNCTIONS: ReadonlySet<string> = new Set([
  "coalesce",
  "ifnull",
  "nullif",
  "min",
  "max",
  "greatest",
  "least",
]);

/** Functions that answer a value of the type of their first argument. */
const SAME_TYPE_FUNCTIONS: ReadonlySet<string> = new Set([
  ...CHOICE_FUNCTIONS,
  "first",
  "abs",
  "round",
  "ceil",
  "ceiling",
  "floor",
  "lag",
  "lead",
  "first_value",
  "last_value",
  "nth_value",
]);

/** Functions that answer a decimal whatever they add up. */
const DECIMAL_FUNCTIONS: ReadonlySet<string> = new Set(["sum", "avg", "total"]);

/** The column type a cast gives, for the ones a comparison depends on. */
const CAST_KINDS: Partial<Record<CastType, ColumnTypeKind>> = {
  numeric: "numeric",
  date: "date",
  datetime: "datetime",
  timestamp: "datetime",
  timestamptz: "datetime",
  json: "json",
  jsonb: "json",
};

/**
 * The type a place in the statement has when only bound numbers feed it.
 *
 * @param nodes Every expression whose value can end up there.
 * @returns The narrowest type holding all of them, or `undefined` when one of them is
 *   something else, which either has a type of its own or is not a number.
 */
function numberType(nodes: readonly ExprNode[]): CastType | undefined {
  const values = nodes.map((node) => (node.kind === "value" ? node.value : node));
  const numbers = values.filter((value) => value !== null);
  const numeric = numbers.every(
    (value) => typeof value === "number" || typeof value === "bigint",
  );
  if (numbers.length === 0 || !numeric) return undefined;
  if (numbers.some((value) => !Number.isInteger(Number(value)))) return "real";
  const wide = numbers.some((value) => Math.abs(Number(value)) > MAX_INTEGER);
  return wide ? "bigint" : "integer";
}

/**
 * Convert an operand into what the left side of its comparison holds.
 *
 * @param left The left-hand side.
 * @param operand The operand as written.
 * @returns The value to bind, or the expression as it is.
 * @throws Error When it is not something a column can be compared with.
 */
function storedOperand(left: LeftSide, operand: unknown): unknown {
  if (isRendered(operand)) return operand;
  const stored = operand === undefined ? undefined : left.encode(operand);
  assertOperand(left, stored);
  return stored;
}

/** Whether a column of this type holds a moment. */
function isInstant(kind: ColumnTypeKind | undefined): boolean {
  return kind === "datetime" || kind === "timestamp";
}

/**
 * Every value that is the same as an operand, for a column of some type.
 *
 * @param kind The type of the column.
 * @param value The operand, in stored representation.
 * @param texts Whether the database holds the type as text, in more than one form.
 * @returns The values to look for.
 */
function sameValue(
  kind: ColumnTypeKind | undefined,
  value: unknown,
  texts: boolean,
): readonly unknown[] {
  if (kind === "date") {
    if (value instanceof CalendarDate) return [new CalendarDate(value.toDay())];
    const isNow = isSqlExpression(value) && value.expression === "now";
    return [isNow ? sql.currentDate() : value];
  }
  if (texts && value instanceof JsonValue) return jsonTexts(value);
  return texts && isInstant(kind) ? sameInstant(value) : [value];
}

/** The symbols of the operators that order. */
const ORDERINGS = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

/** A comparison of two expressions. */
type CompareNode = Extract<CondNode, { kind: "compare" }>;

/** The left side of a comparison, when it is a column. */
class ColumnSide implements LeftSide {
  readonly kind: ColumnTypeKind | undefined;

  constructor(
    readonly column: string,
    private readonly scope: ColumnScope,
  ) {
    this.kind = scope.kind(column);
  }

  get subject(): string {
    return JSON.stringify(this.column);
  }

  render(): string {
    return this.scope.id(this.column);
  }

  encode(value: unknown): unknown {
    return this.scope.encode(this.column, value);
  }
}

/** What an operator becomes when its sides change places. */
const SWAPPED: Readonly<Record<string, Operator>> = {
  eq: "eq",
  ne: "ne",
  ieq: "ieq",
  gt: "lt",
  gte: "lte",
  lt: "gt",
  lte: "gte",
  overlaps: "overlaps",
  contains: "containedBy",
  containedBy: "contains",
};

/**
 * Put a bare value on the right of a comparison, when it was written on the left.
 *
 * The left side is what says how the value beside it is stored, so `val(x).lt(col)`
 * and `col.gt(x)` have to be the same comparison.
 */
function columnFirst(node: CompareNode): CompareNode {
  const { left, op, right } = node;
  const swapped = SWAPPED[op];
  const isSwap = left.kind === "value" && right.kind !== "value";
  if (!isSwap || !swapped || isRendered(left.value)) return node;
  return { kind: "compare", left: right, op: swapped, right: left };
}

/**
 * The scope of a `HAVING`, where a name may be a result alias of the query.
 *
 * PostgreSQL has no output alias there, so an alias is written as what it stands for.
 * `min`, `max` and the first value of a column answer one of the column's own values,
 * so their operand is converted like the column's; a count, a sum or an average is a
 * number the database made.
 */
class HavingScope implements ColumnScope {
  readonly names: NameMap | undefined;
  readonly sources: SourceMap;

  /**
   * @param node The select AST.
   * @param scope The scope of its other clauses.
   * @param aliases Its aggregates and computed expressions.
   */
  constructor(
    private readonly node: SelectNode,
    private readonly scope: ColumnScope,
    private readonly aliases: AliasedExpressions,
  ) {
    this.names = scope.names;
    this.sources = scope.sources;
  }

  id(ref: string): string {
    return this.aliases.get(ref)?.() ?? this.scope.id(ref);
  }

  kind(ref: string): ColumnTypeKind | undefined {
    if (!this.aliases.has(ref)) return this.scope.kind(ref);
    const term = this.term(ref);
    if (term) return aggregateKind(term, this.scope);
    const computed = this.node.computed?.[ref];
    return computed && kindOf(computed, this.scope);
  }

  encode(ref: string, value: unknown): unknown {
    if (!this.aliases.has(ref)) return this.scope.encode(ref, value);
    const term = this.term(ref);
    const isValue = term !== undefined && VALUE_AGGREGATES.has(term.fn);
    return isValue && typeof term.column === "string"
      ? this.scope.encode(term.column, value)
      : markAs(this.kind(ref), value);
  }

  /** The aggregate an alias stands for. */
  private term(alias: string): AggregateTerm | undefined {
    return this.node.aggregates.filter((term) => term.alias === alias).at(-1);
  }
}

/** Mark a value as one of a type, when the driver could not tell. */
function markAs(kind: ColumnTypeKind | undefined, value: unknown): unknown {
  return kind ? (markerFor({ kind, meta: {} })?.(value) ?? value) : value;
}

/** The type an aggregate answers, when a comparison depends on it. */
function aggregateKind(
  term: AggregateTerm,
  scope: ColumnScope,
): ColumnTypeKind | undefined {
  if (DECIMAL_FUNCTIONS.has(term.fn)) return "numeric";
  if (!VALUE_AGGREGATES.has(term.fn)) return undefined;
  return typeof term.column === "string"
    ? scope.kind(term.column)
    : kindOf(term.column, scope);
}

/** The type of the first expression that has one. */
function firstKind(
  nodes: readonly ExprNode[],
  scope: ColumnScope,
): ColumnTypeKind | undefined {
  for (const node of nodes) {
    const kind = kindOf(node, scope);
    if (kind) return kind;
  }
  return undefined;
}

/** The expressions a computed one answers one of; none when it answers its own. */
function choicesOf(node: ExprNode): readonly ExprNode[] {
  if (node.kind === "case") {
    const results = node.branches.map((branch) => branch.result);
    return node.fallback ? [...results, node.fallback] : results;
  }
  const chooses = node.kind === "fn" && CHOICE_FUNCTIONS.has(node.name.toLowerCase());
  return chooses ? node.args : [];
}

/**
 * Write the moments a computed day may answer as the days they fall on.
 *
 * `coalesce(day, $1)` answers a `date` only while each choice is one: sent as a
 * timestamp, a moment turns the whole expression into a timestamp, and a day into
 * midnight of the session's zone.
 *
 * @param node The expression.
 * @param scope Resolves the columns it mentions.
 * @returns The same expression, or a copy whose moments are days.
 */
function withDays<T extends ExprNode>(node: T, scope: ColumnScope): T {
  const choices = choicesOf(node);
  const isMoment = (choice: ExprNode): boolean =>
    choice.kind === "value" && choice.value instanceof Date;
  if (!choices.some(isMoment)) return node;
  const kinds = choices.flatMap((choice) => kindOf(choice, scope) ?? []);
  if (kinds.length === 0 || kinds.some((kind) => kind !== "date")) return node;
  const asDay = (choice: ExprNode): ExprNode =>
    choice.kind === "value"
      ? { kind: "value", value: toCalendarDate(choice.value) }
      : choice;
  if (node.kind === "fn") return { ...node, args: node.args.map(asDay) };
  if (node.kind !== "case") return node;
  return {
    ...node,
    branches: node.branches.map((branch) => ({
      ...branch,
      result: asDay(branch.result),
    })),
    fallback: node.fallback && asDay(node.fallback),
  };
}

/**
 * The type of what an expression answers, when a comparison depends on it.
 *
 * The database knows the type of a column. Of something computed from one, SQLite
 * knows nothing, and the drivers send the value beside it by its JavaScript type.
 *
 * @param node The expression.
 * @param scope Resolves the columns it mentions.
 * @returns The type, or `undefined` when it is not known or makes no difference.
 */
function kindOf(node: ExprNode, scope: ColumnScope): ColumnTypeKind | undefined {
  switch (node.kind) {
    case "column":
      return scope.kind(node.name);
    case "fn": {
      const name = node.name.toLowerCase();
      if (DECIMAL_FUNCTIONS.has(name)) return "numeric";
      if (CHOICE_FUNCTIONS.has(name)) return firstKind(choicesOf(node), scope);
      const [first] = node.args;
      return first && SAME_TYPE_FUNCTIONS.has(name) ? kindOf(first, scope) : undefined;
    }
    case "case":
      return firstKind(choicesOf(node), scope);
    case "cast":
      return CAST_KINDS[node.to];
    case "window":
      return kindOf(node.fn, scope);
    case "scalar":
      return projectedKind(node.select as SelectNode);
    default:
      return undefined;
  }
}

/** The type of the one column a subquery projects, when a comparison depends on it. */
function projectedKind(node: SelectNode): ColumnTypeKind | undefined {
  const scope = new TableScope(String, node, NO_SOURCES);
  const named = node.projection?.[0];
  const term = node.aggregates.find(
    ({ alias }) => named === undefined || alias === named,
  );
  if (term) return aggregateKind(term, scope);
  const computed = Object.entries(node.computed ?? {}).find(
    ([alias]) => named === undefined || alias === named,
  );
  if (computed) return kindOf(computed[1], scope);
  const plain = named ?? (node.columns === "*" ? undefined : node.columns[0]);
  return plain === undefined ? undefined : scope.kind(plain);
}

/** The tables a join puts in reach, by alias. */
function joinSources(node: JoinNode): SourceMap {
  let sources = NO_SOURCES;
  for (const { alias } of [node.base, ...node.joins]) {
    sources = withSource(sources, alias, {
      names: node.names?.[alias],
      codecs: node.codecs?.[alias],
      kinds: node.kinds?.[alias],
    });
  }
  return sources;
}

/** The value of a `val()`, or the operand as given. */
function unwrapValue(operand: unknown): unknown {
  return isExpression(operand) && operand.node.kind === "value"
    ? operand.node.value
    : operand;
}

/** True when a where-value is an operator object rather than a bare value. */
export function isOperatorObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof Uint8Array
  ) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => OPERATOR_SET.has(k));
}

/**
 * Refuse a write whose `where` was given and restricts nothing.
 *
 * `.where()` is what makes a builder executable, on the promise that it names some
 * rows. A filter built at runtime can come out empty, and the statement would then
 * reach the whole table — the accident the guard exists for.
 *
 * @param verb The statement, for the message.
 * @param node The write.
 * @param where The compiled predicate.
 * @throws Error When every row would be written without the caller having said so.
 */
function assertRestricted(
  verb: "UPDATE" | "DELETE",
  node: UpdateNode | DeleteNode,
  where: string,
): void {
  if (where || !node.where || node.unguarded) return;
  throw new Error(
    `${verb} on "${node.table}": the where() given matches every row, because its condition is empty. Call .unguarded() if writing the whole table is what you mean.`,
  );
}

/**
 * Collects bound parameters and renders placeholders in dialect style. Exposed
 * because dialect subclasses receive it when overriding clause rendering.
 */
export class Params {
  readonly values: unknown[] = [];

  constructor(private readonly placeholder: (index: number) => string) {}

  /**
   * Take a value and give back the text standing for it.
   *
   * @param value The value to bind.
   * @returns The placeholder.
   * @throws Error When the value is `undefined`: drivers bind it as `NULL`, so a
   *   variable that was never set would change what the statement does.
   */
  bind(value: unknown): string {
    if (value === undefined) {
      throw new Error("undefined cannot be bound to a statement; use null for NULL.");
    }
    this.values.push(value);
    return this.placeholder(this.values.length);
  }
}

/**
 * A {@link Params} that inlines values instead of binding them.
 *
 * Schema SQL — a `CHECK` clause, a partial index's predicate — has nowhere to
 * bind a parameter, so the value has to be written into the statement. Quoting
 * follows the same rules a literal `DEFAULT` uses.
 */
export class LiteralParams extends Params {
  constructor() {
    super(() => "");
  }

  override bind(value: unknown): string {
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    if (value instanceof Date) return `'${value.toISOString()}'`;
    return `'${String(value).replace(/'/g, "''")}'`;
  }
}

/**
 * The column list of an INSERT: the union of every row's keys, in first-seen
 * order.
 *
 * Taking only the first row's keys silently drops a value that a later row
 * supplies — the column is never named, so the value has nowhere to go. That was
 * unreachable while every row had to carry every key, and became reachable the
 * moment nullable columns turned optional on insert.
 *
 * @param rows The rows being inserted.
 * @returns Every column named by at least one row.
 */
function insertColumns(rows: readonly Record<string, unknown>[]): string[] {
  const [only] = rows;
  if (rows.length === 1 && only) return Object.keys(only);
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push(key);
    }
  }
  return columns;
}

/**
 * Whether a written value goes into the statement text instead of a parameter.
 *
 * @param value One value of an insert row or of a conflict patch.
 * @returns True for a `sql.*` fragment and for a built expression such as `col()`.
 */
function isRendered(value: unknown): boolean {
  return isSqlExpression(value) || isExpression(value);
}

/** True when any value written by an INSERT is a SQL expression, not a literal. */
function insertHasExpression(node: InsertNode): boolean {
  for (const row of node.values) {
    for (const key of Object.keys(row)) {
      if (isRendered(row[key])) return true;
    }
  }
  const update = node.onConflict?.update;
  if (update && update !== "nothing") {
    for (const value of Object.values(update)) {
      if (isRendered(value)) return true;
    }
  }
  return false;
}

/**
 * Base SQL compiler shared by every dialect. Subclasses customize only what
 * actually differs between databases (placeholder syntax, `ILIKE` support).
 */
export abstract class BaseDialect {
  abstract readonly name: Dialect;

  /**
   * INSERT SQL templates keyed by structure (see {@link insertTemplate}). Shared
   * across dialect instances — the key namespaces by dialect name, and the
   * placeholder text is dialect-specific but structure-determined.
   */
  private static readonly insertTemplates = new BoundedCache(MAX_CACHED_TEMPLATES);

  /** Quoted-identifier cache (see {@link quoteId}). Shared across dialects. */
  private static readonly quotedIds = new BoundedCache(MAX_CACHED_IDENTIFIERS);

  /** {@link quoteId}, as a function to hand over. */
  private readonly quote = (name: string): string => this.quoteId(name);

  /** Render the n-th (1-based) placeholder. */
  protected abstract placeholder(index: number): string;

  /**
   * Whether the database has no type of its own for a day, an instant, a JSON value
   * and a decimal parameter, and compares what it was given as it was given.
   */
  protected readonly storesText: boolean = false;

  /**
   * Render a `LIKE`, with `\` escaping a wildcard in the pattern.
   *
   * That is what `escapeLike` writes, and what PostgreSQL and MySQL assume. SQLite
   * has no escape character until one is declared, and overrides this to declare it.
   *
   * @param column The rendered left side.
   * @param pattern The rendered pattern.
   * @returns The rendered comparison.
   */
  protected like(column: string, pattern: string): string {
    return `${column} LIKE ${pattern}`;
  }

  /** Render a case-insensitive LIKE for the active dialect. */
  protected abstract ilike(column: string, param: string): string;

  /**
   * Render a case-insensitive LIKE whose pattern this package wrote, escaped.
   *
   * @param column The rendered column.
   * @param param The bound pattern.
   * @returns The rendered comparison.
   */
  protected ilikeEscaped(column: string, param: string): string {
    return `${this.ilike(column, param)} ESCAPE '\\'`;
  }

  /**
   * Validate a subquery operand before it is rendered, for dialects that restrict
   * what an `IN (SELECT ...)` may contain. The default accepts everything.
   *
   * @param _node The subquery's AST.
   * @throws Error When the dialect cannot execute this subquery.
   */
  protected checkSubquery(_node: SelectNode): void {}

  /**
   * The SQL operator for an array containment/overlap test.
   *
   * Only PostgreSQL has native arrays; the other dialects throw rather than
   * emitting an operator that means something else there.
   *
   * @param op The array operator name.
   * @returns The SQL operator text.
   * @throws Error On a dialect without native array support.
   */
  protected arrayOperator(op: "contains" | "containedBy" | "overlaps"): string {
    throw new Error(
      `The "${op}" operator needs native array support, which ${this.name} does not have.`,
    );
  }

  /**
   * Quote an identifier (column/table) for the active dialect.
   *
   * Memoized: identifiers form a small, stable set (column/table names), but this
   * runs for every identifier on every compile. Caching the quoted form removes a
   * regex-replace + string allocation from the hot path. The standard double-quote
   * form is identical across both dialects, so one shared cache is correct.
   */
  protected quoteId(name: string): string {
    const cached = BaseDialect.quotedIds.get(name);
    if (cached !== undefined) return cached;
    const quoted = `"${name.replace(/"/g, '""')}"`;
    BaseDialect.quotedIds.set(name, quoted);
    return quoted;
  }

  /** Compile any node to `{ sql, params }`. */
  compile(node: QueryNode): CompiledQuery {
    const params = new Params((i) => this.placeholder(i));
    let sql: string;
    switch (node.kind) {
      case "select":
        sql = this.compileSelect(node, params);
        break;
      case "insert":
        sql = this.compileInsert(node, params);
        break;
      case "update":
        sql = this.compileUpdate(node, params);
        break;
      case "delete":
        sql = this.compileDelete(node, params);
        break;
      case "join_select":
        sql = this.compileJoin(node, params);
        break;
      case "set_op":
        sql = this.compileSetOp(node, params);
        break;
    }
    return { sql, params: params.values };
  }

  /**
   * Render a condition as schema SQL, with values inlined.
   *
   * Same compiler as a `WHERE`, different parameter strategy — so a `CHECK` and
   * the query language cannot drift apart in what they mean.
   *
   * @param node The condition.
   * @param params A {@link LiteralParams}.
   * @returns The rendered predicate.
   */
  renderConditionLiteral(node: CondNode, params: Params): string {
    return this.compileCondition(node, params, this.scope({}, NO_SOURCES)) || ALWAYS_TRUE;
  }

  /**
   * Render the `WITH` clause of a statement.
   *
   * `RECURSIVE` is a property of the **clause**, not of an entry: one recursive
   * entry makes the whole `WITH` recursive, which is what the SQL standard says
   * and what PostgreSQL and SQLite both implement.
   *
   * @param entries The `WITH` entries, if any.
   * @param params The parameter collector.
   * @returns The clause with a trailing space, or an empty string.
   */
  protected compileWith(entries: readonly CteNode[] | undefined, params: Params): string {
    if (!entries || entries.length === 0) return "";
    const recursive = entries.some((entry) => entry.recursive) ? "RECURSIVE " : "";
    const rendered = entries.map((entry) => {
      const hint =
        entry.materialized === null
          ? ""
          : entry.materialized
            ? " MATERIALIZED"
            : " NOT MATERIALIZED";
      const columns = entry.columns
        ? ` (${entry.columns.map((name) => this.quoteId(name)).join(", ")})`
        : "";
      return `${this.quoteId(entry.name)}${columns} AS${hint} (${this.compileRows(entry.body, params)})`;
    });
    return `WITH ${recursive}${rendered.join(", ")} `;
  }

  /** Compile a query that yields rows, whichever builder it came from. */
  private compileRows(node: RowQuery, params: Params): string {
    if (node.kind === "join_select") return this.compileJoin(node, params);
    if (node.kind === "set_op") return this.compileSetOp(node, params);
    return this.compileSelect(node, params);
  }

  /**
   * The `EXPLAIN` prefix for this dialect.
   *
   * @param analyze Whether to measure by actually running the statement.
   * @returns The prefix to put in front of the statement.
   * @throws Error When the dialect cannot do what was asked.
   */
  explainPrefix(analyze: boolean): string {
    return analyze ? "EXPLAIN (FORMAT JSON, ANALYZE)" : "EXPLAIN (FORMAT JSON)";
  }

  /**
   * The SQL keyword for a set operation.
   *
   * @param op The operator.
   * @returns The keyword.
   * @throws Error On a dialect that does not implement it.
   */
  protected setOperator(op: SetOperator): string {
    switch (op) {
      case "union":
        return "UNION";
      case "unionAll":
        return "UNION ALL";
      case "intersect":
        return "INTERSECT";
      case "except":
        return "EXCEPT";
    }
  }

  /**
   * Compile a set operation.
   *
   * A branch carrying its own `ORDER BY`/`LIMIT`/`OFFSET` is set apart: otherwise
   * those clauses bind to the **combined** result, which is a different query and a
   * classic source of silently wrong output.
   *
   * @param node The set-operation node.
   * @param params The parameter collector.
   * @returns The rendered statement.
   */
  protected compileSetOp(node: SetNode, params: Params): string {
    const keyword = ` ${this.setOperator(node.op)} `;
    const withClause = this.compileWith(node.with, params);
    const branches = node.branches.map((branch) => {
      const sql = this.compileRows(branch, params);
      const scoped =
        branch.orderBy.length > 0 ||
        branch.limit !== undefined ||
        branch.offset !== undefined;
      return scoped ? this.scopedBranch(sql) : sql;
    });
    let sql = `${withClause}${branches.join(keyword)}`;
    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map((t) => {
          const id =
            typeof t.column === "string"
              ? this.columnId(t.column, node.names)
              : this.renderExpr(t.column, params, this.scope(node, NO_SOURCES));
          return `${id} ${t.direction === "desc" ? "DESC" : "ASC"}`;
        })
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    sql += this.renderPage(node, params);
    return sql;
  }

  /**
   * Set a branch apart from the clauses of the combined result.
   *
   * @param branch The rendered branch.
   * @returns The branch, in the form this dialect accepts next to a set operator.
   */
  protected scopedBranch(branch: string): string {
    return `(${branch})`;
  }

  /**
   * Render the clauses that cut a result to a page.
   *
   * @param node The statement carrying them.
   * @param params The parameter collector.
   * @returns The clauses with a leading space each, or an empty string.
   */
  protected renderPage(
    node: { readonly limit: number | undefined; readonly offset: number | undefined },
    params: Params,
  ): string {
    const limit = node.limit === undefined ? "" : ` LIMIT ${params.bind(node.limit)}`;
    const offset = node.offset === undefined ? "" : ` OFFSET ${params.bind(node.offset)}`;
    return `${limit}${offset}`;
  }

  /** Build the scope of a clause, quoting identifiers the way this dialect does. */
  private scope(own: SourceColumns, sources: SourceMap, qualifier?: string): ColumnScope {
    return new TableScope(this.quote, own, sources, qualifier);
  }

  /**
   * Quote a column identifier, translating the model property name to the real
   * database column name first.
   *
   * `names` is `undefined` for a model that renames nothing — the overwhelmingly
   * common case — so this stays a single lookup plus the memoized quote.
   *
   * @param prop The model property name as written in the builder.
   * @param names The node's property → column map, if any.
   * @returns The quoted database identifier.
   */
  protected columnId(prop: string, names: NameMap | undefined): string {
    return this.quoteId(names?.[prop] ?? prop);
  }

  /**
   * Render a {@link SqlExpression} inline, binding the parameters it carries.
   *
   * This is what keeps `set({ attempts: sql.raw("attempts + 1") })` an expression
   * instead of a bound object: the fragment goes into the statement text, and
   * only a `sql.expr` template's interpolations become parameters.
   *
   * An interpolation that is itself an expression — `sql.expr`${col("hits")} + 1`` —
   * is rendered too: bound, it would reach the database as the text of an object.
   *
   * @param expr The branded expression.
   * @param params The parameter collector for the statement being compiled.
   * @param scope Resolves the columns, for `sql.excluded` and for an interpolated
   *   reference.
   * @returns The SQL text of the expression.
   */
  protected renderExpression(
    expr: SqlExpression,
    params: Params,
    scope: ColumnScope,
  ): string {
    const token = expr.expression;
    if (typeof token === "string") return renderPortableToken(token, this.name);
    if ("raw" in token) return token.raw;
    if ("excluded" in token) {
      const name = scope.names?.[token.excluded] ?? token.excluded;
      return renderExcluded(this.quoteId(name), name, this.name);
    }
    const parts = token.parts;
    let sql = parts[0] ?? "";
    for (let i = 1; i < parts.length; i++) {
      sql += `${this.renderValue(expr.params[i - 1], params, scope)}${parts[i]}`;
    }
    return sql;
  }

  /**
   * Render a value where SQL takes one: an expression inline, anything else as a
   * parameter.
   *
   * @param value The value, already in stored representation when it is a literal.
   * @param params The parameter collector.
   * @param scope Resolves the columns an expression mentions.
   * @returns The SQL text.
   */
  protected renderValue(value: unknown, params: Params, scope: ColumnScope): string {
    if (isSqlExpression(value)) return this.renderExpression(value, params, scope);
    if (isExpression(value)) return this.renderExpr(value.node, params, scope);
    return params.bind(value);
  }

  /**
   * The statements that open a transaction with the requested characteristics.
   *
   * Returned as a list because the dialects disagree on shape: PostgreSQL takes
   * everything on the `BEGIN` itself, MySQL needs a separate `SET TRANSACTION`
   * before it, and SQLite has no syntax at all.
   *
   * @param options The requested isolation level and read-only flag.
   * @returns The statements to run, in order.
   * @throws Error When the dialect cannot honor what was asked.
   */
  beginStatements(options?: TransactionOptions): string[] {
    const parts = ["BEGIN"];
    if (options?.isolation)
      parts.push(`ISOLATION LEVEL ${options.isolation.toUpperCase()}`);
    if (options?.readOnly) parts.push("READ ONLY");
    return [parts.join(" ")];
  }

  /**
   * Render a row-level locking clause (`FOR UPDATE ...`).
   *
   * Standard on PostgreSQL and MySQL 8.0+; SQLite overrides it to throw.
   *
   * @param lock The locking clause from the node.
   * @returns The SQL text, leading space included.
   */
  protected renderLock(lock: LockClause): string {
    const strength = lock.strength === "update" ? "FOR UPDATE" : "FOR SHARE";
    const of =
      lock.of.length > 0 ? ` OF ${lock.of.map((t) => this.quoteId(t)).join(", ")}` : "";
    const wait =
      lock.wait === "skipLocked"
        ? " SKIP LOCKED"
        : lock.wait === "noWait"
          ? " NOWAIT"
          : "";
    return ` ${strength}${of}${wait}`;
  }

  // ---- statements -------------------------------------------------------

  /**
   * Compile a SELECT.
   *
   * Two alias rules differ between clauses and are handled here: PostgreSQL does
   * NOT accept a `SELECT` alias in `HAVING`, so an aggregate key is re-emitted as
   * its expression (`COUNT(*) > $1`), a form every dialect accepts; `ORDER BY`,
   * by contrast, accepts the output alias everywhere, so it is emitted as
   * written.
   *
   * The `WITH` clause is compiled before the projection because it comes first in
   * the text: with positional `?` placeholders, a parameter in the projection
   * bound ahead of the ones inside the CTE would swap places with them.
   *
   * @param node The select AST.
   * @param params The parameter collector.
   * @param outer The tables of the enclosing statement, for a correlated subquery.
   * @returns The SQL text.
   */
  private compileSelect(
    node: SelectNode,
    params: Params,
    outer: SourceMap = NO_SOURCES,
  ): string {
    const scope = this.scope(node, withSource(outer, node.alias ?? node.table, node));
    const withClause = this.compileWith(node.with, params);
    const aliases = this.aliasedExpressions(node, params, scope);
    const cols = this.compileProjection(node, scope, aliases);
    const from = node.alias
      ? `${this.quoteId(node.table)} AS ${this.quoteId(node.alias)}`
      : this.quoteId(node.table);
    let sql = `${withClause}SELECT ${node.distinct ? "DISTINCT " : ""}${cols} FROM ${from}`;

    const where = this.compileCondition(node.where, params, scope);
    if (where) sql += ` WHERE ${where}`;

    if (node.groupBy.length > 0) {
      sql += ` GROUP BY ${node.groupBy.map((c) => scope.id(c)).join(", ")}`;
    }

    if (node.having) {
      const groups = new HavingScope(node, scope, aliases);
      const having = this.compileCondition(node.having, params, groups);
      if (having) sql += ` HAVING ${having}`;
    }

    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map((t) => {
          const id =
            typeof t.column !== "string"
              ? this.renderExpr(t.column, params, scope)
              : (this.orderedAlias(node, t.column, aliases) ?? scope.id(t.column));
          return `${id} ${t.direction === "desc" ? "DESC" : "ASC"}`;
        })
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    sql += this.renderPage(node, params);
    if (node.lock) {
      if (node.distinct || node.groupBy.length > 0 || node.aggregates.length > 0) {
        throw new Error(
          "FOR UPDATE / FOR SHARE cannot be combined with DISTINCT or an aggregate query — lock the underlying rows in a separate SELECT.",
        );
      }
      sql += this.renderLock(node.lock);
    }
    return sql;
  }

  /**
   * Render what a SELECT projects.
   *
   * Each entry is rendered in the order it is written, so the parameters an
   * expression binds sit where the text has them.
   *
   * @param node The select AST.
   * @param scope Resolves the columns.
   * @param aliases The aggregates and computed expressions.
   * @returns The comma-separated list.
   */
  private compileProjection(
    node: SelectNode,
    scope: ColumnScope,
    aliases: AliasedExpressions,
  ): string {
    const aliased = (alias: string): string =>
      `${aliases.get(alias)?.()} AS ${this.quoteId(alias)}`;
    if (node.projection) {
      return node.projection
        .map((key) => (aliases.has(key) ? aliased(key) : scope.id(key)))
        .join(", ");
    }
    const grouped = node.aggregates.length > 0 || node.groupBy.length > 0;
    const plain = grouped ? node.groupBy : node.columns;
    const columns = plain === "*" ? ["*"] : plain.map((column) => scope.id(column));
    const terms = [...columns, ...[...aliases.keys()].map(aliased)];
    if (terms.length === 0) {
      throw new Error(
        `SELECT from "${node.table}" projects nothing: name a column, or add an expression with compute().`,
      );
    }
    return terms.join(", ");
  }

  /**
   * Render an alias in `ORDER BY`.
   *
   * Every dialect accepts an output alias there, as long as it is in the output. A
   * subquery narrowed to one column leaves the others out, and sorting by one of
   * them takes the expression it stood for.
   *
   * @param node The select AST.
   * @param name The name in the `ORDER BY` term.
   * @param aliases The aggregates and computed expressions.
   * @returns The SQL text, or `undefined` when the name is not an alias.
   */
  private orderedAlias(
    node: SelectNode,
    name: string,
    aliases: AliasedExpressions,
  ): string | undefined {
    const projected = !node.projection || node.projection.includes(name);
    if (projected && aliases.has(name)) return this.quoteId(name);
    return aliases.get(name)?.();
  }

  /**
   * The aliases a SELECT adds to its columns, each with a way to render it.
   *
   * @param node The select AST.
   * @param params The parameter collector.
   * @param scope Resolves the columns the expressions mention.
   * @returns The aggregates and the computed expressions, in projection order.
   */
  private aliasedExpressions(
    node: SelectNode,
    params: Params,
    scope: ColumnScope,
  ): AliasedExpressions {
    if (node.aggregates.length === 0 && !node.computed) return NO_ALIASES;
    const aliases = new Map<string, () => string>();
    for (const agg of node.aggregates) {
      aliases.set(agg.alias, () => this.renderAggregate(agg, params, scope));
    }
    for (const [alias, expr] of Object.entries(node.computed ?? {})) {
      const type = numberType([expr]);
      aliases.set(alias, () => this.renderResult(expr, type, params, scope));
    }
    return aliases;
  }

  /**
   * Compile an INSERT.
   *
   * Takes the cached fast path only when the statement text is a pure function of
   * its structure. A SQL expression among the values, or a conflict predicate,
   * makes the text depend on the values themselves — those compile uncached, in
   * SQL order, so placeholder positions stay correct.
   */
  private compileInsert(node: InsertNode, params: Params): string {
    if (node.fromSelect) return this.compileInsertSelect(node, node.fromSelect, params);
    if (node.values.length === 0) {
      throw new Error(
        `INSERT into "${node.table}" has no row: values() needs at least one.`,
      );
    }
    const columns = insertColumns(node.values);
    if (columns.length === 0) {
      const rows = this.defaultRows(node);
      const conflict = this.compileConflict(node, params);
      const returning = this.compileReturning(node.returning, node.names);
      return `INSERT INTO ${this.quoteId(node.table)} ${rows}${conflict}${returning}`;
    }
    const conflict = node.onConflict;
    const cacheable =
      conflict?.targetWhere === undefined &&
      conflict?.updateWhere === undefined &&
      !insertHasExpression(node);
    if (!cacheable) return this.compileInsertDirect(node, columns, params);

    // Bind every value in row-major, column order. The SQL text is independent of
    // the values (a null becomes a placeholder like any other), so it depends only
    // on the structure — which lets us cache the template below.
    for (const row of node.values) {
      for (const c of columns) params.bind((row as Record<string, unknown>)[c] ?? null);
    }
    // ON CONFLICT DO UPDATE binds its SET values after the row values, in key order.
    const conflictCols =
      conflict && conflict.update !== "nothing" ? Object.keys(conflict.update) : [];
    for (const c of conflictCols) {
      params.bind((conflict?.update as Record<string, unknown>)[c]);
    }
    return this.insertTemplate(node, columns, conflictCols, params);
  }

  /**
   * Compile an `INSERT ... SELECT`.
   *
   * @param node The insert node.
   * @param source The target columns and the query that fills them.
   * @param params The parameter collector.
   * @returns The SQL text.
   */
  private compileInsertSelect(
    node: InsertNode,
    source: NonNullable<InsertNode["fromSelect"]>,
    params: Params,
  ): string {
    const target = source.columns.map((c) => this.columnId(c, node.names)).join(", ");
    const rows = this.compileRows(source.select as RowQuery, params);
    const written = node.onConflict ? this.rowsWithConflict(rows) : rows;
    const conflict = this.compileConflict(node, params);
    const returning = this.compileReturning(node.returning, node.names);
    return `INSERT INTO ${this.quoteId(node.table)} (${target}) ${written}${conflict}${returning}`;
  }

  /**
   * Shape the query of an `INSERT ... SELECT` that an `ON CONFLICT` follows.
   *
   * @param query The rendered query.
   * @returns The query as this dialect can parse it there.
   */
  protected rowsWithConflict(query: string): string {
    return query;
  }

  /**
   * Render the rows of an insert that names no column: every value is a default.
   *
   * @param node The insert node.
   * @returns What follows the table name.
   * @throws Error When there is more than one row, which has no standard form.
   */
  protected defaultRows(node: InsertNode): string {
    if (node.values.length > 1) {
      throw new Error(
        `INSERT into "${node.table}" got ${node.values.length} rows with no column. A row of defaults can only be inserted one at a time.`,
      );
    }
    return "DEFAULT VALUES";
  }

  /**
   * Compile an INSERT without the template cache, rendering clauses in statement
   * order so every parameter is bound at the position it appears.
   *
   * @param node The insert node.
   * @param columns The column keys shared by every row.
   * @param params The parameter collector.
   * @returns The SQL text.
   */
  private compileInsertDirect(
    node: InsertNode,
    columns: readonly string[],
    params: Params,
  ): string {
    const names = node.names;
    const scope = this.scope(node, NO_SOURCES);
    const colSql = columns.map((c) => this.columnId(c, names)).join(", ");
    const rowsSql = node.values
      .map((row) => {
        const cells = columns.map((c) =>
          this.renderValue((row as Record<string, unknown>)[c] ?? null, params, scope),
        );
        return `(${cells.join(", ")})`;
      })
      .join(", ");
    const conflict = this.compileConflict(node, params);
    const returning = this.compileReturning(node.returning, names);
    return `INSERT INTO ${this.quoteId(node.table)} (${colSql}) VALUES ${rowsSql}${conflict}${returning}`;
  }

  /**
   * Compile the conflict clause of an INSERT, binding what it carries.
   *
   * @param node The insert node.
   * @param params The parameter collector.
   * @returns The clause with a leading space, or an empty string.
   */
  private compileConflict(node: InsertNode, params: Params): string {
    if (!node.onConflict) return "";
    const { update } = node.onConflict;
    const patch = update === "nothing" ? {} : update;
    const columns = Object.keys(patch);
    const scope = this.conflictScope(node);
    let cursor = 0;
    const nextValue = (): string =>
      this.renderValue(patch[columns[cursor++] as string], params, scope);
    return this.renderConflict(node.onConflict, columns, nextValue, params, scope);
  }

  /**
   * The INSERT SQL template for a given structure, cached across calls.
   *
   * The text depends only on (dialect, table, columns, row count, returning,
   * conflict shape) — never on the bound values — and placeholder positions are
   * deterministic from the counts (a fresh statement always starts binding at 1).
   * So a per-row insert loop compiles the string once and reuses it every row.
   *
   * The key is made of rendered SQL, not of property names: two models can read the
   * same table under different column names, and quoted identifiers cannot run into
   * each other the way bare ones joined by a comma can.
   */
  private insertTemplate(
    node: InsertNode,
    columns: readonly string[],
    conflictCols: readonly string[],
    params: Params,
  ): string {
    const names = node.names;
    const quoted = (props: readonly string[]): string =>
      props.map((prop) => this.columnId(prop, names)).join(", ");
    const colSql = quoted(columns);
    const returning = this.compileReturning(node.returning, names);
    const conflict = node.onConflict
      ? `${quoted(node.onConflict.target)}>${quoted(conflictCols)}`
      : "";
    const key = `${this.name}|${this.quoteId(node.table)}|${colSql}|${node.values.length}|${returning}|${conflict}`;
    const cached = BaseDialect.insertTemplates.get(key);
    if (cached !== undefined) return cached;

    let position = 0;
    const rowsSql = node.values
      .map(() => `(${columns.map(() => this.placeholder(++position)).join(", ")})`)
      .join(", ");
    let sql = `INSERT INTO ${this.quoteId(node.table)} (${colSql}) VALUES ${rowsSql}`;
    if (node.onConflict) {
      sql += this.renderConflict(
        node.onConflict,
        conflictCols,
        () => this.placeholder(++position),
        params,
        this.conflictScope(node),
      );
    }
    sql += returning;
    BaseDialect.insertTemplates.set(key, sql);
    return sql;
  }

  /**
   * The scope of an `ON CONFLICT DO UPDATE`.
   *
   * Two rows are in reach there, the stored one and the incoming `excluded`, so a
   * bare column names neither and PostgreSQL refuses it as ambiguous. Bare names are
   * written with the table; `excluded.x` reaches the other row.
   *
   * @param node The insert node.
   * @returns The scope.
   */
  private conflictScope(node: InsertNode): ColumnScope {
    const sources = withSource(
      withSource(NO_SOURCES, node.table, node),
      "excluded",
      node,
    );
    return this.scope(node, sources, `${this.quoteId(node.table)}.`);
  }

  /**
   * Render the conflict-handling clause. Standard SQL (SQLite/PostgreSQL) uses
   * `ON CONFLICT (...) [WHERE predicate] DO NOTHING | DO UPDATE SET ... [WHERE ...]`;
   * MySQL overrides this.
   *
   * The index predicate is written with its values inline, by the compiler that
   * writes it into the `CREATE INDEX`. It has to be recognized as the predicate of an
   * index, and a parameter is no particular value while the statement is prepared:
   * SQLite answers that no constraint matches.
   *
   * @param onConflict The conflict clause from the node.
   * @param conflictCols The columns to overwrite on `DO UPDATE` (empty for nothing).
   * @param nextValue Yields the SQL for the next `DO UPDATE` assignment value.
   * @param params The parameter collector, for the predicates.
   * @param scope Resolves the columns of `updateWhere`.
   * @returns The SQL text, leading space included.
   */
  protected renderConflict(
    onConflict: NonNullable<InsertNode["onConflict"]>,
    conflictCols: readonly string[],
    nextValue: () => string,
    params: Params,
    scope: ColumnScope,
  ): string {
    const idFor = (key: string): string => this.columnId(key, scope.names);
    const target = onConflict.target.map(idFor).join(", ");
    const indexed: ColumnScope = {
      id: idFor,
      encode: (ref, value) => scope.encode(ref, value),
      kind: (ref) => scope.kind(ref),
      names: scope.names,
      sources: scope.sources,
    };
    const literals = new LiteralParams();
    const indexWhere = this.compileCondition(onConflict.targetWhere, literals, indexed);
    const targetSql = indexWhere ? `(${target}) WHERE ${indexWhere}` : `(${target})`;
    if (onConflict.update === "nothing") return ` ON CONFLICT ${targetSql} DO NOTHING`;
    const assignments = conflictCols
      .map((c) => `${idFor(c)} = ${nextValue()}`)
      .join(", ");
    let sql = ` ON CONFLICT ${targetSql} DO UPDATE SET ${assignments}`;
    const updateWhere = this.compileCondition(onConflict.updateWhere, params, scope);
    if (updateWhere) sql += ` WHERE ${updateWhere}`;
    return sql;
  }

  private compileUpdate(node: UpdateNode, params: Params): string {
    const scope = this.writeScope(node, node.from);
    const assignments = Object.entries(node.set);
    if (assignments.length === 0) {
      throw new Error(
        `UPDATE on "${node.table}" has nothing to set: set() was not given a value for any column.`,
      );
    }
    const sets = assignments
      .map(
        ([col, value]) =>
          `${this.columnId(col, node.names)} = ${this.renderValue(value, params, scope)}`,
      )
      .join(", ");
    let sql = `UPDATE ${this.quoteId(node.table)} SET ${sets}`;
    sql += this.compileExtraSources("FROM", node.from);
    const where = this.compileCondition(node.where, params, scope);
    assertRestricted("UPDATE", node, where);
    if (where) sql += ` WHERE ${where}`;
    sql += this.compileReturning(
      node.returning,
      node.names,
      this.qualifier(node.from, node),
    );
    return sql;
  }

  /**
   * The scope of an `UPDATE` or a `DELETE`.
   *
   * With a second table in the statement, a bare name could be a column of either,
   * and the database refuses it as ambiguous. The builder's bare names always mean
   * the table being written, so that is what gets written down.
   *
   * @param node The write.
   * @param extra The tables of its `FROM` or `USING`.
   * @returns The scope.
   */
  private writeScope(
    node: UpdateNode | DeleteNode,
    extra: readonly ExtraSource[] | undefined,
  ): ColumnScope {
    let sources = withSource(NO_SOURCES, node.table, node);
    for (const source of extra ?? []) sources = withSource(sources, source.alias, source);
    return this.scope(node, sources, this.qualifier(extra, node));
  }

  /** The prefix a bare column of a write needs, when a second table is in reach. */
  private qualifier(
    extra: readonly ExtraSource[] | undefined,
    node: UpdateNode | DeleteNode,
  ): string {
    return extra?.length ? `${this.quoteId(node.table)}.` : "";
  }

  private compileDelete(node: DeleteNode, params: Params): string {
    let sql = `DELETE FROM ${this.quoteId(node.table)}`;
    sql += this.compileExtraSources("USING", node.using);
    const scope = this.writeScope(node, node.using);
    const where = this.compileCondition(node.where, params, scope);
    assertRestricted("DELETE", node, where);
    if (where) sql += ` WHERE ${where}`;
    sql += this.compileReturning(
      node.returning,
      node.names,
      this.qualifier(node.using, node),
    );
    return sql;
  }

  /**
   * Compile a join.
   *
   * A composite row is split by its `alias.column` labels. A picked source is flat,
   * so its labels are the ones its table has — the row is read, and a `UNION` or a
   * CTE matched, as if it came from a `SELECT` on that table.
   *
   * @param node The join AST.
   * @param params The parameter collector.
   * @returns The SQL text.
   */
  protected compileJoin(node: JoinNode, params: Params): string {
    const scope = this.scope({}, joinSources(node));
    const cols = node.selections
      .map((s) => {
        const ref = `${s.alias}.${s.column}`;
        const label = node.pick
          ? this.columnId(s.column, node.names?.[s.alias])
          : this.quoteId(ref);
        return `${scope.id(ref)} AS ${label}`;
      })
      .join(", ");
    let sql = `${this.compileWith(node.with, params)}SELECT ${cols} FROM ${this.quoteId(node.base.table)} AS ${this.quoteId(node.base.alias)}`;
    for (const j of node.joins) {
      const kw = j.kind === "left" ? "LEFT JOIN" : "INNER JOIN";
      const on = j.on.map(([l, r]) => this.compileJoinKey(l, r, scope)).join(" AND ");
      sql += ` ${kw} ${this.quoteId(j.table)} AS ${this.quoteId(j.alias)} ON ${on}`;
    }
    const where = this.compileCondition(node.where, params, scope);
    if (where) sql += ` WHERE ${where}`;
    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map((t) => `${scope.id(t.ref)} ${t.direction === "desc" ? "DESC" : "ASC"}`)
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    sql += this.renderPage(node, params);
    return sql;
  }

  // ---- clauses ----------------------------------------------------------

  /**
   * Render the extra sources of an `UPDATE ... FROM` / `DELETE ... USING`.
   *
   * The dialects that do not have the clause override this and throw: emitting it
   * anyway would produce a statement the server rejects, and quietly dropping it
   * would change which rows are written.
   *
   * @param keyword `FROM` or `USING`.
   * @param sources The extra tables, if any.
   * @returns The clause with a leading space, or an empty string.
   */
  protected compileExtraSources(
    keyword: "FROM" | "USING",
    sources: readonly ExtraSource[] | undefined,
  ): string {
    if (!sources || sources.length === 0) return "";
    const list = sources
      .map((s) => `${this.quoteId(s.table)} AS ${this.quoteId(s.alias)}`)
      .join(", ");
    return ` ${keyword} ${list}`;
  }

  /**
   * Render the `RETURNING` clause.
   *
   * With a second table in the statement, PostgreSQL's `*` returns the columns of
   * both, and one that shares a name with a column of the written table replaces it
   * in the row the driver builds. The prefix keeps the clause to the table being
   * written.
   *
   * @param returning The columns, `"*"`, or `null` for none.
   * @param names The node's property → column map, if any.
   * @param prefix The quoted table and a dot, when another table is in reach.
   * @returns The clause with a leading space, or an empty string.
   */
  protected compileReturning(
    returning: readonly string[] | "*" | null,
    names?: NameMap | undefined,
    prefix = "",
  ): string {
    if (returning === null) return "";
    if (returning === "*") return ` RETURNING ${prefix}*`;
    return ` RETURNING ${returning.map((c) => `${prefix}${this.columnId(c, names)}`).join(", ")}`;
  }

  /**
   * Compile a condition tree (fields / and / or / not) to SQL. The scope says what a
   * key means — a bare column, `alias.column`, an aggregate's alias — so
   * select/update/delete/join all share this one compiler.
   *
   * @param node The condition, if there is one.
   * @param params The parameter collector.
   * @param scope Resolves the columns the condition mentions.
   * @returns The predicate, or an empty string when every row passes it.
   */
  protected compileCondition(
    node: CondNode | undefined,
    params: Params,
    scope: ColumnScope,
  ): string {
    if (!node) return "";
    const constant = constantCondition(node);
    if (constant !== undefined) return constant ? "" : ALWAYS_FALSE;
    switch (node.kind) {
      case "fields": {
        const conditions: string[] = [];
        for (const [key, value] of Object.entries(node.fields)) {
          const left = new ColumnSide(key, scope);
          if (!isOperatorObject(value)) {
            conditions.push(this.compileOperator(left, "eq", value, params, scope));
            continue;
          }
          for (const [op, operand] of Object.entries(value)) {
            conditions.push(this.compileOperator(left, op, operand, params, scope));
          }
        }
        return conditions.join(" AND ");
      }
      case "and":
      case "or": {
        const sep = node.kind === "and" ? " AND " : " OR ";
        return node.parts
          .filter((part) => constantCondition(part) === undefined)
          .map((part) => `(${this.compileCondition(part, params, scope)})`)
          .join(sep);
      }
      case "not":
        return `NOT (${this.compileCondition(node.part, params, scope)})`;
      case "exists": {
        const select = node.select as SelectNode;
        this.checkSubquery(select);
        const keyword = node.negate ? "NOT EXISTS" : "EXISTS";
        return `${keyword} (${this.compileSelect(select, params, scope.sources)})`;
      }
      case "fullText":
        return this.compileFullText(node, params, scope);
      case "compare": {
        const { left, op, right } = columnFirst(node);
        const side =
          left.kind === "column"
            ? new ColumnSide(left.name, scope)
            : this.computedSide(left, params, scope);
        const operand = right.kind === "value" ? right.value : expressionFromNode(right);
        return this.compileOperator(side, op, operand, params, scope);
      }
    }
  }

  /** The left side of a comparison, when it is computed. */
  private computedSide(node: ExprNode, params: Params, scope: ColumnScope): LeftSide {
    const kind = kindOf(node, scope);
    return {
      render: () => this.renderCompared(node, params, scope),
      encode: (value) => markAs(kind, value),
      kind,
      column: undefined,
      subject: "An expression",
    };
  }

  /**
   * Render a computed side of a comparison.
   *
   * On SQLite the fallback of `coalesce("amount", "0.00")` stays a text, and a text is
   * greater than every number.
   */
  private renderCompared(node: ExprNode, params: Params, scope: ColumnScope): string {
    const rendered = this.renderExpr(node, params, scope);
    const mayBeText =
      this.comparesTexts(params) &&
      choicesOf(node).some(
        (choice) => choice.kind === "value" && isDecimalText(choice.value),
      ) &&
      kindOf(node, scope) === "numeric";
    return mayBeText ? `CAST(${rendered} AS NUMERIC)` : rendered;
  }

  /** Compile one pair of an `ON`. */
  private compileJoinKey(left: string, right: string, scope: ColumnScope): string {
    const areDays = scope.kind(left) === "date" && scope.kind(right) === "date";
    if (!this.storesText || !areDays) return `${scope.id(left)} = ${scope.id(right)}`;
    return sameDay(
      () => scope.id(left),
      () => scope.id(right),
      true,
    );
  }

  /**
   * Compile a full-text condition.
   *
   * PostgreSQL gets the real thing (`@@ websearch_to_tsquery`); the dialects with
   * no text-search engine override this and compile the node's prebuilt substring
   * fallback instead, so the query still returns the right rows.
   *
   * @param node The full-text condition node.
   * @param params The parameter collector.
   * @param scope Resolves the searched columns.
   * @returns The rendered condition.
   */
  protected compileFullText(
    node: Extract<CondNode, { kind: "fullText" }>,
    params: Params,
    scope: ColumnScope,
  ): string {
    const config = params.bind(node.language);
    return `${this.tsVector(node.columns, config, scope)} @@ websearch_to_tsquery(${config}::regconfig, ${params.bind(node.term)})`;
  }

  /**
   * Render one aggregate call, its `FILTER` included.
   *
   * @param agg The aggregate term.
   * @param params The parameter collector.
   * @param scope Resolves the columns it mentions.
   * @returns The SQL text, without the alias.
   */
  private renderAggregate(
    agg: AggregateTerm,
    params: Params,
    scope: ColumnScope,
  ): string {
    const operand = this.aggregateOperand(agg, params, scope);
    const order = (agg.orderBy ?? [])
      .map((term) => {
        const id =
          typeof term.column === "string"
            ? scope.id(term.column)
            : this.renderExpr(term.column, params, scope);
        return `${id} ${term.direction === "desc" ? "DESC" : "ASC"}`;
      })
      .join(", ");
    const condition = this.compileCondition(agg.filter, params, scope);
    const filter = condition ? this.aggregateFilter(condition) : "";
    if (agg.fn === "first") return this.firstAggregate(operand, order, filter);
    return `${agg.fn.toUpperCase()}(${operand})${filter}`;
  }

  /**
   * Render the `FILTER` clause of an aggregate.
   *
   * @param condition The rendered predicate.
   * @returns The clause, leading space included.
   */
  protected aggregateFilter(condition: string): string {
    return ` FILTER (WHERE ${condition})`;
  }

  /**
   * Render "the value of `operand` in the first row by `order`".
   *
   * @param operand The rendered column.
   * @param order The rendered `ORDER BY` terms.
   * @param filter The rendered `FILTER` clause, or an empty string.
   * @returns The SQL text.
   */
  protected firstAggregate(operand: string, order: string, filter: string): string {
    return `(ARRAY_AGG(${operand} ORDER BY ${order})${filter})[1]`;
  }

  /**
   * Render what an aggregate is applied to: `*`, a column, or an expression.
   *
   * An expression operand is what makes a conditional aggregate
   * (`SUM(CASE WHEN ... END)`) expressible — one pass over the table instead of a
   * query per bucket.
   *
   * @param agg The aggregate term.
   * @param params The parameter collector.
   * @param scope Resolves the columns it mentions.
   * @returns The rendered operand.
   */
  private aggregateOperand(
    agg: AggregateTerm,
    params: Params,
    scope: ColumnScope,
  ): string {
    if (agg.column === "*") return "*";
    if (typeof agg.column === "string") return scope.id(agg.column);
    return this.renderExpr(agg.column, params, scope);
  }

  /**
   * Render an expression.
   *
   * A column reference goes through the scope, so an explicit `.name()` mapping and
   * join qualification apply here exactly as they do in the object form of
   * `where` — `col()` is not a way around them. Only a `value` node binds.
   *
   * @param node The expression AST.
   * @param params The parameter collector.
   * @param scope Resolves the columns the expression mentions.
   * @returns The SQL text of the expression.
   */
  private renderExpr(node: ExprNode, params: Params, scope: ColumnScope): string {
    switch (node.kind) {
      case "column":
        return scope.id(node.name);
      case "value":
        return this.renderValue(node.value, params, scope);
      case "fn": {
        const { args } = withDays(node, scope);
        return `${node.name}(${args.map((a) => this.renderExpr(a, params, scope)).join(", ")})`;
      }
      case "case": {
        const type = numberType(choicesOf(node));
        const { branches: written, fallback: otherwise } = withDays(node, scope);
        const branches = written
          .map(
            (b) =>
              `WHEN ${this.compileCondition(b.when, params, scope) || ALWAYS_TRUE} THEN ${this.renderResult(b.result, type, params, scope)}`,
          )
          .join(" ");
        const fallback =
          otherwise === null
            ? ""
            : ` ELSE ${this.renderResult(otherwise, type, params, scope)}`;
        return `CASE ${branches}${fallback} END`;
      }
      case "cast":
        return `CAST(${this.renderExpr(node.operand, params, scope)} AS ${this.castTypeName(node.to)})`;
      case "scalar": {
        const select = node.select as SelectNode;
        this.checkSubquery(select);
        return `(${this.compileSelect(select, params, scope.sources)})`;
      }
      case "rank":
        return this.renderRank(node.columns, node.term, node.language, params, scope);
      case "star":
        return "*";
      case "window": {
        const call = this.renderExpr(node.fn, params, scope);
        const parts: string[] = [];
        if (node.partitionBy.length > 0) {
          parts.push(
            `PARTITION BY ${node.partitionBy.map((c) => scope.id(c)).join(", ")}`,
          );
        }
        if (node.orderBy.length > 0) {
          const terms = node.orderBy
            .map(
              (t) => `${scope.id(t.column)} ${t.direction === "desc" ? "DESC" : "ASC"}`,
            )
            .join(", ");
          parts.push(`ORDER BY ${terms}`);
        }
        if (node.frame) parts.push(node.frame);
        return `${call} OVER (${parts.join(" ")})`;
      }
    }
  }

  /**
   * Render an expression that decides the type of a result.
   *
   * @param node The expression.
   * @param type What {@link numberType} answered for the place it is in.
   * @param params The parameter collector.
   * @param scope Resolves the columns it mentions.
   * @returns The SQL text.
   */
  private renderResult(
    node: ExprNode,
    type: CastType | undefined,
    params: Params,
    scope: ColumnScope,
  ): string {
    const sql = this.renderExpr(node, params, scope);
    const typed = type !== undefined && node.kind === "value" && node.value !== null;
    return typed ? this.typedNumber(sql, type) : sql;
  }

  /**
   * Give a bound number its type, where nothing around it does.
   *
   * @param placeholder The rendered parameter.
   * @param _type The type its value calls for.
   * @returns The parameter, as this dialect needs it.
   */
  protected typedNumber(placeholder: string, _type: CastType): string {
    return placeholder;
  }

  /**
   * Render a full-text relevance score.
   *
   * PostgreSQL has `ts_rank`; the others have nothing equivalent, and they
   * override this to a constant so that ordering by it is a no-op rather than a
   * compile error — the fallback keeps returning the right rows, only unranked.
   *
   * @param columns The columns making up the document.
   * @param term The search term.
   * @param language The text-search configuration.
   * @param params The parameter collector.
   * @param scope Resolves the searched columns.
   * @returns The rendered score expression.
   */
  protected renderRank(
    columns: readonly string[],
    term: string,
    language: string,
    params: Params,
    scope: ColumnScope,
  ): string {
    const config = params.bind(language);
    return `ts_rank(${this.tsVector(columns, config, scope)}, websearch_to_tsquery(${config}::regconfig, ${params.bind(term)}))`;
  }

  /**
   * Build the `to_tsvector(...)` document out of the searched columns.
   *
   * `coalesce(col, '')` matters: in SQL a `NULL` anywhere in a concatenation makes
   * the whole document `NULL`, so one empty column would silently exclude the row.
   *
   * @param columns The columns making up the document.
   * @param config The already-bound placeholder for the text-search config.
   * @param scope Resolves the searched columns.
   * @returns The rendered `to_tsvector(...)` call.
   */
  protected tsVector(
    columns: readonly string[],
    config: string,
    scope: ColumnScope,
  ): string {
    const document = columns
      .map((c) => `coalesce(${scope.id(c)}, '')`)
      .join(" || ' ' || ");
    return `to_tsvector(${config}::regconfig, ${document})`;
  }

  /**
   * The SQL type name this dialect accepts in a `CAST`.
   *
   * The base mapping is the standard one PostgreSQL takes; SQLite and MySQL
   * override it, because the names genuinely differ (MySQL's `CAST(x AS SIGNED)`
   * is not `INTEGER`, and SQLite only has five storage classes to aim at).
   *
   * @param to The portable cast target.
   * @returns The dialect's own type name.
   */
  protected castTypeName(to: CastType): string {
    switch (to) {
      case "integer":
        return "INTEGER";
      case "bigint":
        return "BIGINT";
      case "real":
        return "DOUBLE PRECISION";
      case "numeric":
        return "NUMERIC";
      case "text":
        return "TEXT";
      case "boolean":
        return "BOOLEAN";
      case "date":
        return "DATE";
      case "datetime":
      case "timestamp":
        return "TIMESTAMP";
      case "timestamptz":
        return "TIMESTAMP WITH TIME ZONE";
      case "uuid":
        return "UUID";
      case "json":
        return "JSON";
      case "jsonb":
        return "JSONB";
      case "blob":
        return "BYTEA";
    }
  }

  /**
   * Compile one operator of a condition.
   *
   * The operand is a value, a `sql.*` fragment or a built expression. A value goes
   * through the left side's codec and is bound; the other two are rendered.
   *
   * @param left The left-hand side.
   * @param op The operator name.
   * @param written The operand as the caller wrote it.
   * @param params The parameter collector.
   * @param scope Resolves the columns an expression operand mentions.
   * @returns The SQL text of the predicate.
   * @throws Error When the operand cannot be compared, or the operator is unknown.
   */
  private compileOperator(
    left: LeftSide,
    op: string,
    written: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    const operand = unwrapValue(written);
    if (isExpression(operand) && VALUE_ONLY_OPERATORS.has(op)) {
      throw new Error(`The "${op}" operator takes a value operand, not an expression.`);
    }
    switch (op) {
      case "eq":
      case "ne":
        return this.compileEquality(left, op, operand, params, scope);
      case "in":
      case "notIn":
        return this.compileIn(left, op, operand, params, scope);
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const value = storedOperand(left, operand);
        return this.compileOrdering(left, op, value, params, scope);
      }
      case "between": {
        const [from, to] = this.operandList(left, op, operand).map((bound) =>
          storedOperand(left, bound),
        );
        assertOperand(left, from);
        assertOperand(left, to);
        return this.compileBetween(left, from, to, params, scope);
      }
      case "isNull":
        assertOperand(left, operand);
        return `${left.render()} IS ${operand ? "NULL" : "NOT NULL"}`;
      case "like":
      case "ilike": {
        assertOperand(left, operand);
        const column = left.render();
        const pattern = this.renderValue(operand, params, scope);
        return op === "like" ? this.like(column, pattern) : this.ilike(column, pattern);
      }
      case "iContains":
        if (isRendered(operand)) {
          throw new Error(
            'The "iContains" operator matches a literal, so it takes a value, not an expression.',
          );
        }
        assertOperand(left, operand);
        return this.ilikeEscaped(
          left.render(),
          params.bind(`%${escapeLike(String(operand))}%`),
        );
    }
    const value = storedOperand(left, operand);
    const right = (): string => this.bindBeside(left, value, params, scope);
    switch (op) {
      case "ieq":
        return value === null
          ? `${left.render()} IS NULL`
          : `lower(${left.render()}) = lower(${right()})`;
      case "contains":
      case "containedBy":
      case "overlaps":
        return `${left.render()} ${this.arrayOperator(op)} ${right()}`;
      default:
        throw new Error(`Unknown operator ${JSON.stringify(op)}`);
    }
  }

  /**
   * Whether an operand has to be written in every form the left side may hold it.
   *
   * A predicate written into the schema is left as it was written: a partial index is
   * found by the text of its condition.
   */
  private comparesTexts(params: Params): boolean {
    return this.storesText && !(params instanceof LiteralParams);
  }

  /**
   * Compile an equality, or its negation.
   *
   * @param left The left-hand side.
   * @param op The operator.
   * @param operand The operand as written.
   * @param params The parameter collector.
   * @param scope Resolves the columns an expression operand mentions.
   * @returns The SQL text of the predicate.
   */
  private compileEquality(
    left: LeftSide,
    op: "eq" | "ne",
    operand: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    const negate = op === "ne";
    const value = storedOperand(left, operand);
    if (value === null) return `${left.render()} IS ${negate ? "NOT NULL" : "NULL"}`;
    if (!isExpression(value)) return this.compileListed(left, op, [value], params, scope);
    const right = (): string => this.renderCompared(value.node, params, scope);
    if (this.areTextDays(left, value.node, params, scope)) {
      const indexed = left.column !== undefined && value.node.kind === "column";
      const same = sameDay(() => left.render(), right, indexed);
      return negate ? `NOT (${same})` : same;
    }
    return `${left.render()} ${negate ? "<>" : "="} ${right()}`;
  }

  /** Whether both sides of a comparison are days held as text. */
  private areTextDays(
    left: LeftSide,
    right: ExprNode,
    params: Params,
    scope: ColumnScope,
  ): boolean {
    if (left.kind !== "date" || !this.comparesTexts(params)) return false;
    return kindOf(right, scope) === "date";
  }

  /**
   * Compile the condition that the left side is one of some values.
   *
   * @param left The left-hand side.
   * @param op The operator.
   * @param values The values, in stored representation; at least one.
   * @param params The parameter collector.
   * @param scope Resolves the columns a fragment mentions.
   * @returns The SQL text of the predicate.
   */
  private compileListed(
    left: LeftSide,
    op: "eq" | "ne" | "in" | "notIn",
    values: readonly unknown[],
    params: Params,
    scope: ColumnScope,
  ): string {
    const negate = op === "ne" || op === "notIn";
    const texts = this.comparesTexts(params);
    if (texts && left.kind === "date") {
      return this.compileDays(left, values, negate, params, scope);
    }
    const id = left.render();
    const forms = left.kind
      ? values.flatMap((value) => sameValue(left.kind, value, texts))
      : values;
    if (forms.length === 1 && (op === "eq" || op === "ne")) {
      return `${id} ${negate ? "<>" : "="} ${this.bindBeside(left, forms[0], params, scope)}`;
    }
    const list = forms.map((value) => this.bindBeside(left, value, params, scope));
    return `${id} ${negate ? "NOT IN" : "IN"} (${list.join(", ")})`;
  }

  /** Compile the condition that a day held as text is one of some days. */
  private compileDays(
    left: LeftSide,
    values: readonly unknown[],
    negate: boolean,
    params: Params,
    scope: ColumnScope,
  ): string {
    const ranges: DayRange[] = [];
    const others: unknown[] = [];
    for (const value of values) {
      const range = dayRange(value);
      if (range) ranges.push(range);
      else others.push(value);
    }
    const put = (value: unknown): string => this.renderValue(value, params, scope);
    const terms = onDays(ranges, () => left.render(), put);
    if (others.length > 0) {
      terms.push(`${left.render()} IN (${others.map(put).join(", ")})`);
    }
    const [only = ""] = terms;
    const any =
      terms.length === 1 ? only : `(${terms.map((t) => `(${t})`).join(" OR ")})`;
    return negate ? `NOT (${any})` : any;
  }

  /**
   * Compile `<`, `<=`, `>` or `>=`.
   *
   * @param left The left-hand side.
   * @param operator The operator.
   * @param value The operand, in stored representation.
   * @param params The parameter collector.
   * @param scope Resolves the columns an expression operand mentions.
   * @returns The SQL text of the predicate.
   */
  private compileOrdering(
    left: LeftSide,
    operator: Ordering,
    value: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    if (isExpression(value)) {
      const right = (): string => this.renderCompared(value.node, params, scope);
      return this.areTextDays(left, value.node, params, scope)
        ? orderDays(operator, () => left.render(), right)
        : `${left.render()} ${ORDERINGS[operator]} ${right()}`;
    }
    const put = (part: unknown): string => this.renderValue(part, params, scope);
    const texts = this.comparesTexts(params);
    if (left.kind === "date") {
      const bound = texts ? dayBound(operator, value) : null;
      if (bound) return `${left.render()} ${bound.symbol} ${put(bound.bound)}`;
      if (value instanceof CalendarDate) {
        const { operator: whole, day } = dayComparison(operator, value);
        return `${left.render()} ${ORDERINGS[whole]} ${put(day)}`;
      }
    }
    const ordered =
      texts && isInstant(left.kind)
        ? orderInstant(operator, value, () => left.render(), put)
        : null;
    return (
      ordered ??
      `${left.render()} ${ORDERINGS[operator]} ${this.bindBeside(left, value, params, scope)}`
    );
  }

  /**
   * Compile a range that has both of its ends, each in stored representation.
   *
   * It is split in two where an end does not compare as it is written: a moment beside
   * a day, or an instant that is held as text.
   */
  private compileBetween(
    left: LeftSide,
    from: unknown,
    to: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    const texts = this.comparesTexts(params);
    const split =
      left.kind === "date"
        ? texts || [from, to].some(isWithinDay)
        : texts && isInstant(left.kind);
    if (split) {
      const start = this.compileOrdering(left, "gte", from, params, scope);
      return `${start} AND ${this.compileOrdering(left, "lte", to, params, scope)}`;
    }
    const id = left.render();
    const start = this.bindBeside(left, from, params, scope);
    return `${id} BETWEEN ${start} AND ${this.bindBeside(left, to, params, scope)}`;
  }

  /**
   * Render an operand that is already converted for the left side it is beside.
   *
   * SQLite gives a text the type of the column it is compared with, and nothing gives
   * it one beside `min("amount")`: a text there is greater than every number.
   */
  private bindBeside(
    left: LeftSide,
    value: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    const rendered = this.renderValue(value, params, scope);
    if (value instanceof JsonValue) return this.jsonOperand(rendered);
    const isDecimal = left.kind === "numeric" && this.comparesTexts(params);
    return isDecimal && isDecimalText(value) ? `CAST(${rendered} AS NUMERIC)` : rendered;
  }

  /**
   * Make a bound JSON text comparable with a JSON column.
   *
   * @param placeholder The rendered parameter.
   * @returns The parameter, as this dialect needs it.
   */
  protected jsonOperand(placeholder: string): string {
    return placeholder;
  }

  /**
   * Check the operand of an operator that takes several values.
   *
   * @param left The left-hand side, for the message.
   * @param op The operator name.
   * @param operand The operand as written.
   * @returns The values.
   * @throws Error When it is not a list, or an entry is a built expression.
   */
  private operandList(left: LeftSide, op: string, operand: unknown): readonly unknown[] {
    assertOperand(left, operand);
    if (!Array.isArray(operand)) {
      throw new Error(`The "${op}" operator of ${left.subject} takes a list of values.`);
    }
    if (operand.some(isExpression)) {
      throw new Error(
        `The "${op}" operator binds its operands, so it takes values, not expressions.`,
      );
    }
    return operand;
  }

  /**
   * Compile `IN` / `NOT IN`, whose operand is either a value list or a
   * single-column subquery.
   *
   * The subquery is rendered at the position it appears in the outer statement
   * and shares the same parameter collector, so its own placeholders land in the
   * right order — and it keeps its own `names` map, since the inner model may use
   * a different naming convention than the outer one.
   *
   * @param left The left-hand side being tested.
   * @param op The operator.
   * @param operand A list of values, or a {@link Subquery}.
   * @param params The parameter collector for the statement being compiled.
   * @param scope Puts the outer tables in reach of a correlated subquery.
   * @returns The SQL text of the predicate.
   */
  private compileIn(
    left: LeftSide,
    op: "in" | "notIn",
    operand: unknown,
    params: Params,
    scope: ColumnScope,
  ): string {
    const negate = op === "notIn";
    const keyword = negate ? "NOT IN" : "IN";
    if (isSubquery(operand)) {
      this.checkSubquery(operand.node);
      const areDays = left.kind === "date" && projectedKind(operand.node) === "date";
      const query = (): string => this.compileSelect(operand.node, params, scope.sources);
      if (areDays && this.comparesTexts(params)) {
        return `${dayOf(left.render())} ${keyword} (${daysOf(query())})`;
      }
      return `${left.render()} ${keyword} (${query()})`;
    }
    const values = this.operandList(left, op, operand);
    if (values.length === 0) return negate ? ALWAYS_TRUE : ALWAYS_FALSE;
    const stored = values.map((value) => storedOperand(left, value));
    return this.compileListed(left, op, stored, params, scope);
  }
}

/** SQLite dialect: `?` placeholders; `ILIKE` falls back to `LIKE` (ASCII-insensitive). */
export class SqliteDialect extends BaseDialect {
  readonly name = "sqlite" as const;

  protected override readonly storesText: boolean = true;

  /**
   * SQLite has no arrays, so the ordered values travel through a JSON one.
   *
   * JSON text keeps 15 digits of a float and some need 17, so a float goes in as the
   * literal `quote()` writes for it.
   */
  protected override firstAggregate(
    operand: string,
    order: string,
    filter: string,
  ): string {
    const exact = `CASE typeof(${operand}) WHEN 'real' THEN json(quote(${operand})) ELSE ${operand} END`;
    return `json_extract(json_group_array(${exact} ORDER BY ${order})${filter}, '$[0]')`;
  }

  /**
   * SQLite explains with `EXPLAIN QUERY PLAN`, and has no `ANALYZE` — the plain
   * `EXPLAIN` there dumps bytecode, which answers a different question.
   */
  override explainPrefix(analyze: boolean): string {
    if (analyze) {
      throw new Error(
        "SQLite has no EXPLAIN ANALYZE; use EXPLAIN QUERY PLAN (analyze: false).",
      );
    }
    return "EXPLAIN QUERY PLAN";
  }

  /**
   * SQLite has `UPDATE ... FROM` (3.33+) but no `DELETE ... USING`.
   *
   * The portable shape there is a subquery — `where({ id: { in: … } })` — so this
   * throws and says so, rather than emitting a clause SQLite does not parse.
   */
  protected override compileExtraSources(
    keyword: "FROM" | "USING",
    sources: readonly ExtraSource[] | undefined,
  ): string {
    if (keyword === "USING" && sources && sources.length > 0) {
      throw new Error(
        'SQLite has no DELETE ... USING; filter with a subquery instead: where({ id: { in: select(Other, ["id"]).asSubquery("id") } }).',
      );
    }
    return super.compileExtraSources(keyword, sources);
  }

  /**
   * SQLite returns the columns of the written table only, and does not parse
   * `RETURNING "t".*`, so the names stay bare.
   */
  protected override compileReturning(
    returning: readonly string[] | "*" | null,
    names?: NameMap | undefined,
  ): string {
    return super.compileReturning(returning, names);
  }

  /**
   * SQLite reads the `ON` of an `ON CONFLICT` right after a table name as the start
   * of a join condition; a `WHERE` in between settles it.
   */
  protected override rowsWithConflict(query: string): string {
    return `SELECT * FROM (${query}) WHERE TRUE`;
  }

  /** SQLite takes no parentheses around a branch, but a subquery is a branch. */
  protected override scopedBranch(branch: string): string {
    return `SELECT * FROM (${branch})`;
  }

  /** SQLite parses `OFFSET` only after a `LIMIT`, where a negative one means none. */
  protected override renderPage(
    node: { readonly limit: number | undefined; readonly offset: number | undefined },
    params: Params,
  ): string {
    const page = super.renderPage(node, params);
    return node.limit === undefined && page ? ` LIMIT -1${page}` : page;
  }

  /** SQLite has no conflict clause after `DEFAULT VALUES`. */
  protected override defaultRows(node: InsertNode): string {
    if (node.onConflict) {
      throw new Error(
        `SQLite takes no ON CONFLICT after DEFAULT VALUES: give at least one column a value in the insert into "${node.table}".`,
      );
    }
    return super.defaultRows(node);
  }

  /**
   * SQLite has no text-search engine, so the prebuilt substring fallback is
   * compiled instead. The rows are right; the ranking is what is missing.
   */
  protected override compileFullText(
    node: Extract<CondNode, { kind: "fullText" }>,
    params: Params,
    scope: ColumnScope,
  ): string {
    return this.compileCondition(node.fallback, params, scope);
  }

  /** No text-search engine means no score: a constant, so ordering by it is inert. */
  protected override renderRank(): string {
    return UNRANKED;
  }

  /**
   * SQLite has five storage classes, so most targets collapse onto `TEXT` or
   * `INTEGER`. Naming a type it does not know would not fail — SQLite applies the
   * closest affinity — but it would make the cast mean something different here
   * than on the other databases, which is what this mapping avoids.
   */
  protected override castTypeName(to: CastType): string {
    switch (to) {
      case "integer":
      case "bigint":
      case "boolean":
        return "INTEGER";
      case "real":
        return "REAL";
      case "numeric":
        return "NUMERIC";
      case "blob":
        return "BLOB";
      default:
        return "TEXT";
    }
  }

  protected placeholder(): string {
    return "?";
  }

  /** SQLite has no escape character in a `LIKE` until the statement declares one. */
  protected override like(column: string, pattern: string): string {
    return `${super.like(column, pattern)} ESCAPE '\\'`;
  }

  protected ilike(column: string, param: string): string {
    return this.like(column, param);
  }

  protected override ilikeEscaped(column: string, param: string): string {
    return this.like(column, param);
  }

  /**
   * SQLite runs one writer at a time, so its only isolation level **is**
   * serializable — there is no syntax to ask for another, and no weaker level to
   * fall back to. Asking for one is an error rather than a silent no-op, since a
   * caller who wrote `repeatable read` was reasoning about a guarantee.
   *
   * `readOnly` likewise has no per-transaction form here (`PRAGMA query_only` is
   * per connection), so it is refused instead of quietly ignored.
   */
  override beginStatements(options?: TransactionOptions): string[] {
    if (options?.isolation && options.isolation !== "serializable") {
      throw new Error(
        `SQLite only implements the "serializable" isolation level; ${JSON.stringify(options.isolation)} has no equivalent here.`,
      );
    }
    if (options?.readOnly) {
      throw new Error(
        "SQLite has no read-only transaction; open the engine with { sqlite: { ... } } on a read-only connection instead.",
      );
    }
    return ["BEGIN"];
  }

  /**
   * SQLite has no row-level locking, so a lock request is an error rather than a
   * silently unlocked `SELECT` — a lock that does not exist only shows up as
   * duplicated work under production concurrency.
   */
  protected override renderLock(): string {
    throw new Error(
      "SQLite has no row-level locking — FOR UPDATE / FOR SHARE is unsupported. Serialize the claim inside a transaction instead.",
    );
  }
}

/** PostgreSQL dialect: `$1` placeholders; native `ILIKE`; native array operators. */
export class PostgresDialect extends BaseDialect {
  readonly name = "postgresql" as const;

  protected placeholder(index: number): string {
    return `$${index}`;
  }

  protected ilike(column: string, param: string): string {
    return `${column} ILIKE ${param}`;
  }

  /**
   * PostgreSQL takes a parameter with nothing to compare it with for text:
   * `SUM(CASE WHEN … THEN $1 ELSE $2 END)` fails as `sum(text)`, and a projected
   * number comes back as a string.
   */
  protected override typedNumber(placeholder: string, type: CastType): string {
    return `CAST(${placeholder} AS ${this.castTypeName(type)})`;
  }

  protected override arrayOperator(op: "contains" | "containedBy" | "overlaps"): string {
    if (op === "contains") return "@>";
    if (op === "containedBy") return "<@";
    return "&&";
  }
}

/** Backtick-quoted identifier cache for MySQL (its quoting differs from the base). */
const mysqlQuotedIds = new BoundedCache(MAX_CACHED_IDENTIFIERS);

/**
 * MySQL dialect: `?` placeholders, backtick identifiers, `ON DUPLICATE KEY
 * UPDATE` for upsert, and case-insensitive `LIKE` (default collation). MySQL has
 * no `RETURNING`, so requesting it throws.
 */
export class MysqlDialect extends BaseDialect {
  readonly name = "mysql" as const;

  /** MySQL spells a row of defaults as an empty list, and takes several. */
  protected override defaultRows(node: InsertNode): string {
    return `() VALUES ${node.values.map(() => "()").join(", ")}`;
  }

  /** MySQL has no `FILTER` clause. */
  protected override aggregateFilter(): string {
    throw new Error(
      "MySQL has no FILTER clause for aggregates; aggregate a caseWhen() instead.",
    );
  }

  /** MySQL has no ordered array aggregate. */
  protected override firstAggregate(): string {
    throw new Error("firstOf() is PostgreSQL/SQLite only.");
  }

  protected placeholder(): string {
    return "?";
  }

  /** MySQL compares a JSON column with a text as if the text were a JSON string. */
  protected override jsonOperand(placeholder: string): string {
    return `CAST(${placeholder} AS JSON)`;
  }

  /** MySQL's `LIKE` is case-insensitive under its default collations. */
  protected ilike(column: string, param: string): string {
    return this.like(column, param);
  }

  /**
   * `\` already escapes a wildcard in MySQL, and `ESCAPE '\'` does not parse: there
   * the backslash escapes the closing quote.
   */
  protected override ilikeEscaped(column: string, param: string): string {
    return this.like(column, param);
  }

  /** MySQL's `EXPLAIN FORMAT=JSON` spells the option differently. */
  override explainPrefix(analyze: boolean): string {
    return analyze ? "EXPLAIN ANALYZE" : "EXPLAIN FORMAT=JSON";
  }

  /**
   * MySQL only gained `INTERSECT`/`EXCEPT` in 8.0.31, and this project does not
   * invest in MySQL beyond what already works — so they are refused here rather
   * than emitted against a server that may reject them.
   */
  protected override setOperator(op: SetOperator): string {
    if (op === "intersect" || op === "except") {
      throw new Error(
        `MySQL support for ${op.toUpperCase()} is out of scope for tempest-db-js; express it with a join or NOT EXISTS.`,
      );
    }
    return super.setOperator(op);
  }

  /**
   * MySQL writes multi-table updates as `UPDATE a JOIN b`, and has no
   * `DELETE ... USING` in this shape. Both are out of the project's active scope,
   * so they are refused rather than emitted against a server that rejects them.
   */
  protected override compileExtraSources(
    keyword: "FROM" | "USING",
    sources: readonly ExtraSource[] | undefined,
  ): string {
    if (sources && sources.length > 0) {
      throw new Error(
        `MySQL does not take ${keyword} on a write in this form; it spells multi-table writes as UPDATE a JOIN b, which is out of scope for tempest-db-js.`,
      );
    }
    return "";
  }

  /**
   * MySQL's full-text search needs a `FULLTEXT` index and different syntax, and it
   * is outside this project's active scope — the substring fallback is compiled,
   * like on SQLite.
   */
  protected override compileFullText(
    node: Extract<CondNode, { kind: "fullText" }>,
    params: Params,
    scope: ColumnScope,
  ): string {
    return this.compileCondition(node.fallback, params, scope);
  }

  /** No `ts_rank` equivalent in scope: a constant, so ordering by it is inert. */
  protected override renderRank(): string {
    return UNRANKED;
  }

  /**
   * MySQL sets the level with a statement **before** the transaction opens, and
   * spells the read-only flag on `START TRANSACTION` rather than on `BEGIN`.
   */
  override beginStatements(options?: TransactionOptions): string[] {
    const statements: string[] = [];
    if (options?.isolation) {
      statements.push(
        `SET TRANSACTION ISOLATION LEVEL ${options.isolation.toUpperCase()}`,
      );
    }
    statements.push(options?.readOnly ? "START TRANSACTION READ ONLY" : "BEGIN");
    return statements;
  }

  /**
   * MySQL's `CAST` takes its own vocabulary — `SIGNED`, not `INTEGER`; `CHAR`,
   * not `TEXT` — and rejects the standard names outright.
   */
  protected override castTypeName(to: CastType): string {
    switch (to) {
      case "integer":
      case "bigint":
      case "boolean":
        return "SIGNED";
      case "real":
      case "numeric":
        return "DECIMAL";
      case "text":
      case "uuid":
        return "CHAR";
      case "date":
        return "DATE";
      case "datetime":
      case "timestamp":
      case "timestamptz":
        return "DATETIME";
      case "json":
      case "jsonb":
        return "JSON";
      case "blob":
        return "BINARY";
    }
  }

  protected override quoteId(name: string): string {
    const cached = mysqlQuotedIds.get(name);
    if (cached !== undefined) return cached;
    const quoted = `\`${name.replace(/`/g, "``")}\``;
    mysqlQuotedIds.set(name, quoted);
    return quoted;
  }

  /**
   * MySQL rejects `LIMIT` inside an `IN` subquery with
   * `ER_NOT_SUPPORTED_YET: This version of MySQL doesn't yet support
   * 'LIMIT & IN/ALL/ANY/SOME subquery'`. Failing at compile time names the fix
   * instead of surfacing that error from the driver at runtime.
   */
  protected override checkSubquery(node: SelectNode): void {
    if (node.limit !== undefined || node.offset !== undefined) {
      throw new Error(
        "MySQL does not support LIMIT/OFFSET inside an IN subquery. Select the ids first and pass them as a list, or wrap the subquery in a derived table.",
      );
    }
  }

  protected override renderConflict(
    onConflict: NonNullable<InsertNode["onConflict"]>,
    conflictCols: readonly string[],
    nextValue: () => string,
    _params: Params,
    { names }: ColumnScope,
  ): string {
    if (onConflict.targetWhere || onConflict.updateWhere) {
      throw new Error(
        "MySQL's ON DUPLICATE KEY UPDATE has no conflict-target predicate — a partial unique index is PostgreSQL/SQLite only.",
      );
    }
    if (onConflict.update === "nothing") {
      // MySQL has no DO NOTHING; a no-op self-assignment on a target column is
      // the idiomatic equivalent (keeps the existing row untouched).
      const col = this.columnId(onConflict.target[0] ?? "id", names);
      return ` ON DUPLICATE KEY UPDATE ${col} = ${col}`;
    }
    const assignments = conflictCols
      .map((c) => `${this.columnId(c, names)} = ${nextValue()}`)
      .join(", ");
    return ` ON DUPLICATE KEY UPDATE ${assignments}`;
  }

  /**
   * MySQL has no `RETURNING`, so it cannot be compiled into a statement.
   *
   * `session.execute()` still honors `.returning()` on a **single-row INSERT** by
   * running the insert and reading the row back by key on the same connection —
   * that is execution, not compilation, so it never reaches here. Compiling a
   * node with `returning` directly is an error, rather than SQL that silently
   * returns nothing.
   */
  protected override compileReturning(returning: readonly string[] | "*" | null): string {
    if (returning === null) return "";
    throw new Error(
      "RETURNING cannot be compiled for MySQL. session.execute() reads a single-row INSERT back by key (LAST_INSERT_ID()); UPDATE/DELETE have no equivalent — run a SELECT yourself.",
    );
  }
}

/** Get a dialect instance by name. */
export function getDialect(name: Dialect): BaseDialect {
  switch (name) {
    case "sqlite":
      return new SqliteDialect();
    case "postgresql":
      return new PostgresDialect();
    case "mysql":
      return new MysqlDialect();
  }
}
