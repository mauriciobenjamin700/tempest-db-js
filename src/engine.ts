/**
 * tempest-db-js — Phase 4b: engine, session, real execution.
 *
 * Async by default (`createEngine`), with an optional sync engine for SQLite
 * (`createSyncEngine`). The database is identified by its URL (Phase 4a's
 * `parseDatabaseUrl`); the dialect compiles the builder AST to `{ sql, params }`
 * (Phase 4a's `getDialect`); a driver runs it; rows are coerced back to native
 * types via `coerceRow` (the serialization layer).
 *
 * SQLite execution is real and tested here through Node's built-in `node:sqlite`.
 * `better-sqlite3` and `postgres` (postgres.js) are lazy-loaded peer drivers.
 */

import { createRequire } from "node:module";
import { CalendarDate } from "./calendar-date.js";
import { col, fn } from "./conditions.js";
import { type BaseDialect, getDialect } from "./dialect.js";
import {
  type ExplainOptions,
  type ExplainReport,
  type RecordedStatement,
  buildReport,
} from "./explain.js";
import { type ModelClass, columnNamesOf, columnsOf } from "./index.js";
import type { JoinBuilder, JoinNode } from "./join.js";
import type {
  InsertBuilder,
  InsertNode,
  UpdateBuilder,
  UpdateNode,
} from "./mutations.js";
import { inexactDigits, mayBeRounded, narrowInteger, narrowIntegers } from "./numbers.js";
import { OpenCursors } from "./open-cursors.js";
import { createPostgresDriver } from "./postgres-driver.js";
import { type RowQuery, aliasShapes } from "./projection.js";
import { type SelectBuilder, select } from "./query.js";
import { engineClosed } from "./row-feed.js";
import { ValidationError, coerceAliasedRow, coerceRow } from "./serialize.js";
import { SessionStream } from "./session-stream.js";
import type { SetBuilder } from "./setops.js";
import { queueSqlite } from "./sqlite-queue.js";
import {
  TransactionBlock,
  TransactionError,
  type TransactionScope,
  type TransactionStream,
  findTransaction,
  runInTransaction,
} from "./transaction-context.js";
import { endedByDatabase, watchTransaction } from "./transaction-watch.js";
import { UnitOfWork } from "./unit-of-work.js";
import { type Dialect, type ParsedDatabaseUrl, parseDatabaseUrl } from "./url.js";

/** A synchronous `require`, usable from both ESM and CJS builds. */
const nodeRequire = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// driver layer
// ---------------------------------------------------------------------------

/** The outcome of running one statement. */
export interface DriverResult {
  /** Returned rows (SELECT or `RETURNING`); empty otherwise. */
  readonly rows: Record<string, unknown>[];
  /** Rows affected by an INSERT/UPDATE/DELETE. */
  readonly changes: number;
  /**
   * What the server says it did, when the driver reports it.
   *
   * It is how PostgreSQL tells that a `COMMIT` was refused: with no error, and
   * `ROLLBACK` here.
   */
  readonly command?: string | undefined;
}

/** A synchronous driver (SQLite). */
export interface SyncDriver {
  execute(sql: string, params: readonly unknown[]): DriverResult;
  /** Lazily iterate rows (for `.stream()`), if the driver supports it. */
  iterate?(
    sql: string,
    params: readonly unknown[],
  ): IterableIterator<Record<string, unknown>>;
  /**
   * Whether the connection has a transaction open.
   *
   * SQLite ends one on its own for some errors. A driver that cannot tell leaves the
   * rest of the block to be saved statement by statement.
   */
  inTransaction?(): boolean;
  close(): void;
}

/** An asynchronous driver (PostgreSQL, or an async-wrapped SQLite). */
export interface AsyncDriver {
  execute(sql: string, params: readonly unknown[]): Promise<DriverResult>;
  /** Lazily iterate rows (for `.stream()`), if the driver supports it. */
  iterate?(
    sql: string,
    params: readonly unknown[],
  ): AsyncIterableIterator<Record<string, unknown>>;
  /**
   * Reserve a single pinned connection for the duration of a transaction.
   * Pooled drivers (PostgreSQL) MUST implement this so `BEGIN`/`COMMIT` and the
   * statements between them all run on the same connection. Single-connection
   * drivers may omit it — `transaction` then runs on the shared handle, and nothing
   * keeps concurrent callers out of it.
   */
  reserve?(): Promise<ReservedAsyncDriver>;
  close(): Promise<void>;
}

/** An {@link AsyncDriver} pinned to one connection, used inside a transaction. */
export interface ReservedAsyncDriver extends AsyncDriver {
  /** Return the pinned connection to the pool. */
  release(): Promise<void>;
}

/**
 * Encode a JS value into something a SQLite driver can bind.
 *
 * SQLite stores a date as text and compares it as text, so a `date` is always
 * written as midnight of its day: the form rows already have, and the only one two
 * rows of the same day share.
 */
function encodeSqliteParam(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof CalendarDate) return `${value.toDay()}T00:00:00.000Z`;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return value;
  if (typeof value === "object") return JSON.stringify(value);
  return value; // number, bigint, string
}

/** A prepared statement of `node:sqlite`, and how it reads integers. */
interface NodeStatement {
  // biome-ignore lint/suspicious/noExplicitAny: node:sqlite StatementSync has no shipped types here.
  readonly stmt: any;
  /** Whether it returns rows, which decides between `all()` and `run()`. */
  readonly reader: boolean;
  /** Whether integers come as `bigint`, to be narrowed here. */
  exact: boolean;
}

/** Make a statement return exact integers from now on. */
function readExactly(prepared: NodeStatement): void {
  prepared.stmt.setReadBigInts(true);
  prepared.exact = true;
}

/** SQLite driver backed by Node's built-in `node:sqlite` (zero install). */
export class NodeSqliteDriver implements SyncDriver {
  // biome-ignore lint/suspicious/noExplicitAny: node:sqlite DatabaseSync has no shipped types here.
  private readonly db: any;
  /**
   * Prepared-statement cache keyed by SQL text. tempest-db-js always
   * parameterizes, so a query shape maps to one stable SQL string — reusing the
   * compiled statement avoids re-`prepare()` on every call (the dominant cost of
   * per-row inserts and point lookups).
   */
  private readonly statements = new Map<string, NodeStatement>();
  private readonly cursors = new OpenCursors();
  private closed = false;

  // biome-ignore lint/suspicious/noExplicitAny: accept an already-open DatabaseSync handle.
  constructor(database: any) {
    this.db = database;
  }

  /**
   * Open a `node:sqlite` database at the given path (or `:memory:`).
   *
   * @param path The database file, or `":memory:"`.
   * @param options Passed straight to `DatabaseSync` (`readOnly`, `timeout`, …).
   * @returns A driver over the open handle.
   */
  static open(
    path: string,
    options?: Readonly<Record<string, unknown>>,
  ): NodeSqliteDriver {
    // Lazy require so importing tempest-db-js never forces the built-in module to load.
    const { DatabaseSync } = nodeRequire("node:sqlite") as {
      DatabaseSync: new (path: string, options?: Record<string, unknown>) => unknown;
    };
    return new NodeSqliteDriver(
      options ? new DatabaseSync(path, { ...options }) : new DatabaseSync(path),
    );
  }

  /** Return the cached prepared statement for `sql`, preparing it on first use. */
  private prepare(sql: string): NodeStatement {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const stmt = this.db.prepare(sql);
    const reader: boolean = stmt.columns ? stmt.columns().length > 0 : returnsRows(sql);
    const prepared: NodeStatement = { stmt, reader, exact: false };
    if (/\breturning\b/i.test(sql)) readExactly(prepared);
    this.statements.set(sql, prepared);
    return prepared;
  }

  execute(sql: string, params: readonly unknown[]): DriverResult {
    const prepared = this.prepare(sql);
    const bound = params.map(encodeSqliteParam);
    if (prepared.reader) return { rows: this.read(prepared, bound), changes: 0 };
    const info = prepared.stmt.run(...bound);
    return { rows: [], changes: Number(info.changes ?? 0) };
  }

  /**
   * Read every row, with exact integers.
   *
   * `node:sqlite` refuses to round an integer beyond 2^53: it throws. Asking for
   * exact ones from the start would make a `bigint` of every integer of every
   * query, so a query runs plainly until the first time that happens, and exactly
   * from there on. A write with `RETURNING` cannot run twice, so that one never
   * runs plainly.
   */
  private read(prepared: NodeStatement, bound: unknown[]): Record<string, unknown>[] {
    if (!prepared.exact) {
      try {
        return prepared.stmt.all(...bound);
      } catch (error) {
        if ((error as { code?: unknown }).code !== "ERR_OUT_OF_RANGE") throw error;
        readExactly(prepared);
      }
    }
    return prepared.stmt.all(...bound).map(narrowIntegers);
  }

  /**
   * Read rows one by one.
   *
   * The statement is not the cached one: it stays busy until the last row, and
   * running the same query meanwhile would reset it or be refused.
   */
  iterate(
    sql: string,
    params: readonly unknown[],
  ): IterableIterator<Record<string, unknown>> {
    return this.cursors.read(() => {
      const stmt = this.db.prepare(sql);
      stmt.setReadBigInts(true);
      return stmt.iterate(...params.map(encodeSqliteParam));
    });
  }

  /**
   * Whether a transaction is open.
   *
   * Before Node 22.16 `node:sqlite` does not say it, so it is found out by opening one,
   * which SQLite refuses inside of another.
   */
  inTransaction(): boolean {
    if (typeof this.db.isTransaction === "boolean") return this.db.isTransaction;
    try {
      this.db.exec("BEGIN");
    } catch {
      return true;
    }
    this.db.exec("ROLLBACK");
    return false;
  }

  /** Close the database, ending what is still being read. Again does nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cursors.close();
    this.statements.clear();
    this.db.close();
  }
}

/**
 * SQLite driver backed by the `better-sqlite3` peer dependency.
 *
 * Selected with `{ driver: "better-sqlite3" }` or the URL suffix
 * `sqlite+better-sqlite3://…`; the built-in `node:sqlite` stays the default, so
 * nothing has to be installed to use SQLite. Pick this one when the service
 * already runs on better-sqlite3, or needs what it exposes and `node:sqlite`
 * does not — `pragma()`, loadable extensions, its own WAL helpers.
 *
 * Row shape matches {@link NodeSqliteDriver}: plain objects, BLOBs as `Buffer`
 * (a `Uint8Array` subclass), which is what `coerceRow` already expects.
 */
export class BetterSqliteDriver implements SyncDriver {
  // biome-ignore lint/suspicious/noExplicitAny: the peer dep's types are optional here.
  private readonly db: any;
  /** Prepared-statement cache keyed by SQL text — see {@link NodeSqliteDriver}. */
  // biome-ignore lint/suspicious/noExplicitAny: see above.
  private readonly statements = new Map<string, any>();
  /** The cached statements that read integers as `bigint`, to be narrowed here. */
  private readonly exact = new WeakSet<object>();
  private readonly cursors = new OpenCursors();

  // biome-ignore lint/suspicious/noExplicitAny: accept an already-open Database handle.
  constructor(database: any) {
    this.db = database;
  }

  /**
   * Open a `better-sqlite3` database at the given path (or `":memory:"`).
   *
   * @param path The database file, or `":memory:"`.
   * @param options Passed straight to `new Database()` (`readonly`, `timeout`, …).
   * @returns A driver over the open handle.
   * @throws If `better-sqlite3` is not installed — it is an optional peer
   *   dependency, so the error names the package to install.
   */
  static open(
    path: string,
    options?: Readonly<Record<string, unknown>>,
  ): BetterSqliteDriver {
    let Database: new (path: string, options?: Record<string, unknown>) => unknown;
    try {
      const mod = nodeRequire("better-sqlite3") as
        | { default?: typeof Database }
        | typeof Database;
      Database = ((mod as { default?: typeof Database }).default ??
        mod) as typeof Database;
    } catch (cause) {
      throw new Error(
        'The "better-sqlite3" driver requires the better-sqlite3 package: npm install better-sqlite3',
        { cause },
      );
    }
    return new BetterSqliteDriver(
      options ? new Database(path, { ...options }) : new Database(path),
    );
  }

  /** Return the cached prepared statement for `sql`, preparing it on first use. */
  // biome-ignore lint/suspicious/noExplicitAny: statement type is optional here.
  private prepare(sql: string): any {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const stmt = this.db.prepare(sql);
    if (stmt.reader && !stmt.readonly) this.readExactly(stmt);
    this.statements.set(sql, stmt);
    return stmt;
  }

  execute(sql: string, params: readonly unknown[]): DriverResult {
    const stmt = this.prepare(sql);
    const bound = params.map(encodeSqliteParam);
    if (stmt.reader) return { rows: this.read(stmt, bound), changes: 0 };
    const info = stmt.run(...bound);
    return { rows: [], changes: Number(info.changes ?? 0) };
  }

  /** Make a statement return exact integers from now on. */
  // biome-ignore lint/suspicious/noExplicitAny: statement type is optional here.
  private readExactly(stmt: any): void {
    stmt.safeIntegers(true);
    this.exact.add(stmt);
  }

  /**
   * Read every row, with exact integers.
   *
   * `better-sqlite3` rounds an integer beyond 2^53 without saying so. As in
   * {@link NodeSqliteDriver}, a query runs plainly until one shows up, and exactly
   * from there on; a write with `RETURNING` cannot run twice, so that one never
   * runs plainly.
   */
  // biome-ignore lint/suspicious/noExplicitAny: statement type is optional here.
  private read(stmt: any, bound: unknown[]): Record<string, unknown>[] {
    if (!this.exact.has(stmt)) {
      const rows: Record<string, unknown>[] = stmt.all(...bound);
      if (!mayBeRounded(rows)) return rows;
      this.readExactly(stmt);
    }
    return stmt.all(...bound).map(narrowIntegers);
  }

  /**
   * Read rows one by one.
   *
   * The statement is not the cached one: it stays busy until the last row, and
   * running the same query meanwhile would reset it or be refused.
   */
  iterate(
    sql: string,
    params: readonly unknown[],
  ): IterableIterator<Record<string, unknown>> {
    return this.cursors.read(() =>
      this.db
        .prepare(sql)
        .safeIntegers(true)
        .iterate(...params.map(encodeSqliteParam)),
    );
  }

  /** Whether a transaction is open. */
  inTransaction(): boolean {
    return this.db.inTransaction;
  }

  /** Close the database, ending what is still being read. */
  close(): void {
    this.cursors.close();
    this.statements.clear();
    this.db.close();
  }
}

/** What may come before the first keyword of a statement. */
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/**
 * Tell by its text whether a statement returns rows.
 *
 * For a Node whose `node:sqlite` cannot say it (before 22.16). `all()` or `run()`
 * has to be chosen up front, and getting it wrong is silent: a query sent through
 * `run()` reports zero rows instead of failing. So the list covers every
 * row-producing form, not only `SELECT`.
 */
function returnsRows(sql: string): boolean {
  return (
    /^(select|with|values|table|pragma|explain)\b/i.test(
      sql.replace(LEADING_COMMENTS, ""),
    ) || /\breturning\b/i.test(sql)
  );
}

// ---------------------------------------------------------------------------
// executable builders & row extraction
// ---------------------------------------------------------------------------

/* biome-ignore lint/suspicious/noExplicitAny: builder generics are irrelevant to execution dispatch. */
type AnySelect = SelectBuilder<any, any, any>;
/* biome-ignore lint/suspicious/noExplicitAny: see above. */
type AnyInsert = InsertBuilder<any, any, any>;
/* biome-ignore lint/suspicious/noExplicitAny: only the guarded flag matters. */
type GuardedUpdate = UpdateBuilder<any, true, any>;
/* biome-ignore lint/suspicious/noExplicitAny: only the guarded flag matters. */
type GuardedDelete = import("./mutations.js").DeleteBuilder<any, true, any>;
/* biome-ignore lint/suspicious/noExplicitAny: join sources are irrelevant to dispatch. */
type AnyJoin = JoinBuilder<any>;
/* biome-ignore lint/suspicious/noExplicitAny: the row type is irrelevant to dispatch. */
type AnySet = SetBuilder<any>;

/**
 * A builder that is safe to execute. UPDATE/DELETE are accepted only once
 * guarded (after `.where()` or `.unguarded()`) — an unguarded full-table write
 * is a compile error at the execution boundary.
 */
export type Executable =
  | AnySelect
  | AnyInsert
  | GuardedUpdate
  | GuardedDelete
  | AnyJoin
  | AnySet;

/** The element type a builder yields on execution. */
export type RowOf<B> = B extends { readonly __row: infer R } ? R : never;

/** Internals shared between single-table builders, read structurally at runtime. */
interface SingleBuilder {
  readonly node: Parameters<BaseDialect["compile"]>[0];
  readonly source: ModelClass;
}

/** Internals of a join builder, read structurally at runtime. */
interface JoinRunnable {
  readonly node: JoinNode;
  readonly sources: Readonly<Record<string, ModelClass>>;
}

/** The `numeric` columns of each model, by property name. */
const numericColumns = new WeakMap<ModelClass, readonly string[]>();

/** The `numeric` columns of a model, looked up once. */
function numericsOf(model: ModelClass): readonly string[] {
  let names = numericColumns.get(model);
  if (!names) {
    names = Object.entries(columnsOf(model))
      .filter(([, column]) => column.type.kind === "numeric")
      .map(([name]) => name);
    numericColumns.set(model, names);
  }
  return names;
}

/** Every set of column values a write carries. */
function writtenRows(node: InsertNode | UpdateNode): readonly Record<string, unknown>[] {
  if (node.kind === "update") return [node.set];
  const update = node.onConflict?.update;
  return update && update !== "nothing" ? [...node.values, update] : node.values;
}

/**
 * Compile a builder's statement.
 *
 * On SQLite, a write is checked first for a decimal it would round: the column
 * promises an exact one, and the database says nothing when it is not.
 *
 * @param dialect The dialect to compile for.
 * @param builder The builder to run.
 * @returns The statement and its parameters.
 * @throws ValidationError When SQLite cannot hold a `numeric` value exactly.
 */
function compileFor(
  dialect: BaseDialect,
  builder: unknown,
): ReturnType<BaseDialect["compile"]> {
  const { node, source } = builder as SingleBuilder;
  if (dialect.name === "sqlite" && (node.kind === "insert" || node.kind === "update")) {
    const issues: string[] = [];
    for (const name of numericsOf(source)) {
      for (const row of writtenRows(node)) {
        const digits = inexactDigits(row[name]);
        if (digits === null) continue;
        issues.push(
          `"${name}" got ${JSON.stringify(row[name])}, which has ${digits} significant digits; SQLite keeps 15 of a decimal and would round it. Store it as text, or as an integer in its smallest unit.`,
        );
      }
    }
    if (issues.length > 0) throw new ValidationError(source.tablename, issues);
  }
  return dialect.compile(node);
}

/** Split one flat `alias.column` row into a coerced composite `{ alias: {...} }`. */
function splitJoinRow(
  node: JoinNode,
  sources: Readonly<Record<string, ModelClass>>,
  raw: Record<string, unknown>,
  dialect: Dialect,
): Record<string, unknown> {
  const leftAliases = new Set(
    node.joins.filter((j) => j.kind === "left").map((j) => j.alias),
  );
  const out: Record<string, unknown> = {};
  for (const [alias, model] of Object.entries(sources)) {
    const sub: Record<string, unknown> = {};
    const names = columnNamesOf(model);
    let allNull = true;
    for (const colName of Object.keys(columnsOf(model))) {
      const value = raw[`${alias}.${colName}`];
      if (value !== null && value !== undefined) allNull = false;
      sub[names?.[colName] ?? colName] = value;
    }
    out[alias] =
      leftAliases.has(alias) && allNull ? null : coerceRow(model, sub, dialect);
  }
  return out;
}

/** Coerce one raw driver row into the builder's native row shape. */
function coerceOne(
  builder: unknown,
  raw: Record<string, unknown>,
  dialect: Dialect,
): unknown {
  const { node } = builder as { node: { kind: string; pick?: string } };
  if (node.kind === "join_select") {
    const b = builder as unknown as JoinRunnable;
    // `pick` asked for one source, flat: coerce it like a single-table row
    // instead of splitting the composite.
    if (node.pick) {
      const model = b.sources[node.pick];
      if (model) return coerceRow(model, raw, dialect);
    }
    return splitJoinRow(b.node, b.sources, raw, dialect);
  }
  const b = builder as unknown as SingleBuilder;
  if (node.kind === "select" || node.kind === "set_op") {
    const aliases = aliasShapes(b.node as RowQuery);
    if (aliases.length > 0) return coerceAliasedRow(b.source, aliases, raw, dialect);
  }
  return coerceRow(b.source, raw, dialect);
}

/** Coerce raw driver rows into the builder's native row shape. */
function mapRows(
  builder: unknown,
  raw: Record<string, unknown>[],
  dialect: Dialect,
): unknown[] {
  return raw.map((r) => coerceOne(builder, r, dialect));
}

// ---------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------

/** Raised by `.one()` when the row count is not exactly one. */
export class NoResultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoResultError";
  }
}

/**
 * Raised when the driver rejects a statement. Wraps the original driver error
 * and attaches the offending SQL and its bound parameters, so a failure points
 * at the exact query instead of an opaque driver message.
 *
 * The message has the SQL and how many parameters it took, never their values: messages
 * end up in logs and error trackers, and the parameters of a sign-up are an email and a
 * password hash. Read `params` to see them.
 */
export class QueryExecutionError extends Error {
  constructor(
    /** The original error thrown by the driver. */
    override readonly cause: unknown,
    /** The SQL that failed. */
    readonly sql: string,
    /** The bound parameters, in order. */
    readonly params: readonly unknown[],
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Query failed: ${reason}\n  SQL: ${sql}\n  parameters: ${params.length} (see error.params)`,
    );
    this.name = "QueryExecutionError";
  }
}

/**
 * A hook invoked for every statement a session runs (query logging / tracing).
 * Errors thrown by the logger are ignored so logging never breaks execution.
 */
export type QueryLogger = (event: {
  readonly sql: string;
  readonly params: readonly unknown[];
}) => void;

/**
 * What a statement did, reported **after** it ran.
 *
 * `onQuery` fires before execution, so it cannot time anything; this is the other
 * half. It fires on the failure path too, with `error` set — a slow statement that
 * then fails is exactly the one worth seeing.
 */
export interface QueryEndEvent {
  /** The statement text. */
  readonly sql: string;
  /** The bound parameters, in placeholder order. */
  readonly params: readonly unknown[];
  /** Wall-clock time the driver took, in milliseconds. */
  readonly durationMs: number;
  /** Rows returned (a SELECT or `RETURNING`), or rows affected by a write. */
  readonly rowCount: number;
  /** The driver's error, when the statement failed. */
  readonly error?: unknown;
}

/**
 * Called after every statement, with its duration.
 *
 * Errors thrown by the hook are ignored, like {@link QueryLogger}.
 */
export type QueryEndLogger = (event: QueryEndEvent) => void;

/** The per-statement hooks a session carries. */
export interface QueryHooks {
  /** Called before a statement runs. */
  readonly onQuery?: QueryLogger | undefined;
  /** Called after a statement runs, with its duration. */
  readonly onQueryEnd?: QueryEndLogger | undefined;
  /** When set, `onQueryEnd` fires only for statements at least this slow (ms). */
  readonly slowQueryMs?: number | undefined;
}

/**
 * Run a logging hook without letting its failure break the statement it reports.
 *
 * A hook that turns out to be `async` fails after it returned, as a rejection
 * nobody is waiting for, and Node ends the process for that; so it is caught too.
 *
 * @param hook Calls the hook.
 */
function callHook(hook: () => unknown): void {
  try {
    const outcome: unknown = hook();
    if (outcome instanceof Promise) outcome.catch(() => undefined);
  } catch {
    return;
  }
}

/** Report a statement that is about to run. */
function emitLog(
  hooks: QueryHooks | undefined,
  sql: string,
  params: readonly unknown[],
): void {
  const logger = hooks?.onQuery;
  if (logger) callHook(() => logger({ sql, params }));
}

/** Read a monotonic clock, in milliseconds. */
function now(): number {
  return performance.now();
}

/**
 * Invoke the end-of-statement hook.
 *
 * @param hooks The session's hooks.
 * @param event What the statement did.
 */
function emitQueryEnd(hooks: QueryHooks | undefined, event: QueryEndEvent): void {
  const logger = hooks?.onQueryEnd;
  if (!logger) return;
  const threshold = hooks?.slowQueryMs;
  if (threshold !== undefined && event.durationMs < threshold) return;
  callHook(() => logger(event));
}

/** Rows a driver result reports — returned rows, or rows affected by a write. */
function resultRowCount(result: DriverResult): number {
  return result.rows.length > 0 ? result.rows.length : result.changes;
}

function firstScalar(row: Record<string, unknown> | undefined): unknown {
  if (!row) return null;
  const keys = Object.keys(row);
  return keys.length > 0 ? row[keys[0] as string] : null;
}

/** Synchronous result view over already-fetched rows. */
export class SyncResult<Row> {
  constructor(
    private readonly rows: Row[],
    private readonly changes: number,
  ) {}

  all(): Row[] {
    return this.rows;
  }
  first(): Row | null {
    return this.rows[0] ?? null;
  }
  one(): Row {
    if (this.rows.length !== 1) {
      throw new NoResultError(`expected exactly one row, got ${this.rows.length}`);
    }
    return this.rows[0] as Row;
  }
  oneOrNull(): Row | null {
    if (this.rows.length > 1) {
      throw new NoResultError(`expected at most one row, got ${this.rows.length}`);
    }
    return this.rows[0] ?? null;
  }
  scalar(): unknown {
    return firstScalar(this.rows[0] as Record<string, unknown> | undefined);
  }
  scalars(): unknown[] {
    return this.rows.map((r) => firstScalar(r as Record<string, unknown>));
  }
  rowsAffected(): number {
    return this.changes;
  }
}

/**
 * Asynchronous result view (terminals return Promises).
 *
 * The statement is already running when this object exists; every method reads the
 * same outcome, so calling two of them does not run it twice. Awaiting the object
 * itself waits for the statement and gives the {@link SyncResult}, which is what a
 * write nobody reads the result of needs: without it, `await session.execute(…)`
 * would neither wait for the statement nor report its failure.
 */
export class AsyncResult<Row> implements PromiseLike<SyncResult<Row>> {
  constructor(private readonly inner: Promise<SyncResult<Row>>) {}

  /** Wait for the statement; what `await` calls. */
  // biome-ignore lint/suspicious/noThenProperty: being awaitable is the point.
  then<Done = SyncResult<Row>, Failed = never>(
    onFulfilled?: ((result: SyncResult<Row>) => Done | PromiseLike<Done>) | null,
    onRejected?: ((reason: unknown) => Failed | PromiseLike<Failed>) | null,
  ): Promise<Done | Failed> {
    return this.inner.then(onFulfilled, onRejected);
  }

  async all(): Promise<Row[]> {
    return (await this.inner).all();
  }
  async first(): Promise<Row | null> {
    return (await this.inner).first();
  }
  async one(): Promise<Row> {
    return (await this.inner).one();
  }
  async oneOrNull(): Promise<Row | null> {
    return (await this.inner).oneOrNull();
  }
  async scalar(): Promise<unknown> {
    return (await this.inner).scalar();
  }
  async scalars(): Promise<unknown[]> {
    return (await this.inner).scalars();
  }
  async rowsAffected(): Promise<number> {
    return (await this.inner).rowsAffected();
  }
}

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

/** Why `beginNested` cannot run where it was called. */
const NO_OPEN_TRANSACTION =
  "beginNested() needs an open transaction: a savepoint only exists inside one. Call it on the session a transaction() block gives you, or use transaction() here.";

/**
 * Add to what the driver rejected a statement with which statement it was.
 *
 * A {@link TransactionError} already says what is wrong, and it is not the statement.
 */
function describeFailure(
  error: unknown,
  sql: string,
  params: readonly unknown[],
): QueryExecutionError | TransactionError {
  return error instanceof TransactionError
    ? error
    : new QueryExecutionError(error, sql, params);
}

/**
 * Refuse a promise as the outcome of a synchronous block.
 *
 * An `async` function returns at its first `await`, so a synchronous transaction
 * would commit there and leave the rest of the function outside of it.
 *
 * @param out What the block returned.
 * @returns The same value, when it is not a promise.
 * @throws TransactionError When it is one.
 */
function assertSynchronous<T>(out: T): T {
  if (!(out instanceof Promise)) return out;
  out.catch(() => undefined);
  throw new TransactionError(
    "A synchronous transaction cannot run an async function: it would commit at the first await. Use createEngine() for async code.",
  );
}

/**
 * True when a builder asks for `RETURNING` on a dialect that has none, so the
 * session must insert and read the row back instead of compiling one statement.
 */
function needsInsertReadBack(
  dialect: BaseDialect,
  node: Parameters<BaseDialect["compile"]>[0],
): node is InsertNode {
  return dialect.name === "mysql" && node.kind === "insert" && node.returning !== null;
}

/** The model's single primary-key property name, for the insert read-back. */
function singlePrimaryKey(model: ModelClass): string {
  const keys = Object.entries(columnsOf(model))
    .filter(([, column]) => column.flags.primaryKey)
    .map(([name]) => name);
  if (keys.length !== 1) {
    throw new Error(
      `${model.tablename} needs exactly one primary key to read an insert back on a dialect without RETURNING; found ${keys.length}.`,
    );
  }
  return keys[0] as string;
}

/** Reject a `raw()` call whose parameters are not an array. */
function assertRawParams(params: readonly unknown[]): void {
  if (!Array.isArray(params)) {
    throw new TypeError(
      "session.raw(sql, params) takes an array of bound parameters — never interpolate values into the SQL string.",
    );
  }
}

/**
 * A transaction isolation level, in the SQL standard's names.
 *
 * The database's default is what you get without asking: `read committed` on
 * PostgreSQL and MySQL's `repeatable read`. SQLite has only `serializable`.
 */
export type IsolationLevel =
  | "read uncommitted"
  | "read committed"
  | "repeatable read"
  | "serializable";

/** Characteristics for one transaction block. */
export interface TransactionOptions {
  /**
   * The isolation level for this block.
   *
   * Raising it is how the queue and outbox patterns get their invariants: under
   * `read committed` two workers can both pass the same check before either
   * commits. Asking for a level a dialect does not implement throws.
   */
  readonly isolation?: IsolationLevel;
  /**
   * Open the block read-only, so the database itself rejects a write in it.
   * PostgreSQL and MySQL only; SQLite throws.
   */
  readonly readOnly?: boolean;
}

/**
 * Refuse transaction characteristics on a block that is only joining an outer one.
 *
 * Isolation is fixed when the transaction opens; asking for it on a nested block
 * cannot take effect, and silently ignoring the request would leave the caller
 * believing they got a guarantee they do not have.
 *
 * @param options The options passed to the nested call.
 * @throws Error When any characteristic was requested.
 */
function assertNoNestedOptions(options?: TransactionOptions): void {
  if (options?.isolation || options?.readOnly) {
    throw new Error(
      "Transaction characteristics can only be set on the outermost transaction() — a nested block joins the one already open.",
    );
  }
}

/** A synchronous unit of work (SQLite). */
export class SyncSession {
  constructor(
    private readonly driver: SyncDriver,
    private readonly dialect: BaseDialect,
    /** Optional per-statement hooks (query tracing and timing). */
    private readonly hooks?: QueryHooks,
  ) {}

  /** The transaction this session is bound to, on the one a block receives. */
  private block: TransactionBlock | undefined;

  /** The session of the block open on this one, while there is one. */
  private scoped: SyncSession | undefined;

  /** A session bound to a block. */
  private within(block: TransactionBlock): SyncSession {
    const driver: SyncDriver = watchTransaction(this.driver);
    const bound = new SyncSession(driver, this.dialect, this.hooks);
    bound.block = block;
    return bound;
  }

  /** The session that does the work: the open block's, or this one. */
  private active(): SyncSession {
    return this.scoped ?? this;
  }

  /** Run one statement, unless the block this session belongs to ended. */
  private exec(sql: string, params: readonly unknown[]): DriverResult {
    this.block?.assertUsable();
    return this.run(sql, params);
  }

  /** Log, run, time, and error-wrap one raw statement. */
  private run(sql: string, params: readonly unknown[]): DriverResult {
    emitLog(this.hooks, sql, params);
    const startedAt = now();
    try {
      const result = this.driver.execute(sql, params);
      emitQueryEnd(this.hooks, {
        sql,
        params,
        durationMs: now() - startedAt,
        rowCount: resultRowCount(result),
      });
      return result;
    } catch (error) {
      emitQueryEnd(this.hooks, {
        sql,
        params,
        durationMs: now() - startedAt,
        rowCount: 0,
        error,
      });
      throw describeFailure(error, sql, params);
    }
  }

  /**
   * Run a raw, parameterized SQL statement (synchronous) — the runtime counterpart of the
   * migrations' `Op.execute`.
   *
   * A query builder never covers all of SQL, and without an escape hatch a single
   * unsupported query forces a whole second database stack alongside this one. Use
   * it for what the builder cannot yet express, and keep everything else typed.
   *
   * The statement goes through the same path as a compiled one: it is logged via
   * `onQuery`, wrapped in {@link QueryExecutionError} on failure, and runs on the
   * reserved connection inside `transaction()`.
   *
   * @param sql The statement text. Placeholders only (`$1` / `?` per dialect) —
   *   never interpolate a value into this string.
   * @param params The bound parameters, in placeholder order.
   * @param options Pass `as` to coerce the returned rows with a model's column
   *   types (and its column-name mapping).
   * @returns The result view over the returned rows.
   * @throws Error When `params` is not an array — the guard against calling this
   *   with an interpolated string and no parameters by mistake.
   *
   * @example
   * ```ts
   * const claimed = await session.raw<OutboundRow>(
   *   `UPDATE outbound_messages SET status = 'sending'
   *      WHERE id = ANY($1) RETURNING *`,
   *   [ids],
   *   { as: Outbound },
   * ).all();
   * ```
   */
  raw<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
    options?: { readonly as?: ModelClass },
  ): SyncResult<Row> {
    assertRawParams(params);
    const result = this.active().exec(sql, params);
    const model = options?.as;
    const rows = (
      model
        ? result.rows.map((row) => coerceRow(model, row, this.dialect.name))
        : result.rows
    ) as Row[];
    return new SyncResult<Row>(rows, result.changes);
  }

  /** Compile, run, and coerce a builder into a result. */
  execute<B extends Executable>(builder: B): SyncResult<RowOf<B>> {
    const { sql, params } = compileFor(this.dialect, builder);
    const result = this.active().exec(sql, params);
    const rows = mapRows(builder, result.rows, this.dialect.name) as RowOf<B>[];
    return new SyncResult<RowOf<B>>(rows, result.changes);
  }

  /**
   * How many `transaction()` blocks are open on this session.
   *
   * The counter is what makes a service that orchestrates two repositories work:
   * both hold the same session, so an inner block **joins** the outer one instead
   * of emitting a second `BEGIN`, and only the outermost exit commits.
   */
  get transactionDepth(): number {
    const { block } = this.active();
    return block?.open ? block.depth : 0;
  }

  /** Whether a `transaction()` block is currently open on this session. */
  get inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /**
   * Run `fn` inside a transaction, committing on a clean exit and rolling back on
   * a throw.
   *
   * **Re-entrant:** a nested call joins the block already open on this session —
   * one `BEGIN`, one `COMMIT`, and an inner failure rolls the whole thing back.
   * To recover from an inner failure without discarding the outer work, use
   * {@link beginNested}, which is a real savepoint.
   *
   * @param fn The body; receives the session bound to the block, which stops
   *   working when the block ends. Anything holding the session this was called on
   *   takes part in the block too.
   * @param options The isolation level, for the outermost block.
   * @returns Whatever `fn` returned.
   * @throws TransactionError When `fn` is `async`: nothing of it is committed.
   */
  transaction<T>(fn: (tx: SyncSession) => T, options?: TransactionOptions): T {
    const session = this.active();
    return session.block
      ? session.join(session.block, fn, options)
      : session.begin(fn, options);
  }

  /** Run `fn` as part of a block that is already open. */
  private join<T>(
    block: TransactionBlock,
    fn: (tx: SyncSession) => T,
    options?: TransactionOptions,
  ): T {
    block.assertUsable();
    assertNoNestedOptions(options);
    block.depth += 1;
    try {
      return assertSynchronous(fn(this));
    } finally {
      block.depth -= 1;
    }
  }

  /** Open a block, run `fn` in it, and end it. */
  private begin<T>(fn: (tx: SyncSession) => T, options?: TransactionOptions): T {
    const statements = this.dialect.beginStatements(options);
    const block = new TransactionBlock();
    const tx = this.within(block);
    let begun = false;
    try {
      for (const statement of statements) {
        tx.run(statement, []);
        begun = true;
      }
      this.scoped = tx;
      const out = assertSynchronous(fn(tx));
      block.assertComplete();
      void block.close();
      tx.run("COMMIT", []);
      return out;
    } catch (error) {
      void block.close();
      if (begun) tx.failureOf("ROLLBACK");
      throw error;
    } finally {
      this.scoped = undefined;
    }
  }

  /**
   * Run `fn` inside a `SAVEPOINT`: a nested transaction that can fail on its own,
   * without taking the enclosing block down.
   *
   * @param fn The body; receives the session of the enclosing block.
   * @returns Whatever `fn` returned.
   * @throws TransactionError When no transaction is open, or `fn` is `async`.
   */
  beginNested<T>(fn: (sp: SyncSession) => T): T {
    const session = this.active();
    const { block } = session;
    if (!block) throw new TransactionError(NO_OPEN_TRANSACTION);
    block.assertUsable();
    const scope: TransactionScope = block.push();
    try {
      session.run(`SAVEPOINT ${scope.savepoint}`, []);
      try {
        const out = assertSynchronous(fn(session));
        session.exec(`RELEASE SAVEPOINT ${scope.savepoint}`, []);
        return out;
      } catch (error) {
        void block.abandon(scope);
        const failure = session.failureOf(`ROLLBACK TO SAVEPOINT ${scope.savepoint}`);
        block.undone(failure);
        if (!failure) session.failureOf(`RELEASE SAVEPOINT ${scope.savepoint}`);
        throw error;
      }
    } finally {
      block.leave(scope);
    }
  }

  /**
   * Undo a failed block without replacing the error that failed it.
   *
   * SQLite rolls back on its own for some errors, and the statement then fails
   * with "no transaction is active". Letting that escape would hide the reason the
   * block failed, which is what the caller has to act on; `onQueryEnd` still
   * reports it.
   *
   * @param statement The statement that undoes it.
   * @returns What it failed with, or `undefined` when it worked.
   */
  private failureOf(statement: string): unknown {
    try {
      this.run(statement, []);
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Lazily iterate result rows without materializing them all. Falls back to a
   * buffered fetch when the driver has no native iteration.
   */
  stream<B extends Executable>(builder: B): IterableIterator<RowOf<B>> {
    return this.active().rowsOf(builder);
  }

  /** The rows of {@link stream}, read on this very session. */
  private *rowsOf<B extends Executable>(builder: B): IterableIterator<RowOf<B>> {
    const { sql, params } = compileFor(this.dialect, builder);
    if (!this.driver.iterate) {
      for (const raw of this.exec(sql, params).rows) {
        yield coerceOne(builder, raw, this.dialect.name) as RowOf<B>;
      }
      return;
    }
    const { block } = this;
    block?.assertUsable();
    emitLog(this.hooks, sql, params);
    const startedAt = now();
    let rowCount = 0;
    let failure: { readonly error: unknown } | undefined;
    let stopped: TransactionError | undefined;
    const rows = this.driver.iterate(sql, params);
    const stream: TransactionStream = {
      stop: async (reason) => {
        stopped = reason;
        rows.return?.();
      },
    };
    block?.adopt(stream);
    try {
      for (const raw of rows) {
        rowCount++;
        yield coerceOne(builder, raw, this.dialect.name) as RowOf<B>;
        if (stopped) throw stopped;
      }
    } catch (error) {
      failure = { error };
      throw describeFailure(error, sql, params);
    } finally {
      block?.forget(stream);
      emitQueryEnd(this.hooks, {
        sql,
        params,
        durationMs: now() - startedAt,
        rowCount,
        ...failure,
      });
    }
  }

  /** Close the connection. Does nothing on the session a block receives. */
  close(): void {
    if (!this.block) this.driver.close();
  }

  /** `using session = ...` closes the driver when the scope exits. */
  [Symbol.dispose](): void {
    this.close();
  }
}

/** An asynchronous unit of work. */
export class AsyncSession {
  constructor(
    private readonly driver: AsyncDriver,
    private readonly dialect: BaseDialect,
    /** Optional per-statement hooks (query tracing and timing). */
    private readonly hooks?: QueryHooks,
  ) {}

  /** The block or savepoint this session is bound to, on the one a body receives. */
  private scope: TransactionScope | undefined;

  /** A session bound to a block, or to a savepoint in it. */
  private within(scope: TransactionScope): AsyncSession {
    const driver: AsyncDriver = scope.block.connection ?? this.driver;
    const bound = new AsyncSession(driver, this.dialect, this.hooks);
    bound.scope = scope;
    return bound;
  }

  /**
   * The session that does the work: that of the block open on this one **around
   * the running code**, or this one.
   *
   * A repository keeps the session it was built with, so inside
   * `session.transaction()` its statements arrive here and have to run on the
   * block's connection. Another request using the same session at that moment is
   * outside of the block, and stays outside.
   */
  private active(): AsyncSession {
    if (this.scope) return this;
    return findTransaction((block) => block.owner === this)?.session ?? this;
  }

  /** The database this session talks to, for code that has to adapt to it. */
  get dialectName(): Dialect {
    return this.dialect.name;
  }

  /**
   * Run one statement, in its turn when this session belongs to a block.
   *
   * The hooks only see it when it starts, so its time does not include the wait.
   */
  private async exec(sql: string, params: readonly unknown[]): Promise<DriverResult> {
    const { scope } = this;
    if (!scope) return this.run(sql, params);
    return scope.block.turn(scope, () => this.run(sql, params));
  }

  /** Log, run, time, and error-wrap one raw statement. */
  private async run(sql: string, params: readonly unknown[]): Promise<DriverResult> {
    emitLog(this.hooks, sql, params);
    const startedAt = now();
    try {
      const result = await this.driver.execute(sql, params);
      emitQueryEnd(this.hooks, {
        sql,
        params,
        durationMs: now() - startedAt,
        rowCount: resultRowCount(result),
      });
      return result;
    } catch (error) {
      emitQueryEnd(this.hooks, {
        sql,
        params,
        durationMs: now() - startedAt,
        rowCount: 0,
        error,
      });
      throw this.failed(error, sql, params);
    }
  }

  /**
   * Wrap what the driver rejected a statement with.
   *
   * The first one of a block is remembered, for the `COMMIT` that will be refused
   * because of it.
   */
  private failed(
    error: unknown,
    sql: string,
    params: readonly unknown[],
  ): QueryExecutionError | TransactionError {
    const failure = describeFailure(error, sql, params);
    if (this.scope && failure instanceof QueryExecutionError) {
      this.scope.block.failure ??= failure;
    }
    return failure;
  }

  /**
   * Undo a failed block without replacing the error that failed it.
   *
   * The connection may be gone, or the database may have rolled back on its own. That
   * is not what the caller has to act on; `onQueryEnd` reports it.
   *
   * @param statement The statement that undoes it.
   * @returns What it failed with, or `undefined` when it worked.
   */
  private async failureOf(statement: string): Promise<unknown> {
    try {
      await this.run(statement, []);
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Run a raw, parameterized SQL statement — the runtime counterpart of the
   * migrations' `Op.execute`.
   *
   * A query builder never covers all of SQL, and without an escape hatch a single
   * unsupported query forces a whole second database stack alongside this one. Use
   * it for what the builder cannot yet express, and keep everything else typed.
   *
   * The statement goes through the same path as a compiled one: it is logged via
   * `onQuery`, wrapped in {@link QueryExecutionError} on failure, and runs on the
   * reserved connection inside `transaction()`.
   *
   * @param sql The statement text. Placeholders only (`$1` / `?` per dialect) —
   *   never interpolate a value into this string.
   * @param params The bound parameters, in placeholder order.
   * @param options Pass `as` to coerce the returned rows with a model's column
   *   types (and its column-name mapping).
   * @returns The result view over the returned rows.
   * @throws Error When `params` is not an array — the guard against calling this
   *   with an interpolated string and no parameters by mistake.
   *
   * @example
   * ```ts
   * const claimed = await session.raw<OutboundRow>(
   *   `UPDATE outbound_messages SET status = 'sending'
   *      WHERE id = ANY($1) RETURNING *`,
   *   [ids],
   *   { as: Outbound },
   * ).all();
   * ```
   */
  raw<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
    options?: { readonly as?: ModelClass },
  ): AsyncResult<Row> {
    assertRawParams(params);
    const model = options?.as;
    const inner = this.active()
      .exec(sql, params)
      .then((result) => {
        const rows = (
          model
            ? result.rows.map((row) => coerceRow(model, row, this.dialect.name))
            : result.rows
        ) as Row[];
        return new SyncResult<Row>(rows, result.changes);
      });
    return new AsyncResult<Row>(inner);
  }

  /**
   * Refuse a statement the builder or the dialect will not run, without running it.
   *
   * For code with effects of its own before the statement: a repository tells its
   * `pre*` handlers which rows are about to be written, and must not say so about a
   * write that is then refused.
   *
   * @param builder The statement.
   * @throws Error What `execute` would throw before reaching the database.
   * @internal
   */
  assertRunnable(builder: Executable): void {
    compileFor(this.dialect, builder);
  }

  execute<B extends Executable>(builder: B): AsyncResult<RowOf<B>> {
    const node = (builder as unknown as { node: Parameters<BaseDialect["compile"]>[0] })
      .node;
    if (needsInsertReadBack(this.dialect, node)) {
      return new AsyncResult<RowOf<B>>(
        this.active().insertAndReadBack(builder as unknown as SingleBuilder, node),
      );
    }
    const { sql, params } = compileFor(this.dialect, builder);
    const inner = this.active()
      .exec(sql, params)
      .then((result) => {
        const rows = mapRows(builder, result.rows, this.dialect.name) as RowOf<B>[];
        return new SyncResult<RowOf<B>>(rows, result.changes);
      });
    return new AsyncResult<RowOf<B>>(inner);
  }

  /**
   * Honor `.returning()` on a dialect without `RETURNING`, by inserting and then
   * reading the row back by key.
   *
   * Both statements must run on **one** connection, because `LAST_INSERT_ID()` is
   * per-connection: outside a transaction the pooled driver is reserved for the
   * pair; inside one, the session already holds a pinned connection (a reserved
   * driver exposes no `reserve`), so it runs there directly.
   *
   * They are sent one right after the other, without waiting for the first answer:
   * another insert of the same transaction that got in between would be the one read
   * back.
   *
   * @param builder The insert builder, for its source model.
   * @param node The insert AST, whose `returning` drives the read-back.
   * @returns The result view over the read-back row.
   * @throws Error When the insert writes more than one row — `LAST_INSERT_ID()`
   *   identifies only the first, and the rest are consecutive only under some
   *   auto-increment lock modes.
   */
  private async insertAndReadBack<Row>(
    builder: SingleBuilder,
    node: InsertNode,
  ): Promise<SyncResult<Row>> {
    if (node.values.length !== 1) {
      throw new Error(
        `${this.dialect.name} has no RETURNING, and reading back a multi-row insert is not reliable — insert one row at a time, or drop .returning().`,
      );
    }
    const model = builder.source;
    const pk = singlePrimaryKey(model);
    const supplied = (node.values[0] as Record<string, unknown>)[pk];
    const readBack = select(model).where(
      supplied === undefined || supplied === null
        ? col(pk).eq(fn.call("LAST_INSERT_ID"))
        : { [pk]: supplied },
    );
    const insertSql = this.dialect.compile({ ...node, returning: null });
    const selectSql = this.dialect.compile(
      node.returning === "*" || node.returning === null
        ? readBack.node
        : { ...readBack.node, columns: node.returning },
    );
    const run = async (session: AsyncSession): Promise<SyncResult<Row>> => {
      const [written, read] = await Promise.all([
        session.exec(insertSql.sql, insertSql.params),
        session.exec(selectSql.sql, selectSql.params),
      ]);
      const rows = read.rows.map((row) =>
        coerceRow(model, row, this.dialect.name),
      ) as Row[];
      return new SyncResult<Row>(rows, written.changes);
    };
    if (!this.driver.reserve) return run(this);
    const reserved = await this.driver.reserve();
    try {
      return await run(new AsyncSession(reserved, this.dialect, this.hooks));
    } finally {
      await reserved.release();
    }
  }

  /**
   * Iterate result rows without reading them all first.
   *
   * On PostgreSQL the rows come from a cursor, which holds one connection of the pool
   * until the loop ends, by any way out of it. MySQL has no such thing here: its rows
   * are read all at once.
   */
  stream<B extends Executable>(builder: B): AsyncIterableIterator<RowOf<B>> {
    return this.active().rowsOf(builder);
  }

  /** The rows of {@link stream}, read on this very session. */
  private rowsOf<B extends Executable>(builder: B): AsyncIterableIterator<RowOf<B>> {
    const iterate = this.driver.iterate?.bind(this.driver);
    const shape = (raw: Record<string, unknown>): RowOf<B> =>
      coerceOne(builder, raw, this.dialect.name) as RowOf<B>;
    if (!iterate) return this.readAtOnce(builder, shape);
    return new SessionStream<RowOf<B>>({
      scope: this.scope,
      shape,
      open: () => {
        const { sql, params } = compileFor(this.dialect, builder);
        emitLog(this.hooks, sql, params);
        const startedAt = now();
        return {
          rows: iterate(sql, params),
          ended: (rowCount, failure) => {
            const durationMs = now() - startedAt;
            emitQueryEnd(this.hooks, { sql, params, durationMs, rowCount, ...failure });
            return failure && this.failed(failure.error, sql, params);
          },
        };
      },
    });
  }

  /** The rows of a stream on a driver that can only read all of them. */
  private async *readAtOnce<B extends Executable>(
    builder: B,
    shape: (raw: Record<string, unknown>) => RowOf<B>,
  ): AsyncIterableIterator<RowOf<B>> {
    const { sql, params } = compileFor(this.dialect, builder);
    for (const raw of (await this.exec(sql, params)).rows) yield shape(raw);
  }

  /**
   * How many `transaction()` blocks are open on this session.
   *
   * The counter is what makes a service that orchestrates two repositories work:
   * both hold the same session, so an inner block **joins** the outer one instead
   * of emitting a second `BEGIN`, and only the outermost exit commits.
   */
  get transactionDepth(): number {
    const { scope } = this.active();
    return scope?.open ? scope.block.depth : 0;
  }

  /** Whether a `transaction()` block is currently open on this session. */
  get inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /**
   * Run `fn` inside a transaction, committing on a clean exit and rolling back on
   * a throw.
   *
   * **Re-entrant:** a nested call joins the block already open on this session,
   * so a service orchestrating several repositories bound to the same session
   * gets one `BEGIN` and one `COMMIT`, not two of each. An inner failure rolls the
   * whole block back; use {@link beginNested} for a savepoint that can be
   * recovered from.
   *
   * The block belongs to the code `fn` starts, not to the session object: anything
   * in there that holds this session (a repository, an outbox) takes part in it,
   * while a concurrent caller of the same session stays out.
   *
   * Pooled drivers (PostgreSQL) pin one connection for the block: `BEGIN`/`COMMIT`
   * and every statement between them have to run on the same connection. SQLite has
   * a single one, so other callers wait for the block to end.
   *
   * @param fn The body; receives the session bound to the block, which stops
   *   working when the block ends.
   * @param options The isolation level, for the outermost block.
   * @returns Whatever `fn` returned.
   * @throws TransactionError When the database discarded the block instead of
   *   committing it, because a statement in it had failed and `fn` went on. The
   *   first such failure is the `cause`. Also when a savepoint of it is still running,
   *   or could not be undone: the block is rolled back.
   */
  async transaction<T>(
    fn: (tx: AsyncSession) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const session = this.active();
    return session.scope
      ? session.join(session.scope, fn, options)
      : session.begin(fn, options);
  }

  /** Run `fn` as part of a block that is already open. */
  private async join<T>(
    scope: TransactionScope,
    fn: (tx: AsyncSession) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const { block } = scope;
    block.assertUsable(scope);
    assertNoNestedOptions(options);
    block.depth += 1;
    try {
      return await fn(this);
    } finally {
      block.depth -= 1;
    }
  }

  /** Open a block, run `fn` in it, and end it. */
  private async begin<T>(
    fn: (tx: AsyncSession) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const statements = this.dialect.beginStatements(options);
    const reserved = await this.driver.reserve?.();
    const block = new TransactionBlock(this, reserved ?? this.driver);
    const tx = this.within(block.root);
    block.session = tx;
    let begun = false;
    try {
      for (const statement of statements) {
        await tx.run(statement, []);
        begun = true;
      }
      const out = await runInTransaction(block.root, () => fn(tx));
      block.assertComplete();
      await block.close();
      const { command } = await tx.run("COMMIT", []);
      if (command === "ROLLBACK") {
        begun = false;
        throw new TransactionError(
          "Nothing was committed: an earlier statement of this transaction failed, and the database then discards all of it. Let that error leave the block, or run the statement inside beginNested() to recover from it.",
          { cause: block.failure },
        );
      }
      return out;
    } catch (error) {
      await block.close();
      if (begun) await tx.failureOf("ROLLBACK");
      throw error;
    } finally {
      await reserved?.release();
    }
  }

  /**
   * Run `fn` inside a `SAVEPOINT` (a nested transaction that can be rolled back on
   * its own).
   *
   * This is the difference from a nested {@link transaction}: a savepoint that
   * fails discards **only** its own work, so the enclosing block can catch the
   * error and carry on. A nested `transaction()` joins the outer block, and its
   * failure takes the whole block down.
   *
   * The savepoints of a connection are a stack, so undoing one undoes everything that
   * ran after it was opened. While `fn` runs, only what comes from it goes to the
   * database: a sibling savepoint, and the statements of the code around, wait until
   * it ends. So `fn` must not wait for something that was started outside of it and
   * uses the same transaction, which would be waiting for `fn`.
   *
   * Undoing it takes two statements: `ROLLBACK TO` leaves the savepoint standing,
   * and only `RELEASE` removes it. When the first fails (the connection died, or the
   * database already rolled everything back) the error of `fn` is still the one the
   * caller has to act on, and the transaction can no longer be committed.
   *
   * @param fn The body; receives a session bound to the savepoint, which stops working
   *   when it ends.
   * @returns Whatever `fn` returned.
   * @throws TransactionError When no transaction is open around the call, or when `fn`
   *   ended with a savepoint of its own still running.
   */
  async beginNested<T>(fn: (sp: AsyncSession) => Promise<T>): Promise<T> {
    const session = this.active();
    const around = session.scope;
    if (!around) throw new TransactionError(NO_OPEN_TRANSACTION);
    const { block } = around;
    const scope: TransactionScope = await block.openSavepoint(around, ({ savepoint }) =>
      session.run(`SAVEPOINT ${savepoint}`, []),
    );
    const { failure } = block;
    try {
      const out = await runInTransaction(scope, () => fn(session.within(scope)));
      await block.settle(scope);
      await session.run(`RELEASE SAVEPOINT ${scope.savepoint}`, []);
      return out;
    } catch (error) {
      if (await block.abandon(scope)) {
        const failed = await session.failureOf(
          `ROLLBACK TO SAVEPOINT ${scope.savepoint}`,
        );
        block.undone(failed);
        if (!failed) {
          block.failure = failure;
          if (!scope.cut) await session.failureOf(`RELEASE SAVEPOINT ${scope.savepoint}`);
        }
      }
      throw error;
    } finally {
      block.leave(scope);
    }
  }

  /**
   * Open an opt-in {@link UnitOfWork} over this session.
   *
   * The default stays a plain object written when you ask; this is the other
   * model, for code that prefers to mutate and flush once.
   *
   * @returns A new, empty unit of work.
   */
  unitOfWork(): UnitOfWork {
    return new UnitOfWork(this);
  }

  /** Close the connections. Does nothing on the session a block receives. */
  async close(): Promise<void> {
    if (!this.scope) await this.driver.close();
  }

  /** `await using session = ...` closes the driver when the scope exits. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

// ---------------------------------------------------------------------------
// engines
// ---------------------------------------------------------------------------

/** Connection-pool tuning (PostgreSQL; ignored by SQLite). */
export interface PoolOptions {
  /** Max connections in the pool. */
  readonly size?: number;
  /** Close a connection after it sits idle this long (ms). */
  readonly idleTimeoutMs?: number;
  /** Give up acquiring a connection after this long (ms). */
  readonly connectTimeoutMs?: number;
  /**
   * Validate a connection before pinning it for a transaction.
   *
   * A pooled connection can die without the pool noticing — a failover, a
   * pgbouncer restart, a firewall dropping an idle socket. The damage lands on
   * whoever picks it up next, and it lands worst on a transaction: `BEGIN`
   * succeeds, a statement mid-block fails, and the block dies halfway.
   *
   * With this on, `transaction()` runs `SELECT 1` on the reserved connection
   * first and reserves another one if that fails. It costs a round trip per
   * transaction, which is why it is opt-in.
   *
   * PostgreSQL only — MySQL throws, and SQLite has no pool.
   */
  readonly prePing?: boolean;
  /**
   * Close and reopen a connection older than this (ms), regardless of activity.
   *
   * The blunt companion to {@link prePing}: it bounds how long a connection can
   * have been alive, which is what keeps a slow leak (a server-side timeout, a
   * load balancer's idle cap) from becoming a mystery error hours later.
   *
   * PostgreSQL only — MySQL throws, and SQLite has no pool.
   */
  readonly recycleMs?: number;
}

/**
 * A server-side notice (a PostgreSQL `NOTICE`). The shape is the driver's own —
 * passed through untouched rather than normalized, since what is useful in it
 * differs per database.
 */
export type NoticeLogger = (notice: Record<string, unknown>) => void;

/**
 * SQLite journal modes accepted by `PRAGMA journal_mode`.
 *
 * `"wal"` is the one worth reaching for on a server: readers stop blocking the
 * writer. It needs a real file — an in-memory database refuses it and stays on
 * `"memory"`, which this layer reports as an error rather than a silent no-op.
 */
export type SqliteJournalMode =
  | "delete"
  | "truncate"
  | "persist"
  | "memory"
  | "wal"
  | "off";

/** Durability levels accepted by `PRAGMA synchronous`. */
export type SqliteSynchronous = "off" | "normal" | "full" | "extra";

/**
 * Per-connection SQLite settings, applied right after the handle opens.
 *
 * Pragmas are **per connection**, not per database file, so they belong to the
 * engine rather than to a migration. Only `foreignKeys` has a default that
 * changes behavior; every other field is emitted only when given, so an existing
 * database keeps whatever it was configured with.
 */
export interface SqliteOptions {
  /**
   * Enforce `FOREIGN KEY` constraints. **Defaults to `true`.**
   *
   * SQLite ships with enforcement `OFF`, per connection, so a declared foreign
   * key is decorative until someone turns it on: an orphan `INSERT` is accepted
   * and `ON DELETE CASCADE` never fires. tempest-db-js turns it on, which makes
   * the same model behave the same on all three databases.
   *
   * Set it to `false` only for the case it exists for — loading a dump whose
   * insert order does not respect the graph.
   */
  readonly foreignKeys?: boolean;
  /** `PRAGMA journal_mode`. Omitted: the database keeps its current mode. */
  readonly journalMode?: SqliteJournalMode;
  /** `PRAGMA busy_timeout`, in milliseconds. How long a writer waits on a lock. */
  readonly busyTimeoutMs?: number;
  /** `PRAGMA synchronous`. Durability vs write throughput. */
  readonly synchronous?: SqliteSynchronous;
}

/** Options shared by both engine flavors. */
export interface EngineOptions {
  /**
   * Override the driver detected from the URL.
   *
   * SQLite ships two: `"node:sqlite"` (the built-in, default — nothing to
   * install) and `"better-sqlite3"` (the optional peer dependency). PostgreSQL
   * runs on `"postgres"` (postgres.js) and MySQL on `"mysql2"`; naming those is
   * a no-op today, kept so the option means the same thing everywhere.
   *
   * A name this dialect does not have throws — passing `{ driver: "sqlite3" }`
   * is a decision that would otherwise be silently ignored.
   *
   * The `+suffix` in the URL (`sqlite+better-sqlite3:///app.db`) selects the same
   * way, with one difference: a suffix naming a driver from another ecosystem
   * (`sqlite+aiosqlite`, `postgresql+asyncpg`) is ignored rather than rejected,
   * so a URL copied from a Python service still connects.
   */
  readonly driver?: string;
  /** Connection-pool tuning (PostgreSQL only). */
  readonly pool?: PoolOptions;
  /**
   * Called for every statement a session runs — SQL + bound params. Use for
   * query logging/tracing. Thrown errors are swallowed so it never breaks a query.
   */
  readonly onQuery?: QueryLogger;
  /**
   * Called for every server-side notice (`CREATE TABLE IF NOT EXISTS` on an
   * existing table, `DROP ... IF EXISTS` on a missing one, and so on).
   *
   * **Without this, notices are silenced.** postgres.js defaults to printing them
   * with `console.log`, which drops a nine-line object into the host service's
   * stdout in the middle of its structured log — on every boot, since a migration
   * runner is usually the first thing to run. Writing to the host's stdout is the
   * application's decision, not a library's, so the default is to say nothing and
   * let you route them:
   *
   * ```ts
   * createEngine(url, { onNotice: (n) => logger.debug({ pg: n }, "postgres notice") });
   * ```
   *
   * Thrown errors are swallowed, like `onQuery`.
   */
  readonly onNotice?: NoticeLogger;
  /**
   * Options passed straight to the underlying driver, applied **last** so they
   * win over everything this layer derives (`pool`, `onNotice`).
   *
   * The escape hatch for what the typed surface does not model and is not going
   * to — postgres.js `connection`/`types`/`transform`/`ssl`, mysql2's own
   * settings, `node:sqlite`'s `readOnly` — so a gap need not become a feature
   * request.
   */
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  /**
   * Per-connection SQLite pragmas (`foreign_keys`, `journal_mode`, …), applied
   * as soon as the handle opens. Passing it to a PostgreSQL or MySQL engine
   * throws — the settings have no meaning there, and silently ignoring them is
   * how a durability choice gets lost.
   */
  readonly sqlite?: SqliteOptions;
  /**
   * Called **after** every statement, with how long the driver took.
   *
   * `onQuery` fires before execution, so it cannot time anything; this is the
   * other half, and it fires on the failure path too (with `error` set). Use it
   * for latency metrics, tracing spans, and finding the query dragging p99.
   *
   * Errors thrown by the hook are swallowed, like `onQuery`.
   */
  readonly onQueryEnd?: QueryEndLogger;
  /**
   * Only report statements at least this slow (milliseconds) to `onQueryEnd`.
   *
   * The cheapest slow-query log there is: set a threshold, log what crosses it.
   * Without it every statement is reported.
   */
  readonly slowQueryMs?: number;
}

/**
 * Collect the per-statement hooks out of the engine options.
 *
 * @param options The engine options, if any.
 * @returns The hook bundle a session carries, or `undefined` when none is set.
 */
function queryHooks(options?: EngineOptions): QueryHooks | undefined {
  if (!options?.onQuery && !options?.onQueryEnd) return undefined;
  return {
    onQuery: options.onQuery,
    onQueryEnd: options.onQueryEnd,
    slowQueryMs: options.slowQueryMs,
  };
}

/** Report a server-side notice. */
function emitNotice(logger: NoticeLogger | undefined, notice: unknown): void {
  if (logger) callHook(() => logger(notice as Record<string, unknown>));
}

/** A synchronous engine (SQLite only). */
export class SyncEngine {
  readonly dialect: Dialect = "sqlite";

  constructor(
    private readonly driver: SyncDriver,
    private readonly hooks?: QueryHooks,
  ) {}

  session(): SyncSession {
    return new SyncSession(this.driver, getDialect("sqlite"), this.hooks);
  }

  transaction<T>(fn: (tx: SyncSession) => T, options?: TransactionOptions): T {
    return this.session().transaction(fn, options);
  }

  close(): void {
    this.driver.close();
  }

  /** `using engine = createSyncEngine(...)` closes the pool when the scope exits. */
  [Symbol.dispose](): void {
    this.close();
  }
}

/** Statements around the work of a transaction, which no database can explain. */
const CONTROL_STATEMENT =
  /^\s*(begin|start|set|savepoint|release|rollback|commit|end|abort)\b/i;

/** An asynchronous engine. */
export class AsyncEngine {
  constructor(
    private readonly driver: AsyncDriver,
    readonly dialect: Dialect,
    private readonly hooks?: QueryHooks,
  ) {}

  session(): AsyncSession {
    return new AsyncSession(this.driver, getDialect(this.dialect), this.hooks);
  }

  transaction<T>(
    fn: (tx: AsyncSession) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    return this.session().transaction(fn, options);
  }

  /**
   * Run `fn` and return the query plan of every statement it ran.
   *
   * The block gets its own session, which **records** what it runs, so the plans
   * are built from the statements and the parameters the code really used — not from
   * SQL copied out of a log by hand. A development tool: it runs the block once
   * and then one `EXPLAIN` per statement, so keep it out of the hot path.
   *
   * What only opens, ends or configures a transaction has no plan and is left out.
   *
   * @param fn The code to observe; receives the recording session.
   * @param options `analyze: true` to measure (refused for writes), `filter` to
   *   explain only some statements.
   * @returns The report, one plan per statement in execution order.
   * @throws Error When `analyze` is requested for a statement that writes, or on
   *   a dialect that has no `EXPLAIN ANALYZE`.
   *
   * @example
   * ```ts
   * const report = await engine.explain(async (session) => {
   *   await new BaseRepository(Order, session).paginate({ page: 3 });
   * });
   * console.log(report.summary());
   * ```
   */
  async explain(
    fn: (session: AsyncSession) => Promise<unknown>,
    options?: ExplainOptions,
  ): Promise<ExplainReport> {
    const statements: RecordedStatement[] = [];
    const recording: QueryHooks = {
      ...this.hooks,
      onQuery: (event) => {
        if (!CONTROL_STATEMENT.test(event.sql)) statements.push(event);
        return this.hooks?.onQuery?.(event);
      },
    };
    const borrowed: AsyncDriver = {
      ...toAsyncDriver(this.driver),
      close: () => Promise.resolve(),
    };
    await fn(new AsyncSession(borrowed, getDialect(this.dialect), recording));
    return buildReport(
      this.session(),
      statements,
      (analyze) => getDialect(this.dialect).explainPrefix(analyze),
      options,
    );
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  /** `await using engine = createEngine(...)` closes the pool when the scope exits. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Adapt a sync **or** async driver to the async interface.
 *
 * `await` normalizes both: a sync driver returns a plain value, an async one a
 * promise, and awaiting either yields the result. That is what lets the migration
 * CLI take one code path instead of branching on a difference it cannot detect
 * from the object's shape.
 *
 * @param driver Either driver flavor.
 * @returns An async driver delegating to it.
 */
export function toAsyncDriver(driver: SyncDriver | AsyncDriver): AsyncDriver {
  const iterate = driver.iterate?.bind(driver);
  const reserve = "reserve" in driver ? driver.reserve?.bind(driver) : undefined;
  return {
    async execute(sql: string, params: readonly unknown[]): Promise<DriverResult> {
      return await driver.execute(sql, params);
    },
    ...(iterate && {
      async *iterate(sql: string, params: readonly unknown[]) {
        yield* iterate(sql, params);
      },
    }),
    ...(reserve && { reserve }),
    async close(): Promise<void> {
      await driver.close();
    },
  };
}

/** The SQLite drivers this package can open. */
type SqliteDriverName = "node:sqlite" | "better-sqlite3";

/** Accepted spellings of each SQLite driver, lowercased. */
const SQLITE_DRIVER_ALIASES: Readonly<Record<string, SqliteDriverName>> = {
  "node:sqlite": "node:sqlite",
  "node-sqlite": "node:sqlite",
  node: "node:sqlite",
  "better-sqlite3": "better-sqlite3",
  better_sqlite3: "better-sqlite3",
  bettersqlite3: "better-sqlite3",
};

/** Accepted spellings of the one driver each server dialect runs on. */
const SERVER_DRIVER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  postgresql: ["postgres", "postgres.js", "postgresjs", "pg"],
  mysql: ["mysql", "mysql2"],
};

/**
 * Validate an explicit `options.driver` against a server dialect.
 *
 * PostgreSQL and MySQL each have exactly one driver here, so the option can only
 * confirm it. Confirming is allowed; naming something else is the error the
 * silent no-op used to hide.
 *
 * @param dialect The dialect parsed from the URL.
 * @param driver The explicit override, if any.
 * @throws If `driver` is not a spelling of that dialect's driver.
 */
function checkServerDriver(dialect: Dialect, driver: string | undefined): void {
  if (!driver) return;
  const accepted = SERVER_DRIVER_ALIASES[dialect] ?? [];
  if (accepted.includes(driver.toLowerCase())) return;
  throw new Error(
    `Unknown ${dialect} driver ${JSON.stringify(driver)}; tempest-db-js runs ${dialect} on ${JSON.stringify(accepted[0])}.`,
  );
}

/**
 * Decide which SQLite driver to open: the explicit option first, then the URL
 * suffix, then the built-in.
 *
 * @param parsed The parsed URL, for its `+suffix`.
 * @param options Engine options, for an explicit `driver`.
 * @returns The driver to open.
 * @throws If `options.driver` names a driver this package does not ship. An
 *   unrecognized URL suffix does not throw — `sqlite+aiosqlite:///app.db` comes
 *   from a Python service and means "SQLite", so it falls through to the default.
 */
function resolveSqliteDriver(
  parsed: ParsedDatabaseUrl,
  options?: EngineOptions,
): SqliteDriverName {
  const explicit = options?.driver;
  if (explicit) {
    const resolved = SQLITE_DRIVER_ALIASES[explicit.toLowerCase()];
    if (!resolved) {
      throw new Error(
        `Unknown SQLite driver ${JSON.stringify(explicit)}; supported: "node:sqlite" (built-in, default) and "better-sqlite3".`,
      );
    }
    return resolved;
  }
  const fromUrl = parsed.driver
    ? SQLITE_DRIVER_ALIASES[parsed.driver.toLowerCase()]
    : undefined;
  return fromUrl ?? "node:sqlite";
}

/** `PRAGMA synchronous` names, in the numeric order SQLite reports them back. */
const SQLITE_SYNCHRONOUS_LEVELS: readonly SqliteSynchronous[] = [
  "off",
  "normal",
  "full",
  "extra",
];

/**
 * Read the single value a query-form pragma returns.
 *
 * @param driver The open SQLite driver.
 * @param name The pragma to read.
 * @returns Its value, or `null` when the pragma reported nothing.
 */
function readPragma(driver: SyncDriver, name: string): unknown {
  const { rows } = driver.execute(`PRAGMA ${name}`, []);
  const first = rows[0];
  if (!first) return null;
  return Object.values(first)[0] ?? null;
}

/**
 * Apply the configured pragmas to a freshly opened SQLite connection.
 *
 * Every pragma is **verified by reading it back**. SQLite answers a setting it
 * cannot honor by keeping the old value and saying nothing — `journal_mode=wal`
 * on an in-memory database is the common case — so writing the pragma and moving
 * on would report success for a setting that never took.
 *
 * @param driver The open driver.
 * @param options The requested settings; `foreignKeys` defaults to `true`.
 * @param path The database path, used only to explain a refused setting.
 * @throws Error When a value is out of range, or when SQLite refused a setting.
 */
function applySqlitePragmas(
  driver: SyncDriver,
  options: SqliteOptions | undefined,
  path: string,
): void {
  const foreignKeys = options?.foreignKeys ?? true;
  driver.execute(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`, []);
  if (Number(readPragma(driver, "foreign_keys")) !== (foreignKeys ? 1 : 0)) {
    throw new Error(
      `SQLite refused PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"} — the build may lack foreign-key support.`,
    );
  }

  const journalMode = options?.journalMode;
  if (journalMode) {
    driver.execute(`PRAGMA journal_mode = ${journalMode}`, []);
    const actual = String(readPragma(driver, "journal_mode") ?? "").toLowerCase();
    if (actual !== journalMode) {
      const hint =
        journalMode === "wal" && actual === "memory"
          ? " — an in-memory database cannot use WAL."
          : ".";
      throw new Error(
        `SQLite refused PRAGMA journal_mode = ${journalMode} for ${JSON.stringify(path)} and stayed on ${JSON.stringify(actual)}${hint}`,
      );
    }
  }

  const busyTimeoutMs = options?.busyTimeoutMs;
  if (busyTimeoutMs !== undefined) {
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(
        `busyTimeoutMs must be a non-negative integer, got ${JSON.stringify(busyTimeoutMs)}.`,
      );
    }
    driver.execute(`PRAGMA busy_timeout = ${busyTimeoutMs}`, []);
    if (Number(readPragma(driver, "busy_timeout")) !== busyTimeoutMs) {
      throw new Error(`SQLite refused PRAGMA busy_timeout = ${busyTimeoutMs}.`);
    }
  }

  const synchronous = options?.synchronous;
  if (synchronous) {
    driver.execute(`PRAGMA synchronous = ${synchronous}`, []);
    const actual = SQLITE_SYNCHRONOUS_LEVELS[Number(readPragma(driver, "synchronous"))];
    if (actual !== synchronous) {
      throw new Error(
        `SQLite refused PRAGMA synchronous = ${synchronous} and stayed on ${JSON.stringify(actual ?? "unknown")}.`,
      );
    }
  }
}

/**
 * Reject SQLite-only settings on a dialect that has no such thing.
 *
 * @param dialect The dialect parsed from the URL.
 * @param options The engine options.
 * @throws Error When `sqlite` options are given for a server dialect.
 */
function checkSqliteOptions(dialect: Dialect, options?: EngineOptions): void {
  if (!options?.sqlite) return;
  throw new Error(
    `The "sqlite" engine options are SQLite-only; ${dialect} has no per-connection pragmas.`,
  );
}

/** Open a SQLite sync driver from a parsed URL, passing driver options through. */
function openSqliteDriver(
  parsed: ParsedDatabaseUrl,
  options?: EngineOptions,
): SyncDriver {
  const path = parsed.database ?? ":memory:";
  const readOnly: boolean = parsed.options.mode === "ro";
  const driver =
    resolveSqliteDriver(parsed, options) === "better-sqlite3"
      ? BetterSqliteDriver.open(
          path,
          readOnly
            ? { ...options?.driverOptions, readonly: true }
            : options?.driverOptions,
        )
      : NodeSqliteDriver.open(
          path,
          readOnly
            ? { ...options?.driverOptions, readOnly: true }
            : options?.driverOptions,
        );
  try {
    applySqlitePragmas(driver, options?.sqlite, path);
  } catch (error) {
    driver.close();
    throw error;
  }
  return driver;
}

/**
 * Create a **synchronous** engine from a database URL. SQLite only — PostgreSQL
 * has no sane synchronous driver in Node, so a Postgres URL throws, pointing at
 * the async `createEngine`.
 *
 * @param url A SQLite URL, e.g. `"sqlite:///app.db"` or `"sqlite://:memory:"`.
 * @param options Engine options.
 * @returns A `SyncEngine`.
 */
export function createSyncEngine(url: string, options?: EngineOptions): SyncEngine {
  const parsed = parseDatabaseUrl(url);
  if (parsed.dialect !== "sqlite") {
    throw new Error(
      `createSyncEngine supports only SQLite; ${parsed.dialect} is async-only — use createEngine.`,
    );
  }
  return new SyncEngine(openSqliteDriver(parsed, options), queryHooks(options));
}

/**
 * Create an **asynchronous** engine from a database URL (the default). Works for
 * both SQLite (sync driver wrapped as async) and PostgreSQL (postgres.js,
 * lazy-loaded).
 *
 * @param url A database URL, e.g. `"postgresql://app@localhost/app"` or
 *   `"sqlite:///app.db"`.
 * @param options Engine options.
 * @returns An `AsyncEngine`.
 */
export function createEngine(url: string, options?: EngineOptions): AsyncEngine {
  const parsed = parseDatabaseUrl(url);
  if (parsed.dialect === "sqlite") {
    return new AsyncEngine(
      queueSqlite(openSqliteDriver(parsed, options)),
      "sqlite",
      queryHooks(options),
    );
  }
  if (parsed.dialect === "mysql") {
    checkServerDriver("mysql", options?.driver);
    checkSqliteOptions("mysql", options);
    // MySQL: mysql2 is lazy-loaded the first time a query runs.
    return new AsyncEngine(
      createMysqlDriver(parsed.raw, options),
      "mysql",
      queryHooks(options),
    );
  }
  checkServerDriver("postgresql", options?.driver);
  checkSqliteOptions("postgresql", options);
  // PostgreSQL: postgres.js is lazy-loaded the first time a query runs.
  return new AsyncEngine(
    createPostgresDriver(parsed.raw, options, (notice) =>
      emitNotice(options?.onNotice, notice),
    ),
    "postgresql",
    queryHooks(options),
  );
}

/**
 * Encode a JS value into something the MySQL driver (mysql2) can bind.
 *
 * A `date` goes as its day: mysql2 prints a `Date` in the process's zone, which
 * west of Greenwich is the day before.
 */
function encodeMysqlParam(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof CalendarDate) return value.toDay();
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return value;
  if (typeof value === "object") return JSON.stringify(value);
  return value; // number, bigint, string
}

/** A value of a row, as mysql2 hands it to a `typeCast` function. */
interface MysqlField {
  /** The column type, in the protocol's names. */
  readonly type: string;
  /** Read the value as text. */
  string(): string | null;
}

/**
 * Build the reader of the two column types mysql2 changes on the way.
 *
 * It rounds a `BIGINT` beyond 2^53 to the nearest `number`, and turns a `DATE` into
 * midnight in the process's zone, while everywhere else in this package a day is
 * midnight UTC. Whoever asked mysql2 for text through `driverOptions` still gets
 * text.
 *
 * @param custom The `driverOptions` of the engine.
 * @returns The `typeCast` function.
 */
function mysqlCast(
  custom: Readonly<Record<string, unknown>> | undefined,
): (field: MysqlField, next: () => unknown) => unknown {
  return (field, next) => {
    if (field.type === "LONGLONG" && !custom?.bigNumberStrings) {
      const text = field.string();
      return text === null ? null : narrowInteger(BigInt(text));
    }
    if (field.type === "DATE" && !custom?.dateStrings) {
      const text = field.string();
      return text === null ? null : new Date(`${text}T00:00:00.000Z`);
    }
    return next();
  };
}

/** Shape a mysql2 result into our `DriverResult`. */
function toMysqlResult(rows: unknown): DriverResult {
  if (Array.isArray(rows)) {
    return { rows: rows as Record<string, unknown>[], changes: 0 };
  }
  // A ResultSetHeader (INSERT/UPDATE/DELETE): no rows, affectedRows is the count.
  const header = rows as { affectedRows?: number };
  return { rows: [], changes: header.affectedRows ?? 0 };
}

/** The bit of a MySQL status that tells a transaction is open. */
const SERVER_IN_TRANSACTION = 1;

/**
 * Read from the answer to a statement whether a transaction is open.
 *
 * @param answer What mysql2 returned.
 * @returns `undefined` for a query: only the header of the others carries the status.
 */
function mysqlInTransaction(answer: unknown): boolean | undefined {
  const { serverStatus } = answer as { serverStatus?: number };
  return serverStatus === undefined
    ? undefined
    : (serverStatus & SERVER_IN_TRANSACTION) !== 0;
}

/**
 * Run the statements of one MySQL connection one by one, and stop when the server
 * ends their transaction.
 *
 * A deadlock does that, and leaves the connection in autocommit. mysql2 already keeps
 * the statements in line, but sends the next one without looking at how the last one
 * ended, so the line is kept here. After a failure inside of a transaction the server
 * is asked, with a statement that does nothing, whether the transaction is still there:
 * the answer to a failed statement does not say it.
 *
 * @param query Sends one statement to the connection.
 * @returns The same, in line.
 */
function watchMysqlTransaction(
  query: (sql: string, params: readonly unknown[]) => Promise<unknown>,
): (sql: string, params: readonly unknown[]) => Promise<unknown> {
  let last: Promise<unknown> = Promise.resolve();
  let inTransaction = false;
  let failure: { readonly cause: unknown } | undefined;
  const run = async (sql: string, params: readonly unknown[]): Promise<unknown> => {
    if (failure) throw endedByDatabase(failure.cause);
    try {
      const answer = await query(sql, params);
      inTransaction = mysqlInTransaction(answer) ?? inTransaction;
      return answer;
    } catch (cause) {
      if (inTransaction) {
        const now = await query("DO 0", []).then(mysqlInTransaction, () => undefined);
        if (now === false) failure = { cause };
      }
      throw cause;
    }
  };
  return (sql, params) => {
    const outcome = last.then(() => run(sql, params));
    last = outcome.catch(() => undefined);
    return outcome;
  };
}

/**
 * MySQL driver backed by mysql2/promise (lazy-loaded peer dependency).
 *
 * Transactions reserve a single pooled connection via {@link AsyncDriver.reserve}
 * so `BEGIN`/`COMMIT` and the statements between them run on one connection.
 * MySQL has no `RETURNING`; the dialect throws if it is requested.
 *
 * Closing it waits for the statements that are running, but not for a transaction:
 * mysql2 closes its connection, the block fails, and the server undoes it.
 */
function createMysqlDriver(url: string, options?: EngineOptions): AsyncDriver {
  const pool = options?.pool;
  // biome-ignore lint/suspicious/noExplicitAny: mysql2 pool typed at call site.
  let opening: Promise<any> | undefined;
  let closed = false;
  /** The statements that did not end, outside of transactions. */
  const running = new Set<Promise<unknown>>();
  // biome-ignore lint/suspicious/noExplicitAny: see above.
  const open = async (): Promise<any> => {
    const moduleName = "mysql2/promise";
    // biome-ignore lint/suspicious/noExplicitAny: dynamic import of the peer dep.
    const mod = (await import(/* @vite-ignore */ moduleName)) as any;
    const opts: Record<string, unknown> = {
      uri: url,
      typeCast: mysqlCast(options?.driverOptions),
    };
    if (pool?.prePing || pool?.recycleMs !== undefined) {
      throw new Error(
        "pool.prePing and pool.recycleMs are PostgreSQL-only; mysql2 has no equivalent knob.",
      );
    }
    if (pool?.size !== undefined) opts.connectionLimit = pool.size;
    if (pool?.idleTimeoutMs !== undefined) opts.idleTimeout = pool.idleTimeoutMs;
    if (pool?.connectTimeoutMs !== undefined) opts.connectTimeout = pool.connectTimeoutMs;
    Object.assign(opts, options?.driverOptions ?? {});
    return mod.createPool(opts);
  };
  // biome-ignore lint/suspicious/noExplicitAny: see above.
  const ready = async (): Promise<any> => {
    if (closed) throw engineClosed();
    opening ??= open();
    return opening;
  };
  const queryOn = async (
    // biome-ignore lint/suspicious/noExplicitAny: mysql2 queryable (pool or connection).
    queryable: any,
    sql: string,
    params: readonly unknown[],
  ): Promise<unknown> => {
    const [answer] = await queryable.query(sql, params.map(encodeMysqlParam));
    return answer;
  };
  return {
    async execute(sql: string, params: readonly unknown[]): Promise<DriverResult> {
      const answer = ready().then((handle) => queryOn(handle, sql, params));
      running.add(answer);
      try {
        return toMysqlResult(await answer);
      } finally {
        running.delete(answer);
      }
    },
    async reserve(): Promise<ReservedAsyncDriver> {
      // biome-ignore lint/suspicious/noExplicitAny: reserved connection from mysql2.
      const conn: any = await (await ready()).getConnection();
      const query = watchMysqlTransaction((sql, params) => queryOn(conn, sql, params));
      return {
        execute: async (sql, params) => toMysqlResult(await query(sql, params)),
        async release(): Promise<void> {
          conn.release();
        },
        async close(): Promise<void> {
          conn.release();
        },
      };
    },
    async close(): Promise<void> {
      closed = true;
      await Promise.allSettled(running);
      const handle = await opening?.catch(() => undefined);
      await handle?.end();
    },
  };
}
