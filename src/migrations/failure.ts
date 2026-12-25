/**
 * tempest-db-js — the error of a migration that did not run to the end.
 *
 * A driver error says which statement failed. Whoever is looking at a deploy needs
 * three more answers: which migration, what state the database is in now, and what
 * to change in the file.
 */

import type { Dialect } from "../url.js";
import type { Direction, Migration } from "./migration.js";

/** What a failed migration left behind. */
export type FailureState =
  /** It failed before the first statement. */
  | "untouched"
  /** Its transaction was rolled back. */
  | "rolled back"
  /** It ran outside a transaction, so what ran before the failure stays. */
  | "partly applied";

const LEFT_BEHIND: Readonly<Record<FailureState, string>> = {
  untouched: "nothing was run",
  "rolled back": "it was rolled back",
  "partly applied": "the statements before it are applied and were not undone",
};

/** The longest piece of a statement quoted in a message. */
const QUOTED_SQL = 300;

/** Look for a value of `key` in an error and in the ones that caused it. */
function findInCauses(error: unknown, key: string): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current; depth += 1) {
    const value: unknown = (current as Record<string, unknown>)[key];
    if (value !== undefined) return value;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What to change in the file, for the errors that come from how migrations run. */
function hintFor(error: unknown, dialect: Dialect): string | null {
  const code: unknown = findInCauses(error, "code");
  const message: string = error instanceof Error ? error.message : String(error);
  const refusesTransaction: boolean =
    dialect === "sqlite"
      ? /(?:within|inside) a transaction/i.test(message)
      : code === "25001" ||
        code === "2D000" ||
        /inside a transaction block/i.test(message);
  if (refusesTransaction) {
    return "This statement cannot run inside a transaction. Move it to a migration of its own and add `transaction: false` to that migration.";
  }
  if (code === "55P04") {
    return "PostgreSQL only lets a new enum value be used after the transaction that added it commits. Use it in a later migration.";
  }
  return null;
}

/** What {@link MigrationFailed} is built from. */
export interface FailureDetails {
  readonly migration: Migration;
  readonly direction: Direction;
  readonly dialect: Dialect;
  readonly state: FailureState;
  readonly sql?: string | undefined;
  readonly completed: readonly string[];
  readonly cause: unknown;
}

/** Raised when a migration fails; the driver's error is its `cause`. */
export class MigrationFailed extends Error {
  /** The migration that failed. */
  readonly revision: string;
  /** Which way it was running. */
  readonly direction: Direction;
  /** What it left in the database. */
  readonly state: FailureState;
  /** The statement that failed, when one did. */
  readonly sql: string | null;
  /** The revisions this same run had already finished, which stay as they are. */
  readonly completed: readonly string[];

  constructor(details: FailureDetails) {
    const { migration, direction, cause, state, sql } = details;
    const reason: string = cause instanceof Error ? cause.message : String(cause);
    const hint: string | null = sql ? hintFor(cause, details.dialect) : null;
    const lines: string[] = [
      `migration ${migration.revision}${migration.label ? ` (${migration.label})` : ""} failed to ${direction === "up" ? "apply" : "revert"}, and ${LEFT_BEHIND[state]}: ${reason}`,
      ...(sql
        ? [`  in: ${sql.length > QUOTED_SQL ? `${sql.slice(0, QUOTED_SQL)}…` : sql}`]
        : []),
      ...(hint ? [`  ${hint}`] : []),
    ];
    super(lines.join("\n"), { cause });
    this.name = "MigrationFailed";
    this.revision = migration.revision;
    this.direction = direction;
    this.state = state;
    this.sql = sql ?? null;
    this.completed = [...details.completed];
  }
}
