/**
 * tempest-db-js — one migration procedure for sync and async drivers.
 *
 * Locking, transactions and introspection are long procedures where the next
 * statement depends on the last result. Writing them once per driver flavour is
 * how two runners come to disagree about when a migration counts as applied. A
 * procedure is a generator that yields what it needs, and the two functions here
 * are the only code that knows whether to wait for it.
 */

import type { AsyncDriver, DriverResult, SyncDriver } from "../engine.js";

/** What a procedure asks for: a statement to run, or time to pass. */
export type Effect =
  | { readonly sql: string; readonly params: readonly unknown[] }
  | { readonly sleepMs: number };

/** A procedure that returns `T` and runs statements through whoever drives it. */
export type Steps<T> = Generator<Effect, T, DriverResult>;

const NOTHING: DriverResult = { rows: [], changes: 0 };

/** How long to wait for another connection to let go of a SQLite database. */
const SQLITE_LOCK_TIMEOUT_MS = 10_000;

/** How long to wait before trying a statement again. */
const SQLITE_LOCK_POLL_MS = 20;

/** Whether an error says another connection holds SQLite's lock. */
function isBusy(error: unknown): boolean {
  return error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message);
}

/** Ask for one effect until SQLite is free for it. */
function* whenFree(effect: Effect): Generator<Effect, DriverResult, DriverResult> {
  const giveUpAt: number = Date.now() + SQLITE_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      return yield effect;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= giveUpAt) throw error;
    }
    yield { sleepMs: SQLITE_LOCK_POLL_MS };
  }
}

/**
 * Make a procedure wait where another connection holds SQLite's lock.
 *
 * In the default journal mode that can be any statement: a `COMMIT` waits for the
 * readers, and a `SELECT` for whoever is committing. A statement that was refused
 * changed nothing and its transaction is still open, so it can be asked for again.
 * `PRAGMA busy_timeout` would do the same with the whole process stopped, and when the
 * other connection belongs to this process it would never get to commit.
 *
 * @param steps The procedure.
 * @returns The same procedure.
 */
function* waitingForSqlite<T>(steps: Steps<T>): Steps<T> {
  let next: IteratorResult<Effect, T> = steps.next();
  while (!next.done) {
    let result: DriverResult;
    try {
      result = yield* whenFree(next.value);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(result);
  }
  return next.value;
}

/**
 * Ask for one statement to be run.
 *
 * @param sql The statement.
 * @param params Its bound parameters.
 * @returns The rows.
 */
export function* query<Row = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
): Steps<Row[]> {
  const result: DriverResult = yield { sql, params };
  return result.rows as Row[];
}

/**
 * Drive a procedure over a sync driver.
 *
 * A failing statement is thrown back into the procedure, so its `catch` and
 * `finally` run as they would around a direct call.
 *
 * @param procedure The procedure.
 * @param driver The driver to run it on.
 * @returns What the procedure returns.
 */
export function runSteps<T>(procedure: Steps<T>, driver: SyncDriver): T {
  const steps: Steps<T> = waitingForSqlite(procedure);
  let next: IteratorResult<Effect, T> = steps.next();
  while (!next.done) {
    const effect: Effect = next.value;
    let result: DriverResult = NOTHING;
    try {
      if ("sql" in effect) result = driver.execute(effect.sql, effect.params);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, effect.sleepMs);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(result);
  }
  return next.value;
}

/**
 * Drive a procedure over an async driver, or a sync one.
 *
 * @param procedure The procedure.
 * @param driver The driver to run it on.
 * @returns What the procedure returns.
 */
export async function runStepsAsync<T>(
  procedure: Steps<T>,
  driver: AsyncDriver | SyncDriver,
): Promise<T> {
  const steps: Steps<T> = waitingForSqlite(procedure);
  let next: IteratorResult<Effect, T> = steps.next();
  while (!next.done) {
    const effect: Effect = next.value;
    let result: DriverResult = NOTHING;
    try {
      if ("sql" in effect) result = await driver.execute(effect.sql, effect.params);
      else await new Promise<void>((resolve) => setTimeout(resolve, effect.sleepMs));
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(result);
  }
  return next.value;
}

/**
 * Drive a procedure on one connection from start to end.
 *
 * A pooled driver runs each statement on whichever connection is free, and a lock
 * or a transaction only means something on the connection that took it.
 *
 * @param steps The procedure.
 * @param driver The driver; pinned when it is pooled.
 * @returns What the procedure returns.
 */
export async function runPinned<T>(
  steps: Steps<T>,
  driver: AsyncDriver | SyncDriver,
): Promise<T> {
  if (!("reserve" in driver) || !driver.reserve) return runStepsAsync(steps, driver);
  const pinned = await driver.reserve();
  try {
    return await runStepsAsync(steps, pinned);
  } finally {
    await pinned.release();
  }
}
