/**
 * tempest-db-js — Phase 6d: introspection + drift detection.
 *
 * Reads the live schema of a database into a `SchemaIR`, and compares it against the
 * models to detect **drift** — the DB diverging from what the migrations/models say
 * it should be. Reading lives in one module per database and comparing in `drift.ts`;
 * this one gives them a driver.
 */

import type { AsyncDriver, SyncDriver } from "../engine.js";
import type { ModelClass } from "../index.js";
import type { Dialect } from "../url.js";
import { comparePostgres, compareSqliteSchemas } from "./drift.js";
import { runSteps, runStepsAsync } from "./effects.js";
import { readPostgresCatalog, schemaOfCatalog } from "./introspect-postgres.js";
import { readSqliteSchema } from "./introspect-sqlite.js";
import { type SchemaIR, reflectSchema } from "./ir.js";

export { compareSqliteSchemas } from "./drift.js";
export { type SqliteAffinity, sqliteAffinity } from "./introspect-sqlite.js";

/**
 * Read the current SQLite schema into a `SchemaIR`. Lossy by nature (SQLite
 * collapses types into affinities), so types come back as the affinity's kind.
 *
 * @param driver A sync SQLite driver.
 * @returns The introspected schema.
 */
export function introspectSqlite(driver: SyncDriver): SchemaIR {
  return runSteps(readSqliteSchema(), driver);
}

/**
 * Read the current SQLite schema into a `SchemaIR` over an **async** driver.
 *
 * @param driver An async SQLite driver, or a sync one.
 * @returns The introspected schema.
 */
export async function introspectSqliteAsync(
  driver: AsyncDriver | SyncDriver,
): Promise<SchemaIR> {
  return runStepsAsync(readSqliteSchema(), driver);
}

/**
 * Read the current PostgreSQL schema into a `SchemaIR`.
 *
 * It reads the schema unqualified names resolve to, `public` unless the connection's
 * `search_path` says otherwise.
 *
 * @param driver An async PostgreSQL driver.
 * @returns The introspected schema.
 */
export async function introspectPostgres(driver: AsyncDriver): Promise<SchemaIR> {
  return schemaOfCatalog(await runStepsAsync(readPostgresCatalog(), driver));
}

/**
 * Compare the live SQLite schema against the models and report drift. Comparison
 * is at the affinity level (so `varchar` vs `TEXT` is not flagged), plus
 * nullability, keys, constraints, indexes, and presence of tables/columns.
 *
 * @param driver A sync SQLite driver.
 * @param models The model classes that define the intended schema.
 * @returns A list of human-readable drift messages — empty means no drift.
 */
export function checkDrift(driver: SyncDriver, models: readonly ModelClass[]): string[] {
  return compareSqliteSchemas(introspectSqlite(driver), reflectSchema(models));
}

/**
 * Drift check for PostgreSQL: compares the live schema against the models by column
 * type, nullability, numbering, keys, constraints with their actions, and indexes.
 *
 * @param driver An async PostgreSQL driver.
 * @param models The model classes that define the intended schema.
 * @returns A list of drift messages — empty means no drift.
 */
export async function checkDriftPostgres(
  driver: AsyncDriver,
  models: readonly ModelClass[],
): Promise<string[]> {
  const catalog = await runStepsAsync(readPostgresCatalog(), driver);
  return comparePostgres(catalog, reflectSchema(models));
}

/**
 * Drift check routed by dialect. This is what `tempest-db check` runs, so the CLI
 * reaches the same comparison for every supported database instead of only SQLite.
 *
 * @param driver A driver for the live database, sync or async.
 * @param dialect The dialect the driver speaks.
 * @param models The model classes that define the intended schema.
 * @returns A list of drift messages — empty means no drift.
 */
export async function checkDriftAsync(
  driver: AsyncDriver | SyncDriver,
  dialect: Dialect,
  models: readonly ModelClass[],
): Promise<string[]> {
  switch (dialect) {
    case "sqlite":
      return compareSqliteSchemas(
        await introspectSqliteAsync(driver),
        reflectSchema(models),
      );
    case "postgresql": {
      const catalog = await runStepsAsync(readPostgresCatalog(), driver);
      return comparePostgres(catalog, reflectSchema(models));
    }
    case "mysql":
      return [
        "drift checking is not implemented for MySQL — its information_schema introspection is still missing",
      ];
  }
}
