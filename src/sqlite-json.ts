/**
 * tempest-db-js — the texts SQLite holds for one JSON value.
 *
 * A JSON column is a text there, and this package writes what `JSON.stringify` does.
 * Versions up to 0.11 bound a number, a boolean and a string as they were, and the
 * column turned each into a text of its own: `42.0`, `1.0` for `true`, and `abc` with
 * no quotes. Those rows read back right, and have to be found by the value read.
 */

import { sql } from "./index.js";
import type { JsonValue } from "./json-value.js";

/** How many digits SQLite wrote of a `REAL` until 3.52. */
const REAL_DIGITS = 15;

/** From here on, the way SQLite writes a whole `REAL` depends on its version. */
const LARGE = 10 ** REAL_DIGITS;

/**
 * Write a number the way SQLite wrote a `REAL` into a text until 3.52.
 *
 * @param value The number.
 * @returns The text, or `null` when it would be the text of another number.
 */
function realText(value: number): string | null {
  const [mantissa = "", power = "0"] = value.toExponential().split("e");
  const digits = mantissa.replace(/[-.]/g, "");
  if (digits.length > REAL_DIGITS) return null;
  const exponent = Number(power);
  if (exponent >= -4 && exponent < REAL_DIGITS) {
    const plain = Math.abs(value).toFixed(Math.max(digits.length - 1 - exponent, 1));
    return `${value < 0 ? "-" : ""}${plain}`;
  }
  const point = mantissa.includes(".") ? mantissa : `${mantissa}.0`;
  const sign = exponent < 0 ? "-" : "+";
  return `${point}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

/**
 * The texts an unquoted number may have been stored as.
 *
 * A later SQLite writes up to 17 digits, by rules of its own, so it is asked for the
 * text instead of being imitated.
 */
function realTexts(value: number): readonly unknown[] {
  const text = realText(value);
  if (Number.isInteger(value) && Math.abs(value) < LARGE) return [text];
  const own = sql.expr`CAST(CAST(${value} AS REAL) AS TEXT)`;
  return text === null ? [own] : [text, own];
}

/** Whether a text is one that reads as JSON, and so does not stand for itself. */
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every text that reads back as the same JSON value as an operand.
 *
 * `1.0` stands for both `1` and `true`: nothing in it says which of the two was
 * written.
 *
 * @param operand The operand, already marked as JSON.
 * @returns The values to look for, the operand first.
 */
export function jsonTexts(operand: JsonValue): readonly unknown[] {
  const value = operand.toJSON("");
  if (typeof value === "boolean") return [operand, value ? "1.0" : "0.0"];
  if (typeof value === "string") return isJson(value) ? [operand] : [operand, value];
  const isNumber = typeof value === "number" && Number.isFinite(value);
  return isNumber ? [operand, ...realTexts(value)] : [operand];
}
