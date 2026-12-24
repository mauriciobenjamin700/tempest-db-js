/**
 * tempest-db-js — numbers a JavaScript `number` cannot hold.
 *
 * A double is exact for integers up to 2^53 and for about 15 decimal digits.
 * Databases go further on both, and a value that does not fit is rounded without a
 * sound, so every place where one becomes the other lives here.
 */

/** An integer column read a value that a `number` would round. */
function tooLarge(value: unknown): RangeError {
  return new RangeError(
    `The value ${value} of an integer column does not fit in a JavaScript number; declare the column with column.bigInteger().`,
  );
}

/**
 * Turn the integers of a row that a `number` holds exactly into one.
 *
 * SQLite does not say which column is 64-bit, so a driver asked for exact integers
 * gives a `bigint` for every one of them, `0` and `1` included.
 *
 * @param row The row, changed in place.
 * @returns The same row.
 */
export function narrowIntegers(row: Record<string, unknown>): Record<string, unknown> {
  for (const key in row) {
    const value = row[key];
    if (typeof value === "bigint") row[key] = narrowInteger(value);
  }
  return row;
}

/** An integer as a `number` when that is exact, and as a `bigint` otherwise. */
export function narrowInteger(value: bigint): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

/**
 * Whether some row has a number so large that it may be a rounded integer.
 *
 * @param rows The rows of one query, as read without asking for exact integers.
 */
export function mayBeRounded(rows: readonly Record<string, unknown>[]): boolean {
  const [first] = rows;
  if (!first) return false;
  const columns = Object.keys(first);
  return rows.some((row) =>
    columns.some((column) => {
      const value = row[column];
      return typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER;
    }),
  );
}

/**
 * Read the value of a column declared as an integer `number`.
 *
 * @param value What the driver returned.
 * @returns The number.
 * @throws RangeError When the stored integer is beyond what a number holds.
 */
export function toInteger(value: unknown): number {
  if (typeof value === "number") return value;
  const number = Number(value);
  if (Number.isInteger(number) && !Number.isSafeInteger(number)) throw tooLarge(value);
  return number;
}
