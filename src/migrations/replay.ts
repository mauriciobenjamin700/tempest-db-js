/**
 * tempest-db-js — Phase 6: migration replay → virtual schema IR.
 *
 * Applies a migration's operations to an in-memory `SchemaIR`, building the
 * "current" schema without touching a database. This is the hybrid source of
 * truth for autogenerate: diff the replayed schema against the reflected models.
 */

import { topoOrder } from "./graph.js";
import { type SchemaIR, emptySchema } from "./ir.js";
import { type Migration, recordOperations } from "./migration.js";
import { applyOperation } from "./state.js";

export { applyOperation } from "./state.js";

/**
 * Replay migrations (in DAG order) into a virtual `SchemaIR` — the "current"
 * schema, computed without a database.
 *
 * @param migrations All known migrations.
 * @returns The schema after applying every migration's `up()`.
 */
export function replaySchema(migrations: readonly Migration[]): SchemaIR {
  let schema: SchemaIR = emptySchema();
  for (const migration of topoOrder(migrations)) {
    for (const op of recordOperations(migration, "up"))
      schema = applyOperation(schema, op);
  }
  return schema;
}
