/**
 * tempest-db-js — the rows of `session.stream()`, as the caller gets them.
 *
 * It is written by hand rather than as a generator because of what a row costs: a
 * generator sends every one of them through the event loop a few times, even when it is
 * already here, and a stream is what one uses for many.
 */

import type { RowStream } from "./row-feed.js";
import type {
  TransactionError,
  TransactionScope,
  TransactionStream,
} from "./transaction-context.js";

/** A row as the driver gives it. */
type RawRow = Record<string, unknown>;

/** A query that was sent, and what to do when its rows are over. */
export interface OpenedStream {
  readonly rows: AsyncIterableIterator<RawRow> & Partial<RowStream>;
  /**
   * Tell the hooks that it ended.
   *
   * @returns The error to reject with, when there is one.
   */
  ended(rowCount: number, failure?: { readonly error: unknown }): unknown;
}

/** What the session puts around the rows of the driver. */
export interface StreamParts<Row> {
  /** Compile the query, tell the hooks, and ask the driver for its rows. */
  open(): OpenedStream;
  /** Shape one row. */
  shape(raw: RawRow): Row;
  /** What the stream runs inside of. */
  readonly scope: TransactionScope | undefined;
}

const END: IteratorReturnResult<undefined> = { done: true, value: undefined };

/** The rows of one query, from the first pull to the last. */
export class SessionStream<Row> implements AsyncIterableIterator<Row>, TransactionStream {
  private opened: OpenedStream | undefined;
  private rowCount = 0;
  private over = false;
  /** Why it ended before its last row. */
  private failure: { readonly error: unknown } | undefined;

  constructor(private readonly parts: StreamParts<Row>) {}

  [Symbol.asyncIterator](): this {
    return this;
  }

  /**
   * Bring one row.
   *
   * One the driver already has is handed out right away, even while a savepoint of the
   * transaction keeps other statements waiting: it takes nothing from the database.
   */
  next(): Promise<IteratorResult<Row, undefined>> {
    try {
      const raw = this.opened?.rows.buffered?.();
      if (raw === undefined) return this.pull();
      return Promise.resolve({ done: false, value: this.shape(raw) });
    } catch (error) {
      return this.fail(error);
    }
  }

  /** End it early. */
  async return(): Promise<IteratorReturnResult<undefined>> {
    this.finish();
    await this.opened?.rows.return?.();
    return END;
  }

  /** End it from outside of the loop that reads it. */
  async stop(reason: TransactionError): Promise<void> {
    this.failure ??= { error: reason };
    await this.opened?.rows.return?.();
  }

  private shape(raw: RawRow): Row {
    this.rowCount += 1;
    return this.parts.shape(raw);
  }

  private async pull(): Promise<IteratorResult<Row, undefined>> {
    if (this.over && !this.failure) return END;
    try {
      this.assertGoing();
      const next = await this.advance();
      this.assertGoing();
      if (!next.done) return { done: false, value: this.shape(next.value) };
      this.finish();
      return END;
    } catch (error) {
      return this.fail(error);
    }
  }

  private assertGoing(): void {
    if (this.failure) throw this.failure.error;
  }

  /** Ask the driver for a row, in the turn of this stream when it is in a transaction. */
  private advance(): Promise<IteratorResult<RawRow, unknown>> {
    const { scope } = this.parts;
    if (!scope) {
      this.opened ??= this.parts.open();
      return this.opened.rows.next();
    }
    const { block } = scope;
    return block.turn(this.opened ? undefined : scope, () => {
      if (!this.opened) {
        this.opened = this.parts.open();
        block.adopt(this);
      }
      return this.opened.rows.next();
    });
  }

  /** End it with an error, which every pull after this gets too. */
  private async fail(error: unknown): Promise<never> {
    if (!this.over) this.failure = { error: this.finish({ error }) ?? error };
    await this.opened?.rows.return?.()?.catch(() => undefined);
    throw this.failure?.error ?? error;
  }

  /** Tell once that it is over. */
  private finish(failure?: { readonly error: unknown }): unknown {
    if (this.over) return undefined;
    this.over = true;
    this.parts.scope?.block.forget(this);
    return this.opened?.ended(this.rowCount, failure);
  }
}
