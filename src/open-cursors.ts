/**
 * tempest-db-js — the SQLite statements that are being read row by row.
 *
 * An open one is more than memory: `better-sqlite3` refuses every write, every
 * transaction and even closing the database until it ends. So the driver keeps track of
 * them, ends them when it closes, and ends the ones whose iterator nobody has any more.
 */

import { narrowIntegers } from "./numbers.js";
import { engineClosed } from "./row-feed.js";

/** A row, as SQLite gives it. */
type Row = Record<string, unknown>;

const END: IteratorReturnResult<undefined> = { done: true, value: undefined };

/** One open statement. It does not know the iterator that was handed out. */
class Cursor {
  private rows: Iterator<Row> | undefined;
  private over = false;
  private failure: Error | undefined;

  /**
   * @param start Runs the statement.
   * @param open Where it is kept while it is open.
   */
  constructor(
    private readonly start: () => Iterator<Row>,
    private readonly open: Set<Cursor>,
  ) {}

  next(): IteratorResult<Row, undefined> {
    if (this.failure) throw this.failure;
    if (this.over) return END;
    if (!this.rows) {
      this.rows = this.start();
      this.open.add(this);
    }
    try {
      const next = this.rows.next();
      if (!next.done) return { done: false, value: narrowIntegers(next.value) };
      this.finish();
      return END;
    } catch (error) {
      this.finish();
      throw error;
    }
  }

  /**
   * End it before its last row.
   *
   * @param reason What the pulls after this throw. Without one they say that there are
   *   no more rows.
   */
  end(reason?: Error): void {
    if (this.over) return;
    this.failure = reason;
    this.finish();
    this.rows?.return?.();
  }

  private finish(): void {
    this.over = true;
    this.open.delete(this);
    dropped.unregister(this);
  }
}

/** Ends the statements whose iterator was garbage collected. */
const dropped = new FinalizationRegistry<Cursor>((cursor) => cursor.end());

/** The open statements of one connection. */
export class OpenCursors {
  private readonly open = new Set<Cursor>();

  /**
   * Read the rows of a statement one by one.
   *
   * @param start Runs the statement, at the first pull. It reads integers exactly.
   * @returns Its rows.
   */
  read(start: () => Iterator<Row>): IterableIterator<Row> {
    const cursor = new Cursor(start, this.open);
    const rows: IterableIterator<Row> = {
      next: () => cursor.next(),
      return: () => {
        cursor.end();
        return END;
      },
      [Symbol.iterator]: () => rows,
    };
    dropped.register(rows, cursor, cursor);
    return rows;
  }

  /** End all of them, because the connection is about to close. */
  close(): void {
    for (const cursor of [...this.open]) {
      cursor.end(
        engineClosed("the engine was closed before the last row of this stream"),
      );
    }
  }
}
