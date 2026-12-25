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

/** Digits SQLite, and a double, keep of any decimal. */
const EXACT_DIGITS = 15;

/** The digits of a number, and how many of them come before the decimal point. */
interface Digits {
  readonly negative: boolean;
  readonly digits: string;
  readonly point: number;
}

/** Undo the exponent of a printed number: `1.5e-7` is `0.00000015`. */
function digitsOf(text: string): Digits {
  const [mantissa = "", exponent = "0"] = text.toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.replace(/^[+-]/, "").split(".");
  const point = whole.length + Number(exponent);
  const leading = "0".repeat(Math.max(0, 1 - point));
  const digits = (leading + whole + fraction).padEnd(point, "0");
  return {
    negative: mantissa.startsWith("-"),
    digits,
    point: Math.max(point, 1),
  };
}

/** Print digits with exactly `scale` decimals, rounding half away from zero. */
function toScale({ negative, digits, point }: Digits, scale: number): string {
  const end = point + scale;
  let units = BigInt(digits.slice(0, end).padEnd(end, "0"));
  if ((digits[end] ?? "0") >= "5") units += 1n;
  const text = units.toString().padStart(scale + 1, "0");
  const sign = negative && units > 0n ? "-" : "";
  if (scale === 0) return sign + text;
  return `${sign}${text.slice(0, -scale)}.${text.slice(-scale)}`;
}

/**
 * Print the value of a `numeric` column.
 *
 * SQLite has no decimal type: it stores `10.50` as the number `10.5`. A column that
 * declares a scale reads back with that many decimals, as PostgreSQL returns it,
 * and rounded to them, which is what PostgreSQL does when it stores the value.
 *
 * @param value What the driver returned; a text is already printed by the database.
 * @param scale The declared scale. Without one the value is printed as it is.
 * @returns The decimal text, never with an exponent.
 */
export function formatNumeric(value: unknown, scale: number | undefined): string {
  const text = String(value);
  if (typeof value === "string" || !/^-?\d/.test(text)) return text;
  const whole = text.indexOf(".") === -1;
  if (!text.includes("e")) {
    if (scale === undefined || (whole && scale === 0)) return text;
    const decimals = whole ? 0 : text.length - text.indexOf(".") - 1;
    if (decimals <= scale) {
      return `${whole ? `${text}.` : text}${"0".repeat(scale - decimals)}`;
    }
  }
  if (scale !== undefined) {
    const exact = whole ? text : (value as number).toPrecision(EXACT_DIGITS);
    return toScale(digitsOf(exact), scale);
  }
  const { negative, digits, point } = digitsOf(text);
  const fraction = digits.slice(point);
  return `${negative ? "-" : ""}${digits.slice(0, point)}${fraction && `.${fraction}`}`;
}

/** A decimal, in the notation the databases read. */
const DECIMAL_TEXT: RegExp = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i;

/** Whether a value is a text that a database reads as a number. */
export function isDecimalText(value: unknown): value is string {
  return typeof value === "string" && DECIMAL_TEXT.test(value);
}

/** The largest integer SQLite stores as one. */
const MAX_INT64 = 2n ** 63n;

/**
 * Count the significant digits of a decimal text SQLite cannot hold exactly.
 *
 * It stores a decimal as a double, exact up to 15 digits, except for an integer
 * that fits in 64 bits and is written without a decimal point.
 *
 * @param value The value to store.
 * @returns The digits, or `null` when the value is kept exactly.
 */
export function inexactDigits(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^\s*[+-]?(\d*)(\.?)(\d*)(e[+-]?\d+)?\s*$/i.exec(value);
  if (!match) return null;
  const [, whole = "", point, fraction = "", exponent] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "").replace(/0+$/, "").length;
  if (digits <= EXACT_DIGITS) return null;
  if (!point && !exponent && BigInt(whole) < MAX_INT64) return null;
  return digits;
}
