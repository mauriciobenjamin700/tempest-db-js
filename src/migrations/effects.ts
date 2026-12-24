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
 * @param steps The procedure.
 * @param driver The driver to run it on.
 * @returns What the procedure returns.
 */
export function runSteps<T>(steps: Steps<T>, driver: SyncDriver): T {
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
 * @param steps The procedure.
 * @param driver The driver to run it on.
 * @returns What the procedure returns.
 */
export async function runStepsAsync<T>(
  steps: Steps<T>,
  driver: AsyncDriver | SyncDriver,
): Promise<T> {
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
