/**
 * tempest-db-js — transactions the database ends without being asked to.
 *
 * SQLite does it for `ON CONFLICT ROLLBACK`, a full disk or an I/O error, and MySQL
 * for a deadlock. The connection goes back to autocommit, so the next statement of
 * the block would be saved on its own, and nothing would say so: only the final
 * `COMMIT` or `ROLLBACK` complains, and by then it is too late.
 */

import type { SyncDriver } from "./engine.js";
import { TransactionError } from "./transaction-context.js";

/**
 * Build the error of whatever a transaction runs after the database ended it.
 *
 * @param cause The failure that ended it.
 * @returns The error.
 */
export function endedByDatabase(cause: unknown): TransactionError {
  return new TransactionError(
    "The database already ended this transaction, because of the failure in the cause. Nothing of it was saved, and what ran now would be saved on its own. Let that failure leave the transaction() block, and run the whole block again if it is worth another try.",
    { cause },
  );
}

/**
 * Watch over one transaction of a sync driver.
 *
 * @param driver The driver that runs it.
 * @returns The same driver, refusing everything once a failure ended the transaction.
 */
export function watchTransaction(driver: SyncDriver): SyncDriver {
  let failure: { readonly cause: unknown } | undefined;
  const attempt = <T>(work: () => T): T => {
    if (failure) throw endedByDatabase(failure.cause);
    try {
      return work();
    } catch (error) {
      if (driver.inTransaction?.() === false) failure = { cause: error };
      throw error;
    }
  };
  const iterate = driver.iterate?.bind(driver);
  return {
    execute: (sql, params) => attempt(() => driver.execute(sql, params)),
    ...(iterate && {
      iterate(sql: string, params: readonly unknown[]) {
        const rows = attempt(() => iterate(sql, params));
        const watched: IterableIterator<Record<string, unknown>> = {
          next: () => attempt(() => rows.next()),
          return: (value?: unknown) =>
            rows.return?.(value) ?? { done: true, value: undefined },
          [Symbol.iterator]: () => watched,
        };
        return watched;
      },
    }),
    close: () => driver.close(),
  };
}
