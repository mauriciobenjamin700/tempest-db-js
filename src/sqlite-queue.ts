/**
 * tempest-db-js — one SQLite connection shared by concurrent callers.
 *
 * SQLite runs a statement synchronously, but an async transaction stays open
 * across `await`s, and the connection has no notion of who is calling: whatever
 * another request runs meanwhile lands inside that transaction, and is rolled back
 * with it. So a transaction holds the connection until it ends, and everybody else
 * waits in line.
 */

import type {
  AsyncDriver,
  DriverResult,
  ReservedAsyncDriver,
  SyncDriver,
} from "./engine.js";
import { TransactionError, findTransaction } from "./transaction-context.js";

/**
 * Adapt a sync SQLite driver to the async interface, one transaction at a time.
 *
 * Code running **inside** the transaction that holds the connection is never made
 * to wait, whichever session it uses: it would be waiting for itself. A second
 * independent transaction from there cannot run at all, since the first one only
 * ends after it, so it is refused.
 *
 * @param driver The driver that owns the connection.
 * @returns The queued driver.
 */
export function queueSqlite(driver: SyncDriver): AsyncDriver {
  let holder: ReservedAsyncDriver | null = null;
  let closed = false;
  const waiting: (() => void)[] = [];

  /** Whether the running code is part of the transaction that holds the connection. */
  const holding = (): boolean =>
    holder !== null &&
    findTransaction((frame) => frame.connection === holder) !== undefined;

  /** Run `work` now, or when everybody ahead of the caller is done. */
  const inTurn = async <T>(work: () => T): Promise<T> => {
    if (holder === null || holding()) return work();
    return new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        try {
          resolve(work());
        } catch (error) {
          reject(error);
        }
      });
    });
  };

  /** Serve the line, until somebody in it takes the connection for a transaction. */
  const serve = (): void => {
    let served = 0;
    for (const next of waiting) {
      if (holder !== null) break;
      next();
      served += 1;
    }
    waiting.splice(0, served);
  };

  /** Read rows one by one, each step taken with `step`. */
  async function* rowsOf(
    sql: string,
    params: readonly unknown[],
    step: <T>(work: () => T) => Promise<T>,
  ): AsyncIterableIterator<Record<string, unknown>> {
    let rows: Iterator<Record<string, unknown>> | undefined;
    try {
      for (;;) {
        const next = await step(() => {
          rows ??= driver.iterate
            ? driver.iterate(sql, params)
            : driver.execute(sql, params).rows.values();
          return rows.next();
        });
        if (next.done) return;
        yield next.value;
      }
    } finally {
      rows?.return?.();
    }
  }

  /** Give the connection to one transaction. */
  const grant = (): ReservedAsyncDriver => {
    const release = async (): Promise<void> => {
      if (holder !== lease) return;
      holder = null;
      serve();
    };
    const lease: ReservedAsyncDriver = {
      execute: async (sql, params): Promise<DriverResult> => driver.execute(sql, params),
      iterate: (sql, params) => rowsOf(sql, params, async (work) => work()),
      release,
      close: release,
    };
    holder = lease;
    return lease;
  };

  return {
    execute: (sql, params) => inTurn(() => driver.execute(sql, params)),
    iterate: (sql, params) => rowsOf(sql, params, inTurn),
    reserve: async (): Promise<ReservedAsyncDriver> => {
      if (holding()) {
        throw new TransactionError(
          "This code already holds a transaction on this SQLite connection, so a second independent one could never start. Join the open block with its own session (tx.transaction), or use tx.beginNested for work that can be undone on its own.",
        );
      }
      return inTurn(grant);
    },
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await inTurn(() => driver.close());
    },
  };
}
