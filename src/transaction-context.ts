/**
 * tempest-db-js — which transaction the running code is inside of.
 *
 * `session.transaction(fn)` pins one connection and hands `fn` a session bound to
 * it. The code `fn` calls does not always use that session: a repository, an
 * outbox or a signal handler holds the one it was built with. What ties them
 * together is the asynchronous context: whatever `fn` starts, however deep, knows
 * which block started it, and a concurrent caller of the same session does not.
 *
 * The same context says which **savepoint** a statement belongs to. The savepoints
 * of a connection are a stack: undoing one undoes everything that ran since it was
 * opened, whoever ran it. So while one is open, only what comes from inside of it
 * may run, and the rest of the block waits.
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

const BLOCK_ENDED =
  "This transaction has ended. Its session only works inside the transaction() block it was given to: await everything the block starts, and use the engine's session outside of it.";

const SAVEPOINT_ENDED =
  "This savepoint has ended. Its session only works inside the beginNested() block it was given to: await everything the block starts, and use the session of the transaction outside of it.";

const STILL_RUNNING =
  "A savepoint is still running: the block it belongs to ended without waiting for it. Await every beginNested(), with Promise.allSettled when several run together and one of them may fail. The block was undone, so nothing is committed in half.";

const STREAM_UNDONE =
  "The savepoint this stream was opened in was undone, and the stream ended with it.";

const CANNOT_UNDO =
  "Nothing can be committed: a savepoint of this transaction could not be undone, so work that was reported as failed is still in it.";

/** A stream that is read inside of a transaction. */
export interface TransactionStream {
  /**
   * End it before its last row.
   *
   * @param reason What the next pull rejects with.
   */
  stop(reason: TransactionError): Promise<void>;
}

/** The whole of an open block, or one savepoint inside of it. */
export class TransactionScope {
  /** Whether new statements may still belong to it. */
  open = true;
  /** Whether what is around it undid it, or ended, before it finished by itself. */
  cut = false;
  /** How many savepoints it is inside of, itself included. */
  readonly level: number;
  /** The streams opened in it that were not read to the end. */
  readonly streams = new Set<TransactionStream>();

  /**
   * @param block The block it is part of.
   * @param parent What it was opened inside of. Absent for the block itself.
   */
  constructor(
    readonly block: TransactionBlock,
    readonly parent?: TransactionScope,
  ) {
    this.level = parent ? parent.level + 1 : 0;
  }

  /**
   * The name of its savepoint.
   *
   * Two that are open at once are never on the same level, so the level is enough,
   * and names are used again. The drivers keep each distinct statement text
   * prepared: a number that only grew would keep more of them for ever.
   */
  get savepoint(): string {
    return `qsp_${this.level}`;
  }
}

/** Something waiting for its turn in a block. */
interface Waiter {
  /** The scope of the session it was asked on. */
  readonly own: TransactionScope | undefined;
  /** The scope of the code that asked. */
  readonly from: TransactionScope | undefined;
  /** Whether it opens a savepoint, which only happens with nothing else running. */
  readonly opens: boolean;
  start(): void;
  refuse(reason: TransactionError): void;
}

/** The innermost scope that still takes statements, from one outwards. */
function nearestOpen(scope: TransactionScope | undefined): TransactionScope | undefined {
  let current: TransactionScope | undefined = scope;
  while (current && !current.open) current = current.parent;
  return current;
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
  /** The block itself, outside of every savepoint. */
  readonly root = new TransactionScope(this);
  /** The session bound to the block. */
  session: AsyncSession | undefined;
  /** The innermost savepoint, or the block when none is open. */
  private top: TransactionScope = this.root;
  /** How many statements were started and did not finish. */
  private running = 0;
  /** Those whose turn did not come, in order of arrival. */
  private readonly waiting: Waiter[] = [];
  /** Called when nothing is running. */
  private idle: (() => void)[] = [];
  /** Why the block can no longer be committed, when a savepoint was not undone. */
  private condemned: TransactionError | undefined;

  /**
   * @param owner The session `transaction()` was called on.
   * @param connection What the block runs its statements on.
   */
  constructor(
    readonly owner?: AsyncSession,
    readonly connection?: AsyncDriver,
  ) {}

  /**
   * Refuse to work in what already ended, or can no longer be committed.
   *
   * @param scope The scope of the session that was asked.
   * @throws TransactionError Saying which of the two it is.
   */
  assertUsable(scope: TransactionScope = this.root): void {
    if (!this.open) throw new TransactionError(BLOCK_ENDED);
    if (!scope.open) throw new TransactionError(SAVEPOINT_ENDED);
    if (this.condemned) {
      const { message, cause } = this.condemned;
      throw new TransactionError(message, { cause });
    }
  }

  /**
   * Run one statement when its turn comes.
   *
   * It runs at once, in the same tick, unless a savepoint it is not part of is open.
   * Being part of it is either coming from code its body started, or having been
   * asked on its own session.
   *
   * @param own The scope of the session it was asked on, when that is one of the block.
   * @param work Runs the statement.
   * @returns What `work` returned.
   */
  async turn<T>(
    own: TransactionScope | undefined,
    work: () => T | Promise<T>,
  ): Promise<T> {
    this.assertUsable(own);
    if (this.waiting.length === 0 && this.admits(own, undefined)) this.running += 1;
    else await this.wait(own, false);
    try {
      this.assertUsable();
      return await work();
    } finally {
      this.done();
    }
  }

  /**
   * Open a savepoint when its turn comes: after those asked for before it, on the same
   * level, and after every statement that is still running.
   *
   * @param own The scope of the session it was asked on.
   * @param send Sends the `SAVEPOINT`.
   * @returns The new scope.
   */
  async openSavepoint(
    own: TransactionScope,
    send: (scope: TransactionScope) => Promise<unknown>,
  ): Promise<TransactionScope> {
    this.assertUsable(own);
    await this.wait(own, true);
    const scope: TransactionScope = this.top;
    try {
      this.assertUsable(scope);
      await send(scope);
      return scope;
    } catch (error) {
      this.leave(scope);
      throw error;
    } finally {
      this.done();
    }
  }

  /** Put a new scope on the stack, for whoever has nobody to wait for. */
  push(): TransactionScope {
    this.top = new TransactionScope(this, this.top);
    return this.top;
  }

  /**
   * Get a savepoint ready to be released: nothing new joins it, and what its body
   * started without waiting for ends first.
   *
   * @param scope The savepoint.
   * @throws TransactionError When what is around it already ended it, when one inside
   *   of it is still running, or when it holds work that should have been undone.
   */
  async settle(scope: TransactionScope): Promise<void> {
    this.assertUsable(scope);
    if (this.nestedIn(scope)) throw new TransactionError(STILL_RUNNING);
    scope.open = false;
    await this.quiet();
    if (!this.open || scope.cut) throw new TransactionError(SAVEPOINT_ENDED);
  }

  /**
   * Get a savepoint ready to be undone, together with those inside of it that are
   * still running.
   *
   * The streams opened in them end first: PostgreSQL drops their cursors with the
   * savepoint, and using one after that would fail the transaction, while
   * `better-sqlite3` refuses to undo anything while a stream is open.
   *
   * @param scope The savepoint.
   * @returns Whether it is still there to be undone.
   */
  async abandon(scope: TransactionScope): Promise<boolean> {
    if (!this.open || scope.cut) return false;
    const undone: TransactionScope[] = this.upTo(scope);
    for (const inner of undone) {
      inner.open = false;
      inner.cut = inner !== scope;
    }
    this.top = scope;
    await this.quiet();
    await stopStreams(undone, STREAM_UNDONE);
    return this.open && !scope.cut;
  }

  /**
   * Take a savepoint out of the stack, and let the next in line run.
   *
   * @param scope The savepoint. Its streams go on in what is around it.
   */
  leave(scope: TransactionScope): void {
    scope.open = false;
    const { parent } = scope;
    if (!parent || scope.cut) return;
    for (const stream of scope.streams) parent.streams.add(stream);
    scope.streams.clear();
    this.top = parent;
    this.serve();
  }

  /**
   * Record whether a savepoint was undone.
   *
   * One that was not leaves in the transaction what its caller was told is gone, so
   * the transaction must not be committed. Undoing a savepoint around it repairs that.
   *
   * @param failure The error of the `ROLLBACK TO`, or `undefined` when it worked.
   */
  undone(failure: unknown): void {
    if (failure === undefined) this.condemned = undefined;
    else if (failure instanceof TransactionError) this.condemned = failure;
    else this.condemned = new TransactionError(CANNOT_UNDO, { cause: failure });
  }

  /**
   * Check that a block whose body ended can be committed.
   *
   * @throws TransactionError When a savepoint is still running, or was not undone.
   */
  assertComplete(): void {
    this.assertUsable();
    if (this.nestedIn(this.root)) throw new TransactionError(STILL_RUNNING);
  }

  /** End the block: whatever still wants to run in it is refused. */
  async close(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    const ended: TransactionScope[] = this.upTo(this.root);
    for (const scope of ended) {
      scope.open = false;
      scope.cut = true;
    }
    for (const waiter of this.waiting.splice(0)) {
      waiter.refuse(new TransactionError(BLOCK_ENDED));
    }
    await stopStreams(ended, BLOCK_ENDED);
  }

  /**
   * Tie a stream to the scope that is open now, where its cursor lives.
   *
   * @param stream The stream.
   */
  adopt(stream: TransactionStream): void {
    this.top.streams.add(stream);
  }

  /** Forget a stream that was read to the end. */
  forget(stream: TransactionStream): void {
    for (const scope of this.upTo(this.root)) scope.streams.delete(stream);
  }

  /** The scopes from the innermost one out to `scope`. */
  private upTo(scope: TransactionScope): TransactionScope[] {
    const scopes: TransactionScope[] = [];
    let current: TransactionScope | undefined = this.top;
    while (current && current !== scope) {
      scopes.push(current);
      current = current.parent;
    }
    scopes.push(scope);
    return scopes;
  }

  /** Whether a savepoint inside of `scope` is open, or waiting to be. */
  private nestedIn(scope: TransactionScope): boolean {
    return (
      this.top !== scope ||
      this.waiting.some(
        ({ opens, own, from }) =>
          opens && (own === scope || nearestOpen(from) === scope || !scope.parent),
      )
    );
  }

  /** Whether a statement belongs to the innermost scope. */
  private admits(
    own: TransactionScope | undefined,
    from: TransactionScope | undefined,
  ): boolean {
    if (own === this.top) return true;
    return nearestOpen(from ?? scopeOfCode(this)) === this.top;
  }

  /** Wait in line. By the time it resolves, the turn is already counted as taken. */
  private wait(own: TransactionScope | undefined, opens: boolean): Promise<void> {
    return new Promise((start, refuse) => {
      this.waiting.push({ own, from: scopeOfCode(this), opens, start, refuse });
      this.serve();
    });
  }

  /** Wait until nothing is running. */
  private async quiet(): Promise<void> {
    if (this.running === 0) return;
    await new Promise<void>((resolve) => this.idle.push(resolve));
  }

  /** Count one statement less. */
  private done(): void {
    this.running -= 1;
    if (this.running === 0 && this.idle.length > 0) {
      for (const resolve of this.idle.splice(0)) resolve();
    }
    this.serve();
  }

  /** Start everything whose turn came. */
  private serve(): void {
    let index = 0;
    while (index < this.waiting.length) {
      const waiter = this.waiting[index] as Waiter;
      if (waiter.own && !waiter.own.open) {
        this.waiting.splice(index, 1);
        waiter.refuse(new TransactionError(SAVEPOINT_ENDED));
      } else if (!this.admits(waiter.own, waiter.from ?? this.root)) {
        index += 1;
      } else {
        if (waiter.opens && this.running > 0) return;
        this.waiting.splice(index, 1);
        this.running += 1;
        if (waiter.opens) this.push();
        waiter.start();
      }
    }
  }
}

/** End the streams of some scopes, telling each one why. */
async function stopStreams(
  scopes: readonly TransactionScope[],
  reason: string,
): Promise<void> {
  const streams = scopes.flatMap((scope) => [...scope.streams]);
  for (const scope of scopes) scope.streams.clear();
  await Promise.all(streams.map((stream) => stream.stop(new TransactionError(reason))));
}

/** A scope, as seen from the code that runs inside of it. */
interface Frame {
  readonly scope: TransactionScope;
  /** The one it was opened inside of, which may be of another database. */
  readonly parent: Frame | undefined;
}

/**
 * One storage for the whole module rather than one per session: before Node 24 an
 * `AsyncLocalStorage` that ran once stays registered for good, so a storage per
 * session would leak one per request.
 */
const frames = new AsyncLocalStorage<Frame>();

/** The scope of a block the running code was started in, which may have ended. */
function scopeOfCode(block: TransactionBlock): TransactionScope | undefined {
  for (let frame = frames.getStore(); frame; frame = frame.parent) {
    if (frame.scope.block === block) return frame.scope;
  }
  return undefined;
}

/**
 * Run `fn`, and everything it starts, inside a block or a savepoint.
 *
 * @param scope What to run it inside of.
 * @param fn The body.
 * @returns Whatever `fn` returned.
 */
export function runInTransaction<T>(scope: TransactionScope, fn: () => T): T {
  return frames.run({ scope, parent: frames.getStore() }, fn);
}

/**
 * Find the innermost open block around the running code that matches.
 *
 * A block that ended is skipped: code it left running goes back to what it would
 * do outside of it.
 *
 * @param matches Which block to look for.
 * @returns The block, or `undefined` when the code is in none.
 */
export function findTransaction(
  matches: (block: TransactionBlock) => boolean,
): TransactionBlock | undefined {
  for (let frame = frames.getStore(); frame; frame = frame.parent) {
    const { block } = frame.scope;
    if (block.open && matches(block)) return block;
  }
  return undefined;
}
