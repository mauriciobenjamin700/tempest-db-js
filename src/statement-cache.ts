/**
 * tempest-db-js — the prepared statements of one SQLite connection.
 */

import { BoundedCache } from "./bounded-cache.js";

/**
 * How much SQL text to keep prepared, in characters.
 *
 * SQLite takes some 60 bytes for each one, so this is about 15 MB: over a thousand
 * statements of the usual size.
 */
const MAX_PREPARED_SQL = 250_000;

/**
 * Keeps the statements that are run again.
 *
 * tempest-db-js always parameterizes, so a query shape maps to one stable SQL string,
 * and reusing the compiled statement avoids preparing it on every call: the dominant
 * cost of per-row inserts and point lookups.
 *
 * Some shapes come only once, such as an `IN` over a list of another length. Neither
 * driver can free a statement: that is up to the garbage collector, which does not see
 * the native memory behind it, and takes long to look again at what it kept once. So a
 * statement is only kept from the second time its text shows up.
 */
export class StatementCache<Statement> {
  private readonly statements = new BoundedCache<Statement>(MAX_PREPARED_SQL);
  /** The texts that were prepared once. */
  private readonly seen = new BoundedCache<true>(MAX_PREPARED_SQL);

  /**
   * Get the statement of a text.
   *
   * It must not be read row by row: the next use of the same text would reset it.
   *
   * @param sql The text.
   * @param prepare Prepares it, when it is not kept.
   * @returns The statement.
   */
  get(sql: string, prepare: () => Statement): Statement {
    const kept = this.statements.get(sql);
    if (kept !== undefined) return kept;
    const statement = prepare();
    if (this.seen.get(sql)) this.statements.set(sql, statement);
    else this.seen.set(sql, true);
    return statement;
  }

  /** Forget everything. */
  clear(): void {
    this.statements.clear();
    this.seen.clear();
  }
}
