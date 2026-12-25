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
import { RowFeed, type RowStream, engineClosed } from "./row-feed.js";
import {
  type TransactionBlock,
  TransactionError,
  type TransactionStream,
  findTransaction,
} from "./transaction-context.js";
import { watchTransaction } from "./transaction-watch.js";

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
  /** The connection, watched over for the transaction that holds it. */
  let connection: SyncDriver = driver;
  let closed = false;
  /** The streams that hold a statement open, outside of any transaction. */
  const streams = new Set<RowFeed>();
  const waiting: (() => void)[] = [];

  /** The transaction that holds the connection, when the running code is part of it. */
  const holding = (): TransactionBlock | undefined =>
    holder === null ? undefined : findTransaction((block) => block.connection === holder);

  /**
   * Run `work` now, or when everybody ahead of the caller is done. From inside the
   * transaction that holds the connection, the line is the one of its savepoints.
   *
   * @param work What to run.
   * @param started Whether it goes on with something that started before `close()`.
   */
  const inTurn = async <T>(
    work: (block?: TransactionBlock) => T,
    started = false,
  ): Promise<T> => {
    const block = holding();
    if (block) return block.turn<T>(undefined, () => work(block));
    if (closed && !started)
      throw engineClosed("the engine is closed, so the database is not open");
    return inLine(work);
  };

  /** Run `work` when everybody ahead of it is done. */
  const inLine = async <T>(work: () => T): Promise<T> => {
    if (holder === null) return work();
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

  /**
   * Read rows one by one, each step taken with `step`.
   *
   * While nobody holds the connection a step needs no turn, and takes no promise.
   */
  const rowsOf = (
    sql: string,
    params: readonly unknown[],
    step: <T>(work: (block?: TransactionBlock) => T, started: boolean) => Promise<T>,
  ): RowStream => {
    let rows: Iterator<Record<string, unknown>> | undefined;
    let around: TransactionBlock | undefined;
    const open = (block?: TransactionBlock): Iterator<Record<string, unknown>> => {
      around = block;
      if (around) around.adopt(stream);
      else if (step === inTurn) streams.add(feed);
      return connection.iterate
        ? connection.iterate(sql, params)
        : connection.execute(sql, params).rows.values();
    };
    const feed: RowFeed = new RowFeed({
      next: async () => {
        const next = await step((block) => {
          rows ??= open(block);
          return rows.next();
        }, rows !== undefined);
        if (next.done) letGo();
        return next.done ? next : { done: false, value: [next.value] };
      },
      now: () => {
        if (!rows || holder !== null) return undefined;
        return rows.next().value ?? undefined;
      },
      return: async () => {
        letGo();
        rows?.return?.();
      },
    });
    const stream: TransactionStream = { stop: (reason) => feed.end(reason) };
    const letGo = (): void => {
      around?.forget(stream);
      streams.delete(feed);
    };
    return feed.stream();
  };

  /** Give the connection to one transaction. */
  const grant = (): ReservedAsyncDriver => {
    const release = async (): Promise<void> => {
      if (holder !== lease) return;
      holder = null;
      connection = driver;
      serve();
    };
    const lease: ReservedAsyncDriver = {
      execute: async (sql, params): Promise<DriverResult> =>
        connection.execute(sql, params),
      iterate: (sql, params) => rowsOf(sql, params, async (work) => work()),
      release,
      close: release,
    };
    holder = lease;
    connection = watchTransaction(driver);
    return lease;
  };

  return {
    execute: (sql, params) => inTurn(() => connection.execute(sql, params)),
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
      if (holding()) {
        driver.close();
        return;
      }
      await Promise.all([...streams].map((feed) => feed.settle()));
      await inLine(() => driver.close());
    },
  };
}
