/**
 * tempest-db-js — rows on their way to a loop that reads them one by one.
 *
 * A stream holds something the rest of the program needs: a connection of the pool, or
 * the only one there is on SQLite. Whoever reads it is free to stop asking, to keep
 * asking while the engine is being closed, or to drop the iterator without a word. The
 * feed is what the driver keeps of the stream in every one of those cases, so it can
 * always end it.
 */

/** Some rows, in order. */
export type Batch = readonly Record<string, unknown>[];

/** A stream of rows, as the drivers hand it out. */
export interface RowStream extends AsyncIterableIterator<Record<string, unknown>> {
  /**
   * Take the next row when it is already here, for whoever can do without a promise.
   *
   * @returns `undefined` when it has to be asked for with `next()`.
   */
  buffered(): Record<string, unknown> | undefined;
}

/** What brings the rows of a feed. */
export interface RowSource {
  /** The next rows. */
  next(): Promise<IteratorResult<Batch, unknown>>;
  /** Give back what it holds, before the last row. */
  return?(): Promise<unknown>;
  /**
   * The next row, when getting it takes no waiting.
   *
   * @returns `undefined` when it has to be asked for with `next()`.
   */
  now?(): Record<string, unknown> | undefined;
}

/** How long `close()` waits for a stream nobody reads (ms). */
export const STREAM_PATIENCE_MS = 5_000;

/** The error of whatever runs on an engine after `close()`, with postgres.js's code. */
export function engineClosed(message = "the engine is closed"): Error {
  return Object.assign(new Error(`CONNECTION_ENDED: ${message}`), {
    code: "CONNECTION_ENDED",
  });
}

const END: IteratorReturnResult<undefined> = { done: true, value: undefined };

/**
 * Ends the feeds whose stream was garbage collected.
 *
 * A generator dropped after its first row never runs its `finally`. Its feed is still
 * reachable from the driver, and holds a connection until this ends it.
 */
const dropped = new FinalizationRegistry<RowFeed>((feed) => {
  feed.end().catch(() => undefined);
});

/** The driver's side of one stream. */
export class RowFeed {
  private rows: Batch = [];
  private position = 0;
  /** How many pulls were not answered yet. */
  private pulls = 0;
  /** The last pull, for the next one to wait for. */
  private line: Promise<unknown> = Promise.resolve();
  /** When a row was last asked for, or handed out. */
  private asked = Date.now();
  private failure: { readonly error: unknown } | undefined;
  private ending: Promise<void> | undefined;
  private readonly onRelease: (() => void)[] = [];
  private held = true;

  /** @param source Brings the rows. */
  constructor(private readonly source: RowSource) {}

  /**
   * Build the iterator to hand out. The feed does not refer to it, which is what lets
   * it be collected.
   */
  stream(): RowStream {
    const stream: RowStream = {
      buffered: () => this.buffered(),
      next: () => this.next(),
      return: async () => {
        await this.end();
        return END;
      },
      [Symbol.asyncIterator]: () => stream,
    };
    dropped.register(stream, this, this);
    return stream;
  }

  /**
   * End it before its last row.
   *
   * @param reason What the pulls after this reject with. Without one they say that there
   *   are no more rows.
   */
  end(reason?: Error): Promise<void> {
    if (!this.ending) {
      if (reason) this.failure = { error: reason };
      this.rows = [];
      this.position = 0;
      this.ending = this.finish(this.source.return?.());
    }
    return this.ending;
  }

  /** Tell that it no longer holds anything, which may be before its last row is read. */
  release(): void {
    this.held = false;
    for (const resolve of this.onRelease.splice(0)) resolve();
  }

  /**
   * Wait until it holds nothing, for as long as somebody keeps asking for its rows.
   *
   * The code that closes the engine may be the very loop that reads the stream, and then
   * neither would ever move. Nothing tells that case apart from a slow loop, except that
   * a loop comes back for the next row.
   *
   * @param patience How long to go without a pull before ending it (ms).
   */
  async settle(patience: number = STREAM_PATIENCE_MS): Promise<void> {
    while (this.held) {
      const quiet: number = this.pulls > 0 ? 0 : Date.now() - this.asked;
      if (quiet < patience) {
        await this.released(patience - quiet);
        continue;
      }
      await this.end(
        engineClosed(
          `the engine was closed, and this stream went ${patience / 1000} seconds without being asked for a row, so it ended before its last one`,
        ),
      ).catch(() => undefined);
      return;
    }
  }

  /** Wait until it is released, or for some time. */
  private released(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.onRelease.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Hand out a row that is here, unless somebody who asked before still waits. */
  private buffered(): Record<string, unknown> | undefined {
    if (this.pulls > 0) return undefined;
    if (this.position < this.rows.length) {
      this.asked = Date.now();
      return this.take();
    }
    if (this.ending || !this.source.now) return undefined;
    this.asked = Date.now();
    try {
      return this.source.now();
    } catch (error) {
      this.fail(error);
      return undefined;
    }
  }

  /** End it because its rows cannot be read. The next pull tells why. */
  private fail(error: unknown): void {
    this.failure ??= { error };
    this.ending ??= this.finish(this.source.return?.());
    this.ending.catch(() => undefined);
  }

  /** Hand out one row, bringing more when those it has are over. */
  private next(): Promise<IteratorResult<Record<string, unknown>, undefined>> {
    const value = this.buffered();
    if (value) return Promise.resolve({ done: false, value });
    this.asked = Date.now();
    const pull = this.pulls === 0 ? this.pull() : this.line.then(() => this.pull());
    this.pulls += 1;
    this.line = pull.then(
      () => this.answered(),
      () => this.answered(),
    );
    return pull;
  }

  private answered(): void {
    this.pulls -= 1;
    this.asked = Date.now();
  }

  private take(): Record<string, unknown> {
    const row = this.rows[this.position] as Record<string, unknown>;
    this.position += 1;
    return row;
  }

  private async pull(): Promise<IteratorResult<Record<string, unknown>, undefined>> {
    while (this.position >= this.rows.length) {
      if (this.failure) throw this.failure.error;
      if (this.ending) return END;
      const batch = await this.source.next().catch((error: unknown) => this.fail(error));
      if (!batch || this.ending) continue;
      if (batch.done) this.ending = this.finish(undefined);
      else {
        this.rows = batch.value;
        this.position = 0;
      }
    }
    return { done: false, value: this.take() };
  }

  /** Let go of everything once the source did. */
  private async finish(closing: PromiseLike<unknown> | undefined): Promise<void> {
    dropped.unregister(this);
    try {
      await closing;
    } finally {
      this.release();
    }
  }
}
