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

/** Rows of a batch that carry the same columns. */
export interface RowGroup<T> {
  /** The property names, in the order of the group's first row. */
  readonly columns: readonly string[];
  readonly members: T[];
}

/**
 * Split a batch into groups of rows that carry the same columns.
 *
 * @param rows The rows being written.
 * @returns The groups, in the order their first row appears.
 */
export function groupByColumns<T extends object>(rows: readonly T[]): RowGroup<T>[] {
  const groups = new Map<string, RowGroup<T>>();
  for (const row of rows) {
    const columns = Object.keys(row);
    const id = JSON.stringify([...columns].sort());
    const group = groups.get(id);
    if (group) group.members.push(row);
    else groups.set(id, { columns, members: [row] });
  }
  return [...groups.values()];
}

/**
 * A row without the properties set to `undefined`, which a write reads as absent.
 *
 * @param row The row or patch.
 * @returns A copy holding only the values given.
 */
export function definedOnly<T extends object>(row: T): T {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  ) as T;
}
