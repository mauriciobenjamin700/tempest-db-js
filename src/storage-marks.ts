/**
 * Values whose column type the driver could not guess, marked before they reach it.
 */
import { toCalendarDate } from "./calendar-date.js";
import type { ColumnType } from "./index.js";
import { toJsonValue } from "./json-value.js";

/** Mark each element of an array of JSON values. */
function toJsonArray(value: unknown): unknown {
  return Array.isArray(value) ? value.map(toJsonValue) : value;
}

/**
 * What a column's type does to a stored value, when the driver could not tell the
 * type from the value: a day from a moment, a JSON string from a text.
 *
 * A value that is stored already, such as the literal of an `.onUpdate()`, needs this
 * and not the column's codec.
 *
 * @param type The column type.
 * @returns The function that marks the value, or `null` when it needs no mark.
 */
export function markerFor(type: ColumnType): ((value: unknown) => unknown) | null {
  if (type.kind === "date") return toCalendarDate;
  if (type.kind === "json") return toJsonValue;
  const isJsonArray = type.kind === "array" && type.meta.element?.kind === "json";
  return isJsonArray ? toJsonArray : null;
}
