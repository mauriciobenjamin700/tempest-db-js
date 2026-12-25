/**
 * tempest-db-js — what the migration commands work on.
 */

import type { AsyncDriver, SyncDriver } from "../engine.js";
import type { ModelClass } from "../index.js";
import type { Dialect } from "../url.js";
import type { Migration } from "./migration.js";

/** Configuration the CLI operates against. */
export interface CliConfig {
  /**
   * The driver for the live database — sync (SQLite) or async (PostgreSQL,
   * MySQL). Both are accepted, so a Postgres migration runs through the same
   * commands as a SQLite one. An engine has one as `engine.driver`.
   *
   * `runMigrationCli` leaves it open: whoever opened it closes it. The `tempest-db`
   * executable loads the config to run one command, and closes it at the end.
   */
  readonly driver: SyncDriver | AsyncDriver;
  readonly dialect: Dialect;
  readonly migrations: readonly Migration[];
  readonly models?: readonly ModelClass[];
  /** Timestamp recorded with each applied revision. Defaults to the current time. */
  readonly appliedAt?: string;
}

/** What a config file of the `tempest-db` executable exports. */
export interface MigrationConfig extends Omit<CliConfig, "migrations"> {
  /**
   * The directory with the migration files, relative to the config file. Every script in
   * it is a migration, so there is no list to keep. See {@link loadMigrations}.
   *
   * The migrations themselves are accepted too.
   */
  readonly migrations: string | URL | readonly Migration[];
}

/**
 * Identity helper for authoring a typed migration config file. Gives editor
 * autocompletion and type-checking on the object the `tempest-db` bin loads.
 *
 * @example
 * ```ts
 * // tempest-db.config.ts
 * import { createEngine } from "tempest-db-js";
 * import { defineMigrationConfig } from "tempest-db-js/migrations";
 * import { User } from "./models.ts";
 *
 * const engine = createEngine("sqlite:///app.db");
 *
 * export default defineMigrationConfig({
 *   driver: engine.driver,
 *   dialect: engine.dialect,
 *   migrations: "./migrations",
 *   models: [User],
 * });
 * ```
 *
 * @param config The migration config to pass through unchanged.
 * @returns The same config. With a list of migrations it is one `runMigrationCli` takes.
 */
export function defineMigrationConfig(config: CliConfig): CliConfig;
export function defineMigrationConfig(config: MigrationConfig): MigrationConfig;
export function defineMigrationConfig(config: MigrationConfig): MigrationConfig {
  return config;
}
