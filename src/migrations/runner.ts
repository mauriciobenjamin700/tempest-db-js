/**
 * tempest-db-js — Phase 6: the migration runners.
 *
 * `MigrationRunner` works over a sync driver and `AsyncMigrationRunner` over an
 * async one. Both run the same procedure (see `apply.ts`) and track what is applied
 * in the `tempest_db_js_migrations` table.
 */

import type { AsyncDriver, SyncDriver } from "../engine.js";
import type { Dialect } from "../url.js";
import { type RunContext, assertSteps, downgradeSteps, upgradeSteps } from "./apply.js";
import { type Steps, query, runPinned, runSteps, runStepsAsync } from "./effects.js";
import type { Migration } from "./migration.js";
import { createVersionTableSql, findVersionTable, readApplied } from "./version-table.js";

export { type Migration, Op } from "./migration.js";

/** The dialects there are. The type is what keeps the list complete. */
const DIALECTS: Readonly<Record<Dialect, true>> = {
  sqlite: true,
  postgresql: true,
  mysql: true,
};

/**
 * Refuse a dialect that does not exist.
 *
 * A config written in JavaScript can have any text there, and every comparison with it
 * is just false: the commands would report an empty history as a success.
 */
function assertDialect(dialect: Dialect): void {
  if (Object.hasOwn(DIALECTS, dialect)) return;
  throw new Error(
    `unknown dialect ${JSON.stringify(dialect)}; use ${Object.keys(DIALECTS).join(", ")}`,
  );
}

/** Create the version table of the current schema, unless it is there. */
function* ensureVersionTable(dialect: Dialect): Steps<void> {
  yield* query(createVersionTableSql(yield* findVersionTable(dialect)));
}

/** The revisions applied to the current schema. */
function* appliedRevisions(dialect: Dialect): Steps<Set<string>> {
  const rows = yield* readApplied(yield* findVersionTable(dialect));
  return new Set(rows.map((row) => row.revision));
}

/** Runs migrations against a sync driver, tracking applied revisions. */
export class MigrationRunner {
  constructor(
    private readonly driver: SyncDriver,
    private readonly dialect: Dialect,
  ) {
    assertDialect(dialect);
  }

  /** Create the version-tracking table if it does not exist. */
  ensureVersionTable(): void {
    runSteps(ensureVersionTable(this.dialect), this.driver);
  }

  /** The set of applied revision ids. */
  applied(): Set<string> {
    return runSteps(appliedRevisions(this.dialect), this.driver);
  }

  /**
   * Apply all pending migrations up to the head(s), in DAG order.
   *
   * Each one runs in a transaction together with the row that records it.
   *
   * @param migrations All known migrations.
   * @param appliedAt Timestamp string to stamp (pass one in — the runtime has no
   *   wall clock of its own here). `downgrade` reverts the latest first.
   * @returns The revision ids that were applied this run.
   * @throws MigrationFailed When a migration fails. The ones before it stay applied.
   */
  upgrade(migrations: readonly Migration[], appliedAt: string): string[] {
    const context: RunContext = { migrations, dialect: this.dialect, appliedAt };
    return runSteps(upgradeSteps(context), this.driver);
  }

  /**
   * Revert the last `steps` applied migrations (default 1), newest first.
   *
   * @param migrations All known migrations.
   * @param steps How many applied revisions to roll back.
   * @returns The revision ids that were reverted.
   * @throws RangeError When `steps` is not a whole number of at least one.
   * @throws MigrationFailed When a migration fails, or says it has no way back.
   */
  downgrade(migrations: readonly Migration[], steps = 1): string[] {
    assertSteps(steps);
    const context: RunContext = { migrations, dialect: this.dialect, appliedAt: "" };
    return runSteps(downgradeSteps(context, steps), this.driver);
  }
}

/**
 * Runs migrations against an **async** driver (PostgreSQL, or any async driver),
 * tracking applied revisions. The same procedure as {@link MigrationRunner}, on one
 * reserved connection from start to end.
 *
 * It also takes a sync driver, so a caller that has either kind does not have to
 * tell them apart.
 */
export class AsyncMigrationRunner {
  constructor(
    private readonly driver: AsyncDriver | SyncDriver,
    private readonly dialect: Dialect,
  ) {
    assertDialect(dialect);
  }

  /** Create the version-tracking table if it does not exist. */
  async ensureVersionTable(): Promise<void> {
    await runStepsAsync(ensureVersionTable(this.dialect), this.driver);
  }

  /** The set of applied revision ids. */
  async applied(): Promise<Set<string>> {
    return runStepsAsync(appliedRevisions(this.dialect), this.driver);
  }

  /**
   * Apply all pending migrations up to the head(s), in DAG order.
   *
   * Each one runs in a transaction together with the row that records it, under a
   * lock that makes a second process wait. MySQL has neither: its DDL commits by
   * itself.
   *
   * @param migrations All known migrations.
   * @param appliedAt Timestamp string to stamp on each applied revision.
   *   `downgrade` reverts the latest first.
   * @returns The revision ids that were applied this run.
   * @throws MigrationFailed When a migration fails. The ones before it stay applied.
   */
  async upgrade(migrations: readonly Migration[], appliedAt: string): Promise<string[]> {
    const context: RunContext = { migrations, dialect: this.dialect, appliedAt };
    return runPinned(upgradeSteps(context), this.driver);
  }

  /**
   * Revert the last `steps` applied migrations (default 1), newest first.
   *
   * @param migrations All known migrations.
   * @param steps How many applied revisions to roll back.
   * @returns The revision ids that were reverted.
   * @throws RangeError When `steps` is not a whole number of at least one.
   * @throws MigrationFailed When a migration fails, or says it has no way back.
   */
  async downgrade(migrations: readonly Migration[], steps = 1): Promise<string[]> {
    assertSteps(steps);
    const context: RunContext = { migrations, dialect: this.dialect, appliedAt: "" };
    return runPinned(downgradeSteps(context, steps), this.driver);
  }
}
