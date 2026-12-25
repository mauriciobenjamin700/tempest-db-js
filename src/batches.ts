/**
 * tempest-db-js — splitting a write or a key list into statements a driver accepts.
 */

/**
 * Most parameters one statement of a split batch binds for its rows.
 *
 * SQLite's limit is 32766 by default since 3.32, and PostgreSQL's 65535, so one
 * number is safe on both. The rest is room for what the statement binds besides its
 * rows: a scope's predicate, a caller's filter.
 */
const PARAMETER_BUDGET = 32_000;

/**
 * Split a list into parts whose parameters fit in one statement.
 *
 * @param items The rows or keys.
 * @param perItem How many parameters each one binds.
 * @returns The parts, in order; none for an empty list.
 */
export function inBatches<T>(items: readonly T[], perItem: number): (readonly T[])[] {
  const size: number = Math.max(1, Math.floor(PARAMETER_BUDGET / Math.max(1, perItem)));
  const parts: (readonly T[])[] = [];
  for (let start = 0; start < items.length; start += size) {
    parts.push(items.slice(start, start + size));
  }
  return parts;
}

/**
 * Every column named by at least one row of a batch.
 *
 * @param rows The rows being written.
 * @returns The property names, in the order they first appear.
 */
export function columnsWritten(rows: readonly object[]): string[] {
  return [...new Set(rows.flatMap((row) => Object.keys(row)))];
}

/**
 * A row without the properties set to `undefined`, which a write reads as absent.
 *
 * @param row The row or patch.
 * @returns The row itself when it has none, a copy without them otherwise.
 */
export function definedOnly<T extends object>(row: T): T {
  const values = row as Record<string, unknown>;
  for (const name of Object.keys(row)) {
    if (values[name] === undefined) return withoutUndefined(values) as T;
  }
  return row;
}

/** Copy a row, leaving out what is `undefined`. */
function withoutUndefined(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  );
}
