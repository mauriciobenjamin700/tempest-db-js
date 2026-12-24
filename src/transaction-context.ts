/**
 * tempest-db-js — which transaction the running code is inside of.
 *
 * `session.transaction(fn)` pins one connection and hands `fn` a session bound to
 * it. The code `fn` calls does not always use that session: a repository, an
 * outbox or a signal handler holds the one it was built with. What ties them
 * together is the asynchronous context: whatever `fn` starts, however deep, knows
 * which block started it, and a concurrent caller of the same session does not.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AsyncDriver, AsyncSession } from "./engine.js";

/** Raised when a transaction is used in a way that cannot do what was asked. */
export class TransactionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransactionError";
  }
}

/** The state of one open `BEGIN … COMMIT`, shared by everything that runs in it. */
export class TransactionBlock {
  /**
   * Whether statements may still run in it.
   *
   * Turns false right **before** `COMMIT` is sent: a statement queued behind it on
   * the same connection would run after the transaction, in autocommit.
   */
  open = true;
  /** How many `transaction()` calls are joined in this block. */
  depth = 1;
  /**
   * The first statement that failed in it and was not undone by a savepoint.
   *
   * On PostgreSQL that is the reason why everything after it is refused.
   */
  failure: unknown;
  private readonly savepoints = new Set<number>();

  /** Refuse to work in a block that already ended. */
  assertOpen(): void {
    if (this.open) return;
    throw new TransactionError(
      "This transaction has ended. Its session only works inside the transaction() block it was given to: await everything the block starts, and use the engine's session outside of it.",
    );
  }

  /**
   * Take the lowest savepoint number that is free.
   *
   * Numbers are given back when the savepoint ends. The drivers keep every
   * distinct statement text prepared, so a number that only grew would keep two
   * more statements in memory per savepoint, forever.
   */
  takeSavepoint(): number {
    let index = 1;
    while (this.savepoints.has(index)) index += 1;
    this.savepoints.add(index);
    return index;
  }

  /** Give a savepoint number back. */
  freeSavepoint(index: number): void {
    this.savepoints.delete(index);
  }
}

/** One open block, as seen from the code that runs inside of it. */
export interface TransactionFrame {
  /** The session `transaction()` was called on. */
  readonly owner: AsyncSession;
  /** The session bound to the block. */
  readonly scoped: AsyncSession;
  /** What the block runs its statements on. */
  readonly connection: AsyncDriver;
  readonly block: TransactionBlock;
}

/** A frame, and the one it was opened inside of. */
interface LinkedFrame extends TransactionFrame {
  readonly parent: LinkedFrame | undefined;
}

/**
 * One storage for the whole module rather than one per session: before Node 24 an
 * `AsyncLocalStorage` that ran once stays registered for good, so a storage per
 * session would leak one per request.
 */
const frames = new AsyncLocalStorage<LinkedFrame>();

/**
 * Run `fn`, and everything it starts, inside a block.
 *
 * @param frame The block, and the session it belongs to.
 * @param fn The body of the block.
 * @returns Whatever `fn` returned.
 */
export function runInTransaction<T>(frame: TransactionFrame, fn: () => T): T {
  return frames.run({ ...frame, parent: frames.getStore() }, fn);
}

/**
 * Find the innermost open block around the running code that matches.
 *
 * A block that ended is skipped: code it left running goes back to what it would
 * do outside of it.
 *
 * @param matches Which block to look for.
 * @returns Its frame, or `undefined` when the code is in none.
 */
export function findTransaction(
  matches: (frame: TransactionFrame) => boolean,
): TransactionFrame | undefined {
  for (let frame = frames.getStore(); frame; frame = frame.parent) {
    if (frame.block.open && matches(frame)) return frame;
  }
  return undefined;
}
