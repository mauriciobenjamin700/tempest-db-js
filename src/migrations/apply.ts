/**
 * tempest-db-js — running migrations against a database.
 *
 * One migration is one unit: its statements and the row that says it was applied
 * commit together or not at all, and two processes that start at the same time do
 * not run it twice. How far a database can keep that promise differs:
 *
 * - PostgreSQL: a transaction under an advisory lock.
 * - SQLite: `BEGIN IMMEDIATE`, which is both.
 * - MySQL: neither. Its DDL commits by itself, statement by statement.
 *
 * Everything that can fail without a database fails before the first statement: the
 * whole migration is rendered up front.
 */

import type { Dialect } from "../url.js";
import { quoteLiteral } from "./ddl-common.js";
import { renderOperation } from "./ddl.js";
import { type Steps, query } from "./effects.js";
import { type FailureState, MigrationFailed } from "./failure.js";
import { topoOrder } from "./graph.js";
import { type SchemaIR, type TableIR, emptySchema } from "./ir.js";
import { lowerOperation } from "./lower.js";
import {
  AsyncMigration,
  type Direction,
  type Migration,
  recordOperations,
} from "./migration.js";
import type { Operation } from "./operations.js";
import { orderOperations } from "./order.js";
import {
  type SqlStatement,
  foreignKeysPragma,
  splitStatements,
  transactionControl,
  uselessPragma,
} from "./sql-text.js";
import { guardIntegrity, rebuildTable } from "./sqlite-rebuild.js";
import { applyOperation } from "./state.js";
import {
  type AppliedRevision,
  type VersionTable,
  createVersionTableSql,
  findVersionTable,
  forgetRevision,
  readApplied,
  recordRevision,
} from "./version-table.js";

/** One thing to run. */
export type Task =
  | {
      readonly kind: "sql";
      readonly sql: string;
      /** Whether it comes from an `op.execute()`. */
      readonly handWritten: boolean;
    }
  | { readonly kind: "rebuild"; readonly from: TableIR; readonly to: TableIR };

/** A migration rendered for one database at one point of the history. */
export interface PreparedRun {
  readonly migration: Migration;
  readonly direction: Direction;
  readonly transactional: boolean;
  readonly tasks: readonly Task[];
  /**
   * What SQLite's foreign key enforcement has to be while it runs, or `null` to
   * leave it alone. It can only change outside a transaction.
   */
  readonly foreignKeys: boolean | null;
}

/** What every step of a run needs to know. */
export interface RunContext {
  readonly migrations: readonly Migration[];
  readonly dialect: Dialect;
  readonly appliedAt: string;
}

/** A run that knows which schema it is for. */
interface OpenRun extends RunContext {
  readonly versions: VersionTable;
}

/** The first half of the advisory lock key: `tdjs` in ASCII. */
const LOCK_CLASS = 0x74646a73;

/** How long to wait before asking for the advisory lock again. */
const LOCK_POLL_MS = 100;

/**
 * The schema a database has, given what is applied to it.
 *
 * @param migrations All known migrations.
 * @param applied The revisions it has.
 */
export function schemaOf(
  migrations: readonly Migration[],
  applied: ReadonlySet<string>,
): SchemaIR {
  let schema: SchemaIR = emptySchema();
  for (const migration of topoOrder(migrations)) {
    if (!applied.has(migration.revision)) continue;
    for (const op of recordOperations(migration, "up"))
      schema = applyOperation(schema, op);
  }
  return schema;
}

/** Refuse a pragma that would be recorded as applied without having changed anything. */
function refuseUseless(statements: readonly SqlStatement[]): void {
  for (const statement of statements) {
    const name: string | null = uselessPragma(statement);
    if (name === null) continue;
    throw new Error(
      `PRAGMA ${name} has no effect inside a transaction, and the migration runs in one. Move it to a migration of its own and add \`transaction: false\` to that migration.`,
    );
  }
}

/** Collects the tasks of one migration and what its raw SQL asks for. */
class TaskList {
  readonly tasks: Task[] = [];
  foreignKeys: boolean | null = null;
  private inTransaction = false;

  constructor(
    private readonly dialect: Dialect,
    private readonly transactional: boolean,
  ) {}

  /** Add the text of an `op.execute()`. */
  addScript(sql: string): void {
    const statements = splitStatements(sql, this.dialect);
    if (statements.length === 0) return;
    if (this.dialect === "sqlite" && this.transactional) refuseUseless(statements);
    for (const statement of statements) {
      const control = transactionControl(statement);
      if (control === null) continue;
      if (this.transactional) {
        throw new Error(
          `op.execute() runs ${JSON.stringify(statement.text.slice(0, 60))}, and the migration already runs in a transaction that records it as applied. Remove the BEGIN/COMMIT, or add \`transaction: false\` to the migration to manage the transaction yourself.`,
        );
      }
      this.inTransaction = control === "begin";
    }
    if (
      this.dialect === "mysql" ||
      (this.dialect === "postgresql" && this.transactional)
    ) {
      this.addSql(sql, true);
      return;
    }
    for (const statement of statements) {
      const pragma: boolean | null =
        this.dialect === "sqlite" ? foreignKeysPragma(statement) : null;
      if (pragma !== null) this.foreignKeys ??= pragma;
      if (pragma === null || !this.transactional) this.addSql(statement.text, true);
    }
  }

  addSql(sql: string, handWritten = false): void {
    this.tasks.push({ kind: "sql", sql, handWritten });
  }

  addRebuild(from: TableIR, to: TableIR): void {
    this.tasks.push({ kind: "rebuild", from, to });
    this.foreignKeys = false;
  }

  /** Refuse to end with a transaction the migration forgot to close. */
  finish(): void {
    if (this.inTransaction) {
      throw new Error(
        "op.execute() opens a transaction and never commits it, so nothing after it, including the record that the migration was applied, would be saved.",
      );
    }
  }
}

/**
 * The operations of a migration as the database takes them.
 *
 * They are put in an order that can run. On SQLite that has to happen before a change
 * becomes a rebuild, which carries the table as it was at that point. MySQL keeps the
 * order of the file.
 */
function stepsOf(
  migration: Migration,
  direction: Direction,
  dialect: Dialect,
  before: SchemaIR,
): Operation[] {
  const recorded: Operation[] = recordOperations(migration, direction);
  const operations: Operation[] =
    dialect === "sqlite" ? orderOperations(recorded, before) : recorded;
  let schema: SchemaIR = before;
  const steps: Operation[] = operations.flatMap((op, at) => {
    const lowered = lowerOperation(op, dialect, schema, operations.slice(0, at));
    schema = lowered.reduce(applyOperation, schema);
    return lowered;
  });
  return dialect === "postgresql" ? orderOperations(steps, before) : steps;
}

/**
 * Render a migration for the database it is about to run on.
 *
 * @param migration The migration.
 * @param direction Which way to run it.
 * @param context The other migrations and the dialect.
 * @param applied The revisions the database has.
 * @returns What to run.
 */
export function prepareRun(
  migration: Migration,
  direction: Direction,
  context: RunContext,
  applied: ReadonlySet<string>,
): PreparedRun {
  const { dialect, migrations } = context;
  const transactional: boolean = migration.transaction !== false && dialect !== "mysql";
  const list = new TaskList(dialect, transactional);
  let schema: SchemaIR = schemaOf(migrations, applied);
  const steps: Operation[] = stepsOf(migration, direction, dialect, schema);
  steps.forEach((step, at) => {
    const later: Operation[] = transactional ? steps.slice(at + 1) : [];
    if (step.kind === "execute") {
      list.addScript(step.up);
    } else if (step.kind === "recreate_table" && dialect === "sqlite") {
      list.addRebuild(step.from, step.to);
    } else {
      for (const sql of renderOperation(step, dialect, { schema, later })) {
        list.addSql(sql);
      }
      if (step.kind === "drop_table") list.foreignKeys = false;
    }
    schema = applyOperation(schema, step);
  });
  list.finish();
  return {
    migration,
    direction,
    transactional,
    tasks: list.tasks,
    foreignKeys: dialect === "sqlite" ? list.foreignKeys : null,
  };
}

/** Remembers how far a run got, for the error that may come from it. */
interface Progress {
  /** The statement in progress. */
  sql: string | undefined;
  /** Whether any task was reached. */
  started: boolean;
}

/** Run the tasks of a migration, one by one. */
function* runTasks(run: PreparedRun, progress: Progress): Steps<void> {
  for (const task of run.tasks) {
    progress.started = true;
    if (task.kind === "sql") {
      progress.sql = task.sql;
      yield* query(task.sql);
    } else {
      progress.sql = undefined;
      const rebuild: Steps<void> = rebuildTable(
        task.from,
        task.to,
        run.migration.mayLose ?? {},
      );
      yield* run.transactional ? rebuild : isolatedRebuild(rebuild);
    }
  }
  progress.sql = undefined;
}

/** A rebuild in a migration without a transaction still needs one of its own. */
function* isolatedRebuild(rebuild: Steps<void>): Steps<void> {
  yield* query("BEGIN IMMEDIATE");
  try {
    yield* guardIntegrity(rebuild, true);
    yield* query("COMMIT");
  } catch (error) {
    yield* rollback();
    throw error;
  }
}

/** Roll back, keeping the error that made it necessary as the one to report. */
function* rollback(): Steps<void> {
  try {
    yield* query("ROLLBACK");
  } catch {
    return;
  }
}

/** Record a revision as applied, or forget it. */
function* updateVersion(run: PreparedRun, context: OpenRun): Steps<void> {
  if (run.direction === "up") {
    yield* recordRevision(run.migration, context.appliedAt, context.versions);
  } else {
    yield* forgetRevision(run.migration.revision, context.versions);
  }
}

/** Whether two readings of the version table name the same revisions. */
function sameRevisions(
  a: readonly AppliedRevision[],
  b: readonly AppliedRevision[],
): boolean {
  const names: Set<string> = new Set(a.map((row) => row.revision));
  return names.size === b.length && b.every((row) => names.has(row.revision));
}

/** What came out of trying to run a migration. */
interface Attempt {
  /** What the database has now. */
  readonly applied: readonly AppliedRevision[];
  /** False when another process changed that in between, and nothing was run. */
  readonly ran: boolean;
}

/**
 * Run a prepared migration if the database is still where it was prepared for.
 *
 * It has to be called with the lock held.
 */
function* runIfCurrent(
  run: PreparedRun,
  context: OpenRun,
  expected: readonly AppliedRevision[],
  progress: Progress,
): Steps<Attempt> {
  yield* query(createVersionTableSql(context.versions));
  const applied: AppliedRevision[] = yield* readApplied(context.versions);
  if (!sameRevisions(applied, expected)) return { applied, ran: false };
  const work: Steps<void> = runTasks(run, progress);
  const rebuilds: boolean = run.tasks.some((task) => task.kind === "rebuild");
  yield* run.transactional && run.foreignKeys === false
    ? guardIntegrity(work, rebuilds)
    : work;
  yield* updateVersion(run, context);
  return { applied: yield* readApplied(context.versions), ran: true };
}

/** End a transaction the way its work ended. */
function* commitOrRollBack(work: Steps<Attempt>): Steps<Attempt> {
  try {
    const attempt: Attempt = yield* work;
    yield* query(attempt.ran ? "COMMIT" : "ROLLBACK");
    return attempt;
  } catch (error) {
    yield* rollback();
    throw error;
  }
}

/** The key of the advisory lock, one per schema migrations run in. */
export function advisoryLockKey({ schema }: VersionTable): string {
  return `${LOCK_CLASS}, hashtext(${quoteLiteral(schema ?? "")})`;
}

/**
 * Ask for the advisory lock until it is free.
 *
 * It asks again and again instead of blocking in one statement. A session blocked on
 * the lock holds a snapshot, and `CREATE INDEX CONCURRENTLY` in the migration that
 * has the lock waits for every snapshot to go away: each would wait for the other.
 *
 * @param key What {@link advisoryLockKey} answers.
 * @param scope `transaction` for a lock the commit releases.
 */
function* takeAdvisoryLock(key: string, scope: "transaction" | "session"): Steps<void> {
  const inTransaction: boolean = scope === "transaction";
  const lock: string = inTransaction
    ? "pg_try_advisory_xact_lock"
    : "pg_try_advisory_lock";
  for (;;) {
    if (inTransaction) yield* query("BEGIN ISOLATION LEVEL READ COMMITTED");
    let locked = false;
    try {
      const [row] = yield* query<{ locked: unknown }>(`SELECT ${lock}(${key}) AS locked`);
      locked = row?.locked !== false;
    } finally {
      if (inTransaction && !locked) yield* rollback();
    }
    if (locked) return;
    yield { sleepMs: LOCK_POLL_MS };
  }
}

/** Run a migration on PostgreSQL. */
function* runOnPostgres(
  run: PreparedRun,
  key: string,
  work: Steps<Attempt>,
): Steps<Attempt> {
  if (run.transactional) {
    yield* takeAdvisoryLock(key, "transaction");
    return yield* commitOrRollBack(work);
  }
  yield* takeAdvisoryLock(key, "session");
  try {
    return yield* work;
  } finally {
    yield* query(`SELECT pg_advisory_unlock(${key})`);
  }
}

/** Open a write transaction, which no other writer gets into. */
function* beginImmediate(): Steps<void> {
  try {
    yield* query("BEGIN IMMEDIATE");
  } catch (error) {
    if (!/within a transaction/i.test(String(error))) throw error;
    throw new Error(
      "the connection already has a transaction open, and a migration needs one of its own. Migrate outside it.",
      { cause: error },
    );
  }
}

/** Run a migration on SQLite, with foreign keys the way it needs them. */
function* runOnSqlite(run: PreparedRun, work: Steps<Attempt>): Steps<Attempt> {
  const [row] = yield* query<{ foreign_keys: number }>("PRAGMA foreign_keys");
  const previous: boolean = Number(row?.foreign_keys) === 1;
  if (run.foreignKeys !== null && run.foreignKeys !== previous) {
    yield* query(`PRAGMA foreign_keys=${run.foreignKeys ? "ON" : "OFF"}`);
  }
  try {
    if (!run.transactional) return yield* work;
    yield* beginImmediate();
    return yield* commitOrRollBack(work);
  } finally {
    if (run.foreignKeys !== null) {
      yield* query(`PRAGMA foreign_keys=${previous ? "ON" : "OFF"}`);
    }
  }
}

/** Run a migration under whatever the database has for a lock and a transaction. */
function* runPrepared(
  run: PreparedRun,
  context: OpenRun,
  expected: readonly AppliedRevision[],
  progress: Progress,
): Steps<Attempt> {
  const work: Steps<Attempt> = runIfCurrent(run, context, expected, progress);
  switch (context.dialect) {
    case "postgresql":
      return yield* runOnPostgres(run, advisoryLockKey(context.versions), work);
    case "sqlite":
      return yield* runOnSqlite(run, work);
    case "mysql":
      return yield* work;
  }
}

/** Refuse to revert a revision while one built on it is applied. */
function assertNothingAbove(revision: string, applied: readonly AppliedRevision[]): void {
  const child = applied.find((row) => row.downRevision.includes(revision));
  if (child) {
    throw new Error(
      `${child.revision} was applied on top of ${revision} by another process while this one was running.`,
    );
  }
}

/**
 * Run one migration, unless another process got there first.
 *
 * @param migration The migration.
 * @param direction Which way to run it.
 * @param context The other migrations, the dialect and the clock.
 * @param known What the database had when it was last read.
 * @param completed The revisions this run already finished, for the error.
 * @returns What the database has now, and whether this call is what changed it.
 * @throws MigrationFailed When anything goes wrong; its `state` says what is left.
 */
function* runMigration(
  migration: Migration,
  direction: Direction,
  context: OpenRun,
  known: readonly AppliedRevision[],
  completed: readonly string[],
): Steps<Attempt> {
  const progress: Progress = { sql: undefined, started: false };
  let applied: readonly AppliedRevision[] = known;
  let transactional = true;
  let prepared = false;
  try {
    for (;;) {
      const revisions: Set<string> = new Set(applied.map((row) => row.revision));
      if (revisions.has(migration.revision) === (direction === "up")) {
        return { applied, ran: false };
      }
      if (direction === "down") assertNothingAbove(migration.revision, applied);
      prepared = false;
      const run: PreparedRun = prepareRun(migration, direction, context, revisions);
      prepared = true;
      transactional = run.transactional;
      const attempt: Attempt = yield* runPrepared(run, context, applied, progress);
      if (attempt.ran) return attempt;
      applied = attempt.applied;
    }
  } catch (cause) {
    const untouched: boolean = !prepared || (!transactional && !progress.started);
    const state: FailureState = untouched
      ? "untouched"
      : transactional
        ? "rolled back"
        : "partly applied";
    throw new MigrationFailed({
      migration,
      direction,
      dialect: context.dialect,
      state,
      sql: progress.sql,
      completed,
      cause,
    });
  }
}

/**
 * Refuse a run with an async migration in it before the first one starts.
 *
 * Any other error a migration throws belongs to it alone: the ones before it run.
 */
function assertSynchronous(
  migrations: readonly Migration[],
  direction: Direction,
  dialect: Dialect,
): void {
  for (const migration of migrations) {
    try {
      recordOperations(migration, direction);
    } catch (cause) {
      if (!(cause instanceof AsyncMigration)) continue;
      throw new MigrationFailed({
        migration,
        direction,
        dialect,
        state: "untouched",
        completed: [],
        cause,
      });
    }
  }
}

/**
 * Apply every migration a database does not have yet, parents first.
 *
 * @param context The migrations, the dialect and the clock.
 * @returns The revisions this run applied.
 */
export function* upgradeSteps(context: RunContext): Steps<string[]> {
  const completed: string[] = [];
  const versions: VersionTable = yield* findVersionTable(context.dialect);
  const run: OpenRun = { ...context, versions };
  let applied: readonly AppliedRevision[] = yield* readApplied(versions);
  const known: Set<string> = new Set(applied.map((row) => row.revision));
  const order: Migration[] = topoOrder(context.migrations);
  const pending: Migration[] = order.filter((one) => !known.has(one.revision));
  assertSynchronous(pending, "up", context.dialect);
  for (const migration of order) {
    const attempt: Attempt = yield* runMigration(
      migration,
      "up",
      run,
      applied,
      completed,
    );
    applied = attempt.applied;
    if (attempt.ran) completed.push(migration.revision);
  }
  return completed;
}

/**
 * Choose what a downgrade reverts: the reverse of the order it was applied in.
 *
 * On a branched history the graph does not say which branch came last; the time
 * recorded with each revision does. Revisions one run applied together carry the
 * same time, and that run followed the graph, so the graph decides between them. It
 * also decides when a recorded time is not a date.
 *
 * @param migrations All known migrations.
 * @param applied What the database has.
 * @param steps How many to revert.
 * @returns The migrations to revert, first one first.
 * @throws Error When one of them has no file, so there is no way to revert it.
 */
export function chooseReverted(
  migrations: readonly Migration[],
  applied: readonly AppliedRevision[],
  steps: number,
): Migration[] {
  const order: string[] = topoOrder(migrations).map((m) => m.revision);
  const byRevision: Map<string, Migration> = new Map(
    migrations.map((m) => [m.revision, m]),
  );
  const parentsOf = (row: AppliedRevision): readonly string[] =>
    byRevision.get(row.revision)?.downRevision ?? row.downRevision;
  const later = (a: AppliedRevision, b: AppliedRevision): number => {
    const byTime: number = Date.parse(b.appliedAt) - Date.parse(a.appliedAt);
    return byTime || order.indexOf(b.revision) - order.indexOf(a.revision);
  };
  const chosen: Migration[] = [];
  let left: readonly AppliedRevision[] = applied;
  while (chosen.length < steps && left.length > 0) {
    const parents: Set<string> = new Set(left.flatMap(parentsOf));
    const [last] = left.filter((row) => !parents.has(row.revision)).sort(later);
    if (!last) break;
    const migration: Migration | undefined = byRevision.get(last.revision);
    if (!migration) {
      throw new Error(
        `revision ${last.revision} is applied, but no migration file has it, so it cannot be reverted.`,
      );
    }
    chosen.push(migration);
    left = left.filter((row) => row !== last);
  }
  return chosen;
}

/**
 * Check how many revisions a downgrade was asked for.
 *
 * @param steps The number.
 * @throws RangeError When it is not a whole number of at least one. `slice(-steps)`
 *   once turned a zero into "all of them".
 */
export function assertSteps(steps: number): void {
  if (!Number.isInteger(steps) || steps < 1) {
    throw new RangeError(
      `downgrade takes a whole number of revisions, at least 1; got ${steps}.`,
    );
  }
}

/**
 * Revert the last applied migrations, newest first.
 *
 * @param context The migrations and the dialect.
 * @param steps How many to revert.
 * @returns The revisions this run reverted.
 */
export function* downgradeSteps(context: RunContext, steps: number): Steps<string[]> {
  const completed: string[] = [];
  const versions: VersionTable = yield* findVersionTable(context.dialect);
  const run: OpenRun = { ...context, versions };
  let applied: readonly AppliedRevision[] = yield* readApplied(versions);
  const chosen: Migration[] = chooseReverted(context.migrations, applied, steps);
  assertSynchronous(chosen, "down", context.dialect);
  for (const migration of chosen) {
    const attempt: Attempt = yield* runMigration(
      migration,
      "down",
      run,
      applied,
      completed,
    );
    applied = attempt.applied;
    if (attempt.ran) completed.push(migration.revision);
  }
  return completed;
}
