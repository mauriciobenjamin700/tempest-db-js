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

import { toComparable } from "./calendar-date.js";
import {
  type CastType,
  type CondNode,
  type ExprNode,
  constantCondition,
  isExpression,
} from "./conditions.js";
import type { CteNode } from "./cte.js";
import type { TransactionOptions } from "./engine.js";
import { renderExcluded, renderPortableToken } from "./expressions.js";
import {
  type ColumnCodec,
  type NameMap,
  type SqlExpression,
  isSqlExpression,
} from "./index.js";
import type { JoinNode } from "./join.js";
import type { DeleteNode, InsertNode, UpdateNode } from "./mutations.js";
import {
  type AggregateTerm,
  type LockClause,
  OPERATORS,
  type SelectNode,
  isSubquery,
} from "./query.js";
import { escapeLike } from "./search.js";
import type { SetNode, SetOperator } from "./setops.js";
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

/** A predicate every row passes, where the grammar does not let one be left out. */
const ALWAYS_TRUE = "1 = 1";

/** A predicate no row passes. */
const ALWAYS_FALSE = "1 = 0";

/** Operators whose operand is a list or a tuple rather than a single value. */
const MULTI_VALUE_OPERATORS: ReadonlySet<string> = new Set(["in", "notIn", "between"]);

/**
 * Convert an operator's operand into the stored representation.
 *
 * `isNull` takes a boolean that is not a column value, and `in`/`notIn`/`between`
 * take collections whose **elements** are the values — converting the collection
 * itself would corrupt them.
 *
 * @param op The operator.
 * @param operand The operand as written.
 * @param encode The column's conversion.
 * @returns The operand in stored representation.
 */
function encodeOperand(
  op: string,
  operand: unknown,
  encode: (value: unknown) => unknown,
): unknown {
  if (op === "isNull") return operand;
  if (MULTI_VALUE_OPERATORS.has(op)) {
    return Array.isArray(operand) ? operand.map(encode) : operand;
  }
  return encode(operand);
}

/**
 * Build the operand converter for a node's custom-typed columns.
 *
 * @param codecs The node's codecs, if any.
 * @returns A function converting a value for a column, identity when there are none.
 */
function codecEncoder(
  codecs: Readonly<Record<string, ColumnCodec>> | undefined,
): (key: string, value: unknown) => unknown {
  if (!codecs) return (_key, value) => value;
  return (key, value) => {
    const codec = codecs[key];
    return codec ? toComparable(codec.toDb(value)) : value;
  };
}

/** True when a where-value is an operator object rather than a bare value. */
function isOperatorObject(value: unknown): value is Record<string, unknown> {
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

  bind(value: unknown): string {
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
    for (const value of Object.values(row)) {
      if (isRendered(value)) return true;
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
   * INSERT SQL templates keyed by structure (dialect|table|columns|rowCount|
   * returning). Shared across dialect instances — the key namespaces by dialect
   * name, and the placeholder text is dialect-specific but structure-determined.
   */
  private static readonly insertTemplates = new Map<string, string>();

  /** Quoted-identifier cache (see {@link quoteId}). Shared across dialects. */
  private static readonly quotedIds = new Map<string, string>();

  /** Render the n-th (1-based) placeholder. */
  protected abstract placeholder(index: number): string;

  /** Render a case-insensitive LIKE for the active dialect. */
  protected abstract ilike(column: string, param: string): string;

  /**
   * Render a case-insensitive LIKE whose pattern carries escaped wildcards.
   *
   * The `ESCAPE` clause is not decoration: PostgreSQL treats `\` as the escape
   * character by default, **SQLite has none at all** until one is declared, so
   * without this the escaping done on our side would be meaningless there.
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
    return (
      this.compileCondition(node, params, (key) => this.columnId(key, undefined)) ||
      ALWAYS_TRUE
    );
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
      const body =
        entry.body.kind === "set_op"
          ? this.compileSetOp(entry.body, params)
          : this.compileSelect(entry.body, params);
      const hint =
        entry.materialized === null
          ? ""
          : entry.materialized
            ? " MATERIALIZED"
            : " NOT MATERIALIZED";
      return `${this.quoteId(entry.name)} AS${hint} (${body})`;
    });
    return `WITH ${recursive}${rendered.join(", ")} `;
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
   * A branch carrying its own `ORDER BY`/`LIMIT` is parenthesized: without the
   * parentheses those clauses bind to the **combined** result, which is a
   * different query and a classic source of silently wrong output.
   *
   * @param node The set-operation node.
   * @param params The parameter collector.
   * @returns The rendered statement.
   */
  protected compileSetOp(node: SetNode, params: Params): string {
    const keyword = ` ${this.setOperator(node.op)} `;
    const branches = node.branches.map((branch) => {
      const sql =
        branch.kind === "join_select"
          ? this.compileJoin(branch, params)
          : this.compileSelect(branch, params);
      const scoped = branch.orderBy.length > 0 || branch.limit !== undefined;
      return scoped ? `(${sql})` : sql;
    });
    let sql = branches.join(keyword);
    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map((t) => {
          const id =
            typeof t.column === "string"
              ? this.quoteId(t.column)
              : this.renderExpr(t.column, params, (k) => this.quoteId(k));
          return `${id} ${t.direction === "desc" ? "DESC" : "ASC"}`;
        })
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    if (node.limit !== undefined) sql += ` LIMIT ${params.bind(node.limit)}`;
    if (node.offset !== undefined) sql += ` OFFSET ${params.bind(node.offset)}`;
    return sql;
  }

  /**
   * Render a qualified `alias.column` ref as `"alias"."column"`, translating the
   * property name to the real column name for that alias's model.
   *
   * @param ref The `alias.property` reference (a bare name is left unqualified).
   * @param names The node's per-alias name maps, if any source renames columns.
   * @returns The quoted, qualified identifier.
   */
  private qualify(
    ref: string,
    names?: Readonly<Record<string, NameMap>> | undefined,
  ): string {
    const dot = ref.indexOf(".");
    if (dot === -1) return this.quoteId(ref);
    const alias = ref.slice(0, dot);
    const prop = ref.slice(dot + 1);
    return `${this.quoteId(alias)}.${this.columnId(prop, names?.[alias])}`;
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
    const mapped = names?.[prop];
    if (mapped !== undefined) return this.quoteId(mapped);
    const dot = prop.indexOf(".");
    // A dotted reference is a correlated one — `col("users.id")` inside a
    // subquery points at the outer query's table, and quoting it whole would
    // produce the identifier "users.id" instead of "users"."id".
    if (dot > 0 && dot < prop.length - 1) {
      return `${this.quoteId(prop.slice(0, dot))}.${this.quoteId(prop.slice(dot + 1))}`;
    }
    return this.quoteId(prop);
  }

  /**
   * Render a {@link SqlExpression} inline, binding the parameters it carries.
   *
   * This is what keeps `set({ attempts: sql.raw("attempts + 1") })` an expression
   * instead of a bound object: the fragment goes into the statement text, and
   * only a `sql.expr` template's interpolations become parameters.
   *
   * @param expr The branded expression.
   * @param params The parameter collector for the statement being compiled.
   * @param names The node's property → column map, for `sql.excluded`.
   * @returns The SQL text of the expression.
   */
  protected renderExpression(
    expr: SqlExpression,
    params: Params,
    names: NameMap | undefined,
  ): string {
    const token = expr.expression;
    if (typeof token === "string") return renderPortableToken(token, this.name);
    if ("raw" in token) return token.raw;
    if ("excluded" in token) {
      const name = names?.[token.excluded] ?? token.excluded;
      return renderExcluded(this.quoteId(name), name, this.name);
    }
    const parts = token.parts;
    let sql = parts[0] ?? "";
    for (let i = 1; i < parts.length; i++) {
      sql += `${params.bind(expr.params[i - 1])}${parts[i]}`;
    }
    return sql;
  }

  /** Render one write value: a SQL expression inline, anything else as a parameter. */
  protected renderValue(
    value: unknown,
    params: Params,
    names: NameMap | undefined,
  ): string {
    if (isSqlExpression(value)) return this.renderExpression(value, params, names);
    // A column reference written into a SET: `UPDATE ... SET tier = c.tier`.
    if (isExpression(value)) {
      return this.renderExpr(value.node, params, (k) => this.columnId(k, names));
    }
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
   * @returns The SQL text.
   */
  private compileSelect(node: SelectNode, params: Params): string {
    const names = node.names;
    const withClause = this.compileWith(node.with, params);
    let cols: string;
    if (node.aggregates.length > 0) {
      // Grouped/aggregate query: SELECT group cols + `FN(col) AS "alias"`.
      const groupSel = node.groupBy.map((c) => this.columnId(c, names));
      const aggSel = node.aggregates.map(
        (a) =>
          `${this.renderAggregate(a, params, names, codecEncoder(node.codecs))} AS ${this.quoteId(a.alias)}`,
      );
      cols = [...groupSel, ...aggSel].join(", ");
    } else {
      cols =
        node.columns === "*"
          ? "*"
          : node.columns.map((c) => this.columnId(c, names)).join(", ");
    }
    const computed = Object.entries(node.computed ?? {}).map(
      ([alias, expr]) =>
        `${this.renderExpr(expr, params, (k) => this.columnId(k, names))} AS ${this.quoteId(alias)}`,
    );
    if (computed.length > 0) cols = [cols, ...computed].join(", ");
    const from = node.alias
      ? `${this.quoteId(node.table)} AS ${this.quoteId(node.alias)}`
      : this.quoteId(node.table);
    let sql = `${withClause}SELECT ${node.distinct ? "DISTINCT " : ""}${cols} FROM ${from}`;

    const where = this.compileCondition(
      node.where,
      params,
      (k) => this.columnId(k, names),
      codecEncoder(node.codecs),
    );
    if (where) sql += ` WHERE ${where}`;

    if (node.groupBy.length > 0) {
      sql += ` GROUP BY ${node.groupBy.map((c) => this.columnId(c, names)).join(", ")}`;
    }

    const aggByAlias = new Map(node.aggregates.map((a) => [a.alias, a]));

    if (node.having) {
      const having = this.compileCondition(node.having, params, (key) => {
        const agg = aggByAlias.get(key);
        if (!agg) return this.columnId(key, names);
        return this.renderAggregate(agg, params, names, codecEncoder(node.codecs));
      });
      if (having) sql += ` HAVING ${having}`;
    }

    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map((t) => {
          const id =
            typeof t.column !== "string"
              ? this.renderExpr(t.column, params, (k) => this.columnId(k, names))
              : aggByAlias.has(t.column)
                ? this.quoteId(t.column)
                : this.columnId(t.column, names);
          return `${id} ${t.direction === "desc" ? "DESC" : "ASC"}`;
        })
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    if (node.limit !== undefined) sql += ` LIMIT ${params.bind(node.limit)}`;
    if (node.offset !== undefined) sql += ` OFFSET ${params.bind(node.offset)}`;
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
   * Compile an INSERT.
   *
   * Takes the cached fast path only when the statement text is a pure function of
   * its structure. A SQL expression among the values, or a conflict predicate,
   * makes the text depend on the values themselves — those compile uncached, in
   * SQL order, so placeholder positions stay correct.
   */
  private compileInsert(node: InsertNode, params: Params): string {
    if (node.fromSelect) {
      const target = node.fromSelect.columns
        .map((c) => this.columnId(c, node.names))
        .join(", ");
      const source = node.fromSelect.select as SelectNode | JoinNode | SetNode;
      const query =
        source.kind === "join_select"
          ? this.compileJoin(source, params)
          : source.kind === "set_op"
            ? this.compileSetOp(source, params)
            : this.compileSelect(source, params);
      const returning = this.compileReturning(node.returning, node.names);
      return `INSERT INTO ${this.quoteId(node.table)} (${target}) ${query}${returning}`;
    }
    const columns = insertColumns(node.values);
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
    const colSql = columns.map((c) => this.columnId(c, names)).join(", ");
    const rowsSql = node.values
      .map((row) => {
        const cells = columns.map((c) =>
          this.renderValue((row as Record<string, unknown>)[c] ?? null, params, names),
        );
        return `(${cells.join(", ")})`;
      })
      .join(", ");
    let sql = `INSERT INTO ${this.quoteId(node.table)} (${colSql}) VALUES ${rowsSql}`;
    if (node.onConflict) {
      const update = node.onConflict.update;
      const conflictCols = update === "nothing" ? [] : Object.keys(update);
      let cursor = 0;
      sql += this.renderConflict(
        node.onConflict,
        conflictCols,
        () => {
          const key = conflictCols[cursor++] as string;
          return this.renderValue(
            (update as Record<string, unknown>)[key],
            params,
            names,
          );
        },
        names,
        params,
        node.table,
      );
    }
    sql += this.compileReturning(node.returning, names);
    return sql;
  }

  /**
   * The INSERT SQL template for a given structure, cached across calls.
   *
   * The text depends only on (dialect, table, columns, row count, returning,
   * conflict shape) — never on the bound values — and placeholder positions are
   * deterministic from the counts (a fresh statement always starts binding at 1).
   * So a per-row insert loop compiles the string once and reuses it every row.
   */
  private insertTemplate(
    node: InsertNode,
    columns: readonly string[],
    conflictCols: readonly string[],
    params: Params,
  ): string {
    const returningKey =
      node.returning === null
        ? ""
        : node.returning === "*"
          ? "*"
          : node.returning.join(",");
    const conflictKey = node.onConflict
      ? `${node.onConflict.target.join(",")}>${node.onConflict.update === "nothing" ? "nothing" : conflictCols.join(",")}`
      : "";
    const key = `${this.name}|${node.table}|${columns.join(",")}|${node.values.length}|${returningKey}|${conflictKey}`;
    const cached = BaseDialect.insertTemplates.get(key);
    if (cached !== undefined) return cached;

    const names = node.names;
    const colSql = columns.map((c) => this.columnId(c, names)).join(", ");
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
        names,
        params,
        node.table,
      );
    }
    sql += this.compileReturning(node.returning, names);
    BaseDialect.insertTemplates.set(key, sql);
    return sql;
  }

  /**
   * Render the conflict-handling clause. Standard SQL (SQLite/PostgreSQL) uses
   * `ON CONFLICT (...) [WHERE predicate] DO NOTHING | DO UPDATE SET ... [WHERE ...]`;
   * MySQL overrides this.
   *
   * The index predicate is rendered before the `DO UPDATE` assignments because
   * that is where it sits in the statement, so its parameters bind first.
   *
   * @param onConflict The conflict clause from the node.
   * @param conflictCols The columns to overwrite on `DO UPDATE` (empty for nothing).
   * @param nextValue Yields the SQL for the next `DO UPDATE` assignment value.
   * @param names The node's property → column map, if any.
   * @param params The parameter collector, for the predicates.
   * @param table The table being written. `updateWhere` names it: a bare column
   *   there could also be the one of `excluded`, and PostgreSQL refuses it as
   *   ambiguous.
   * @returns The SQL text, leading space included.
   */
  protected renderConflict(
    onConflict: NonNullable<InsertNode["onConflict"]>,
    conflictCols: readonly string[],
    nextValue: () => string,
    names: NameMap | undefined,
    params: Params,
    table: string,
  ): string {
    const idFor = (key: string): string => this.columnId(key, names);
    const target = onConflict.target.map(idFor).join(", ");
    const indexWhere = this.compileCondition(onConflict.targetWhere, params, idFor);
    const targetSql = indexWhere ? `(${target}) WHERE ${indexWhere}` : `(${target})`;
    if (onConflict.update === "nothing") return ` ON CONFLICT ${targetSql} DO NOTHING`;
    const assignments = conflictCols
      .map((c) => `${idFor(c)} = ${nextValue()}`)
      .join(", ");
    let sql = ` ON CONFLICT ${targetSql} DO UPDATE SET ${assignments}`;
    const updateWhere = this.compileCondition(
      onConflict.updateWhere,
      params,
      (key) => `${this.quoteId(table)}.${idFor(key)}`,
    );
    if (updateWhere) sql += ` WHERE ${updateWhere}`;
    return sql;
  }

  private compileUpdate(node: UpdateNode, params: Params): string {
    const names = node.names;
    const sets = Object.entries(node.set)
      .map(
        ([col, value]) =>
          `${this.columnId(col, names)} = ${this.renderValue(value, params, names)}`,
      )
      .join(", ");
    let sql = `UPDATE ${this.quoteId(node.table)} SET ${sets}`;
    sql += this.compileExtraSources("FROM", node.from);
    const where = this.compileCondition(
      node.where,
      params,
      (k) => this.columnId(k, names),
      codecEncoder(node.codecs),
    );
    assertRestricted("UPDATE", node, where);
    if (where) sql += ` WHERE ${where}`;
    sql += this.compileReturning(node.returning, names);
    return sql;
  }

  private compileDelete(node: DeleteNode, params: Params): string {
    const names = node.names;
    let sql = `DELETE FROM ${this.quoteId(node.table)}`;
    sql += this.compileExtraSources("USING", node.using);
    const where = this.compileCondition(
      node.where,
      params,
      (k) => this.columnId(k, names),
      codecEncoder(node.codecs),
    );
    assertRestricted("DELETE", node, where);
    if (where) sql += ` WHERE ${where}`;
    sql += this.compileReturning(node.returning, names);
    return sql;
  }

  protected compileJoin(node: JoinNode, params: Params): string {
    const names = node.names;
    const cols = node.selections
      .map((s) => {
        const ref = `${s.alias}.${s.column}`;
        // `pick` projects one source flat, so the labels are the bare column
        // names a single-table shape needs, not the "alias.column" a composite
        // row is split by.
        const label = node.pick ? s.column : ref;
        return `${this.qualify(ref, names)} AS ${this.quoteId(label)}`;
      })
      .join(", ");
    let sql = `${this.compileWith(node.with, params)}SELECT ${cols} FROM ${this.quoteId(node.base.table)} AS ${this.quoteId(node.base.alias)}`;
    for (const j of node.joins) {
      const kw = j.kind === "left" ? "LEFT JOIN" : "INNER JOIN";
      const on = j.on
        .map(([l, r]) => `${this.qualify(l, names)} = ${this.qualify(r, names)}`)
        .join(" AND ");
      sql += ` ${kw} ${this.quoteId(j.table)} AS ${this.quoteId(j.alias)} ON ${on}`;
    }
    const where = this.compileCondition(
      node.where,
      params,
      (k) => this.qualify(k, names),
      codecEncoder(node.codecs),
    );
    if (where) sql += ` WHERE ${where}`;
    if (node.orderBy.length > 0) {
      const terms = node.orderBy
        .map(
          (t) =>
            `${this.qualify(t.ref, names)} ${t.direction === "desc" ? "DESC" : "ASC"}`,
        )
        .join(", ");
      sql += ` ORDER BY ${terms}`;
    }
    if (node.limit !== undefined) sql += ` LIMIT ${params.bind(node.limit)}`;
    if (node.offset !== undefined) sql += ` OFFSET ${params.bind(node.offset)}`;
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
    sources: readonly { readonly table: string; readonly alias: string }[] | undefined,
  ): string {
    if (!sources || sources.length === 0) return "";
    const list = sources
      .map((s) => `${this.quoteId(s.table)} AS ${this.quoteId(s.alias)}`)
      .join(", ");
    return ` ${keyword} ${list}`;
  }

  protected compileReturning(
    returning: readonly string[] | "*" | null,
    names?: NameMap | undefined,
  ): string {
    if (returning === null) return "";
    if (returning === "*") return " RETURNING *";
    return ` RETURNING ${returning.map((c) => this.columnId(c, names)).join(", ")}`;
  }

  /**
   * Compile a condition tree (fields / and / or / not) to SQL. `idFor` renders a
   * key to a quoted identifier — `quoteId` for single-table, `qualify` for joins —
   * so select/update/delete/join all share this one compiler.
   *
   * @returns The predicate, or an empty string when every row passes it.
   */
  protected compileCondition(
    node: CondNode | undefined,
    params: Params,
    idFor: (key: string) => string,
    encode: (key: string, value: unknown) => unknown = (_key, value) => value,
  ): string {
    if (!node) return "";
    const constant = constantCondition(node);
    if (constant !== undefined) return constant ? "" : ALWAYS_FALSE;
    switch (node.kind) {
      case "fields": {
        const conditions: string[] = [];
        for (const [key, value] of Object.entries(node.fields)) {
          const id = idFor(key);
          if (isExpression(value)) {
            // `where({ userId: col("users.id") })` — the value is another column,
            // not a parameter. Binding it would compare the column against the
            // string "users.id".
            conditions.push(
              this.compileExprOperator(
                id,
                "eq",
                this.renderExpr(value.node, params, idFor),
              ),
            );
          } else if (isOperatorObject(value)) {
            for (const [op, operand] of Object.entries(value)) {
              conditions.push(
                isExpression(operand)
                  ? this.compileExprOperator(
                      id,
                      op,
                      this.renderExpr(operand.node, params, idFor),
                    )
                  : this.compileOperator(
                      id,
                      op,
                      encodeOperand(op, operand, (v) => encode(key, v)),
                      params,
                    ),
              );
            }
          } else {
            // bare value → equality (null → IS NULL)
            const operand = encode(key, value);
            conditions.push(
              operand === null ? `${id} IS NULL` : `${id} = ${params.bind(operand)}`,
            );
          }
        }
        return conditions.join(" AND ");
      }
      case "and":
      case "or": {
        const sep = node.kind === "and" ? " AND " : " OR ";
        return node.parts
          .filter((part) => constantCondition(part) === undefined)
          .map((part) => `(${this.compileCondition(part, params, idFor, encode)})`)
          .join(sep);
      }
      case "not":
        return `NOT (${this.compileCondition(node.part, params, idFor, encode)})`;
      case "exists": {
        const select = node.select as SelectNode;
        this.checkSubquery(select);
        const keyword = node.negate ? "NOT EXISTS" : "EXISTS";
        return `${keyword} (${this.compileSelect(select, params)})`;
      }
      case "fullText":
        return this.compileFullText(node, params, idFor);
      case "compare": {
        const left = this.renderExpr(node.left, params, idFor);
        if (node.right.kind === "value") {
          return this.compileOperator(left, node.op, node.right.value, params);
        }
        return this.compileExprOperator(
          left,
          node.op,
          this.renderExpr(node.right, params, idFor),
        );
      }
    }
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
   * @param idFor Column-name resolver.
   * @returns The rendered condition.
   */
  protected compileFullText(
    node: Extract<CondNode, { kind: "fullText" }>,
    params: Params,
    idFor: (key: string) => string,
  ): string {
    const config = params.bind(node.language);
    return `${this.tsVector(node.columns, config, idFor)} @@ websearch_to_tsquery(${config}::regconfig, ${params.bind(node.term)})`;
  }

  /**
   * Render one side of a comparison.
   *
   * A column reference goes through `idFor`, so an explicit `.name()` mapping and
   * join qualification apply here exactly as they do in the object form of
   * `where` — `col()` is not a way around them. Only a `value` node binds.
   *
   * @param node The expression AST.
   * @param params The parameter collector.
   * @param idFor The identifier resolver for the enclosing statement.
   * @returns The SQL text of the expression.
   */
  /**
   * Render one aggregate call, its `FILTER` included.
   *
   * @param agg The aggregate term.
   * @param params The parameter collector.
   * @param names The node's column-name map.
   * @param encode Converts a filter operand for its column's custom type.
   * @returns The SQL text, without the alias.
   */
  private renderAggregate(
    agg: AggregateTerm,
    params: Params,
    names: NameMap | undefined,
    encode: ReturnType<typeof codecEncoder>,
  ): string {
    const operand = this.aggregateOperand(agg, params, names);
    const order = (agg.orderBy ?? [])
      .map((term) => {
        const id =
          typeof term.column === "string"
            ? this.columnId(term.column, names)
            : this.renderExpr(term.column, params, (k) => this.columnId(k, names));
        return `${id} ${term.direction === "desc" ? "DESC" : "ASC"}`;
      })
      .join(", ");
    const condition = this.compileCondition(
      agg.filter,
      params,
      (k) => this.columnId(k, names),
      encode,
    );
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
   * @param names The node's column-name map.
   * @returns The rendered operand.
   */
  private aggregateOperand(
    agg: AggregateTerm,
    params: Params,
    names: NameMap | undefined,
  ): string {
    if (agg.column === "*") return "*";
    if (typeof agg.column === "string") return this.columnId(agg.column, names);
    return this.renderExpr(agg.column, params, (k) => this.columnId(k, names));
  }

  private renderExpr(
    node: ExprNode,
    params: Params,
    idFor: (key: string) => string,
  ): string {
    switch (node.kind) {
      case "column":
        return idFor(node.name);
      case "value":
        return params.bind(node.value);
      case "fn": {
        const args = node.args.map((a) => this.renderExpr(a, params, idFor)).join(", ");
        return `${node.name}(${args})`;
      }
      case "case": {
        const branches = node.branches
          .map(
            (b) =>
              `WHEN ${this.compileCondition(b.when, params, idFor) || ALWAYS_TRUE} THEN ${this.renderExpr(b.result, params, idFor)}`,
          )
          .join(" ");
        const fallback =
          node.fallback === null
            ? ""
            : ` ELSE ${this.renderExpr(node.fallback, params, idFor)}`;
        return `CASE ${branches}${fallback} END`;
      }
      case "cast":
        return `CAST(${this.renderExpr(node.operand, params, idFor)} AS ${this.castTypeName(node.to)})`;
      case "scalar": {
        const select = node.select as SelectNode;
        this.checkSubquery(select);
        return `(${this.compileSelect(select, params)})`;
      }
      case "rank":
        return this.renderRank(node.columns, node.term, node.language, params, idFor);
      case "star":
        return "*";
      case "window": {
        const call = this.renderExpr(node.fn, params, idFor);
        const parts: string[] = [];
        if (node.partitionBy.length > 0) {
          parts.push(`PARTITION BY ${node.partitionBy.map(idFor).join(", ")}`);
        }
        if (node.orderBy.length > 0) {
          const terms = node.orderBy
            .map((t) => `${idFor(t.column)} ${t.direction === "desc" ? "DESC" : "ASC"}`)
            .join(", ");
          parts.push(`ORDER BY ${terms}`);
        }
        if (node.frame) parts.push(node.frame);
        return `${call} OVER (${parts.join(" ")})`;
      }
    }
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
   * @param idFor Column-name resolver.
   * @returns The rendered score expression.
   */
  protected renderRank(
    columns: readonly string[],
    term: string,
    language: string,
    params: Params,
    idFor: (key: string) => string,
  ): string {
    const config = params.bind(language);
    return `ts_rank(${this.tsVector(columns, config, idFor)}, websearch_to_tsquery(${config}::regconfig, ${params.bind(term)}))`;
  }

  /**
   * Build the `to_tsvector(...)` document out of the searched columns.
   *
   * `coalesce(col, '')` matters: in SQL a `NULL` anywhere in a concatenation makes
   * the whole document `NULL`, so one empty column would silently exclude the row.
   *
   * @param columns The columns making up the document.
   * @param config The already-bound placeholder for the text-search config.
   * @param idFor Column-name resolver.
   * @returns The rendered `to_tsvector(...)` call.
   */
  protected tsVector(
    columns: readonly string[],
    config: string,
    idFor: (key: string) => string,
  ): string {
    const document = columns.map((c) => `coalesce(${idFor(c)}, '')`).join(" || ' ' || ");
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
   * Compile a comparison whose right-hand side is another expression rather than
   * a bound value (`total > paid`, `lower(a) = lower(b)`).
   *
   * The list and null operators are excluded: `IN`, `BETWEEN` and `IS NULL` take
   * a value operand, and accepting an expression there would silently compile to
   * something else.
   *
   * @param left The rendered left-hand side.
   * @param op The operator name.
   * @param right The rendered right-hand side.
   * @returns The SQL text of the predicate.
   * @throws Error When the operator needs a value operand.
   */
  private compileExprOperator(left: string, op: string, right: string): string {
    switch (op) {
      case "eq":
        return `${left} = ${right}`;
      case "ne":
        return `${left} <> ${right}`;
      case "gt":
        return `${left} > ${right}`;
      case "gte":
        return `${left} >= ${right}`;
      case "lt":
        return `${left} < ${right}`;
      case "lte":
        return `${left} <= ${right}`;
      case "like":
        return `${left} LIKE ${right}`;
      case "ilike":
        return this.ilike(left, right);
      case "ieq":
        return `lower(${left}) = lower(${right})`;
      case "iContains":
        throw new Error(
          'The "iContains" operator matches a literal, so it takes a value, not an expression.',
        );
      case "contains":
      case "containedBy":
      case "overlaps":
        return `${left} ${this.arrayOperator(op)} ${right}`;
      default:
        throw new Error(`The "${op}" operator takes a value operand, not an expression.`);
    }
  }

  private compileOperator(
    id: string,
    op: string,
    operand: unknown,
    params: Params,
  ): string {
    switch (op) {
      case "eq":
        return operand === null ? `${id} IS NULL` : `${id} = ${params.bind(operand)}`;
      case "ne":
        return operand === null
          ? `${id} IS NOT NULL`
          : `${id} <> ${params.bind(operand)}`;
      case "gt":
        return `${id} > ${params.bind(operand)}`;
      case "gte":
        return `${id} >= ${params.bind(operand)}`;
      case "lt":
        return `${id} < ${params.bind(operand)}`;
      case "lte":
        return `${id} <= ${params.bind(operand)}`;
      case "like":
        return `${id} LIKE ${params.bind(operand)}`;
      case "ilike":
        return this.ilike(id, params.bind(operand));
      case "ieq":
        return operand === null
          ? `${id} IS NULL`
          : `lower(${id}) = lower(${params.bind(operand)})`;
      case "iContains":
        return this.ilikeEscaped(id, params.bind(`%${escapeLike(String(operand))}%`));
      case "contains":
        return `${id} ${this.arrayOperator("contains")} ${params.bind(operand)}`;
      case "containedBy":
        return `${id} ${this.arrayOperator("containedBy")} ${params.bind(operand)}`;
      case "overlaps":
        return `${id} ${this.arrayOperator("overlaps")} ${params.bind(operand)}`;
      case "in":
        return this.compileIn(id, operand, params, false);
      case "notIn":
        return this.compileIn(id, operand, params, true);
      case "between": {
        const [lo, hi] = operand as readonly [unknown, unknown];
        return `${id} BETWEEN ${params.bind(lo)} AND ${params.bind(hi)}`;
      }
      case "isNull":
        return operand ? `${id} IS NULL` : `${id} IS NOT NULL`;
      default:
        throw new Error(`Unknown operator ${JSON.stringify(op)}`);
    }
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
   * @param id The quoted column identifier being tested.
   * @param operand A list of values, or a {@link Subquery}.
   * @param params The parameter collector for the statement being compiled.
   * @param negate True for `NOT IN`.
   * @returns The SQL text of the predicate.
   */
  private compileIn(
    id: string,
    operand: unknown,
    params: Params,
    negate: boolean,
  ): string {
    const keyword = negate ? "NOT IN" : "IN";
    if (isSubquery(operand)) {
      this.checkSubquery(operand.node);
      return `${id} ${keyword} (${this.compileSelect(operand.node, params)})`;
    }
    const values = operand as readonly unknown[];
    if (values.length === 0) {
      // empty IN matches nothing; empty NOT IN matches everything
      return negate ? ALWAYS_TRUE : ALWAYS_FALSE;
    }
    const list = values.map((v) => params.bind(v)).join(", ");
    return `${id} ${keyword} (${list})`;
  }
}

/** SQLite dialect: `?` placeholders; `ILIKE` falls back to `LIKE` (ASCII-insensitive). */
export class SqliteDialect extends BaseDialect {
  readonly name = "sqlite" as const;

  /** SQLite has no arrays, so the ordered values travel through a JSON one. */
  protected override firstAggregate(
    operand: string,
    order: string,
    filter: string,
  ): string {
    return `json_extract(json_group_array(${operand} ORDER BY ${order})${filter}, '$[0]')`;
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
    sources: readonly { readonly table: string; readonly alias: string }[] | undefined,
  ): string {
    if (keyword === "USING" && sources && sources.length > 0) {
      throw new Error(
        'SQLite has no DELETE ... USING; filter with a subquery instead: where({ id: { in: select(Other, ["id"]).asSubquery("id") } }).',
      );
    }
    return super.compileExtraSources(keyword, sources);
  }

  /**
   * SQLite has no text-search engine, so the prebuilt substring fallback is
   * compiled instead. The rows are right; the ranking is what is missing.
   */
  protected override compileFullText(
    node: Extract<CondNode, { kind: "fullText" }>,
    params: Params,
    idFor: (key: string) => string,
  ): string {
    return this.compileCondition(node.fallback, params, idFor);
  }

  /** No text-search engine means no score: a constant, so ordering by it is inert. */
  protected override renderRank(): string {
    return "0";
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

  protected ilike(column: string, param: string): string {
    return `${column} LIKE ${param}`;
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

  protected override arrayOperator(op: "contains" | "containedBy" | "overlaps"): string {
    if (op === "contains") return "@>";
    if (op === "containedBy") return "<@";
    return "&&";
  }
}

/** Backtick-quoted identifier cache for MySQL (its quoting differs from the base). */
const mysqlQuotedIds = new Map<string, string>();

/**
 * MySQL dialect: `?` placeholders, backtick identifiers, `ON DUPLICATE KEY
 * UPDATE` for upsert, and case-insensitive `LIKE` (default collation). MySQL has
 * no `RETURNING`, so requesting it throws.
 */
export class MysqlDialect extends BaseDialect {
  readonly name = "mysql" as const;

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

  protected ilike(column: string, param: string): string {
    return `${column} LIKE ${param}`; // MySQL LIKE is case-insensitive by default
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
    sources: readonly { readonly table: string; readonly alias: string }[] | undefined,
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
    idFor: (key: string) => string,
  ): string {
    return this.compileCondition(node.fallback, params, idFor);
  }

  /** No `ts_rank` equivalent in scope: a constant, so ordering by it is inert. */
  protected override renderRank(): string {
    return "0";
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
    names: NameMap | undefined,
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
