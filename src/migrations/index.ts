/**
 * tempest-db-js — migrations public surface (Phase 6).
 *
 * Alembic-style, anti-"SQL-stitching": a Schema IR + typed operations + a dialect
 * renderer. Reflect models → diff vs current → operations → migration file with
 * `up()`/`down()`; the runner applies them and tracks the revision DAG.
 */

export {
  type CheckIR,
  type ColumnIR,
  type DefaultIR,
  emptySchema,
  type ForeignKeyIR,
  type IndexIR,
  type NamedConstraint,
  reflectSchema,
  reflectTable,
  type SchemaIR,
  type TableIR,
  type UniqueConstraintIR,
} from "./ir.js";

export {
  invert,
  invertAll,
  IrreversibleMigration,
  type Operation,
  type RepairFix,
} from "./operations.js";

export {
  type RenderContext,
  renderColumnDef,
  renderColumnType,
  renderDefault,
  renderOperation,
} from "./ddl.js";

export { diffSchema, type DiffOptions } from "./diff.js";

export { planMigration, type PlanOptions } from "./plan.js";

export {
  CyclicMigrationGraph,
  DuplicateRevision,
  heads,
  type RevisionNode,
  topoOrder,
  UnknownRevision,
} from "./graph.js";

export {
  generateMigration,
  makeRevisionId,
  type MigrationDraft,
} from "./codegen.js";

export { type FailureDetails, type FailureState, MigrationFailed } from "./failure.js";

export type { Direction as MigrationDirection } from "./migration.js";

export {
  AsyncMigrationRunner,
  type Migration,
  MigrationRunner,
  Op,
} from "./runner.js";

export {
  checkDrift,
  checkDriftAsync,
  checkDriftPostgres,
  compareSqliteSchemas,
  introspectPostgres,
  introspectSqlite,
  introspectSqliteAsync,
  type SqliteAffinity,
  sqliteAffinity,
} from "./introspect.js";

export { applyOperation, replaySchema } from "./replay.js";

export {
  applyRenames,
  detectRenames,
  detectSchemaRenames,
  type RenameCandidate,
} from "./renames.js";

export { type CliResult, runMigrationCli } from "./cli.js";

export { type CliConfig, defineMigrationConfig, type MigrationConfig } from "./config.js";

export { loadMigrations } from "./files.js";
