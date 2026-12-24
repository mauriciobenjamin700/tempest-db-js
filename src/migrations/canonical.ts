/**
 * tempest-db-js — one text for one schema value.
 *
 * The differ compares a schema read back from migration files with one reflected
 * from the models. The files are data somebody serialized, so the same value can
 * arrive in two shapes: a `Date` or its ISO string, a `10n` or a `10`, a `sql.now()`
 * with or without the empty `params` it was built with. Comparing those shapes
 * directly reports a change on every run, or throws on a `bigint`.
 *
 * Bytes are the exception: a file written by an earlier version has them as
 * `{"0": 1, …}`, and that is also the default the database was given. Telling the two
 * apart is what makes the next migration put the right one there.
 */

/** Whether a value is the plain-data shape of a SQL expression. */
export function isExpressionShape(
  value: unknown,
): value is { readonly kind: "expression"; readonly expression: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "expression" &&
    "expression" in value
  );
}

/** Reduce a value to JSON data with one representation per meaning. */
function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const narrowed: number = Number(value);
    return Number.isSafeInteger(narrowed) ? narrowed : { $bigint: value.toString() };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : { $number: String(value) };
  }
  if (typeof value !== "object") return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(normalize);
  if (isExpressionShape(value)) {
    return { expression: normalize(value.expression), kind: "expression" };
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item: unknown = (value as Record<string, unknown>)[key];
    if (item !== undefined) out[key] = normalize(item);
  }
  return out;
}

/**
 * The canonical text of a schema value: equal text means the same meaning.
 *
 * @param value A type, a default, a condition or any other piece of the IR.
 * @returns The text, for comparison only.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(normalize(value));
}
