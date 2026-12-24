/**
 * tempest-db-js — row (de)serialization, à la Python's `model_dump` / `model_validate`.
 *
 * Rows in tempest-db-js are plain inferred objects. This module converts between three
 * representations, coercing each field by its column type:
 *
 *   - **Row** — native JS values (`Date`, `bigint`, `Uint8Array`, parsed JSON).
 *   - **Dict** — a plain object of native values, restricted to known columns.
 *   - **JSON** — a JSON-safe object (`Date` → ISO string, `bigint` → string,
 *     `Uint8Array` → base64), ready for `JSON.stringify`.
 *
 * `fromDict` rebuilds a validated Row from arbitrary input (e.g. an API payload),
 * coercing strings back to `Date`/`bigint`/`Uint8Array` and validating that
 * required columns are present.
 */

import {
  Column,
  type ColumnType,
  type InferModel,
  type ModelClass,
  type NameMap,
  columnNamesOf,
  columnPropsOf,
  columnsOf,
} from "./index.js";
import { formatNumeric, toInteger } from "./numbers.js";

/** Raised when `fromDict` input fails validation against the model. */
export class ValidationError extends Error {
  constructor(
    readonly table: string,
    readonly issues: readonly string[],
  ) {
    super(`Validation failed for ${table}:\n  - ${issues.join("\n  - ")}`);
    this.name = "ValidationError";
  }
}

/** Base64-encode bytes (Node `Buffer`, falling back to a manual encoder). */
function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Base64-decode to bytes. */
function fromBase64(value: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(value, "base64"));
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The same column without its codec, so the base conversion can run underneath.
 *
 * @param column A column carrying a codec.
 * @returns The column as its stored type sees it.
 */
function baseOf(column: Column<unknown>): Column<unknown> {
  return new Column(
    column.type,
    column.flags,
    column.defaultValue,
    column.onUpdateValue,
    column.reference,
    column.dbName,
    null,
  );
}

/** Encode one native row value to its JSON-safe form, by column kind. */
export function encodeValue(column: Column<unknown>, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (column.codec) return encodeValue(baseOf(column), column.codec.toDb(value));
  switch (column.type.kind) {
    case "bigint":
      return typeof value === "bigint" ? value.toString() : value;
    case "date":
    case "datetime":
    case "timestamp":
      return value instanceof Date ? value.toISOString() : value;
    case "blob":
      return value instanceof Uint8Array ? toBase64(value) : value;
    default:
      return value;
  }
}

/** Decode one dict value to its native row form, by column kind. */
export function decodeValue(column: Column<unknown>, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (column.codec) return column.codec.fromDb(decodeValue(baseOf(column), value));
  switch (column.type.kind) {
    case "bigint":
      return typeof value === "bigint" ? value : BigInt(value as string | number);
    case "date":
    case "datetime":
    case "timestamp":
      return value instanceof Date ? value : new Date(value as string | number);
    case "blob":
      return value instanceof Uint8Array ? value : fromBase64(value as string);
    case "json":
      return typeof value === "string" ? JSON.parse(value) : value;
    case "array": {
      const element = column.type.meta.element;
      const items = typeof value === "string" ? JSON.parse(value) : value;
      if (!Array.isArray(items)) return items;
      if (!element) return items;
      return items.map((item) => decodeValue({ type: element } as Column<unknown>, item));
    }
    case "numeric":
      return typeof value === "string" ? value : String(value);
    case "boolean":
      return typeof value === "boolean" ? value : value === 1 || value === "true";
    case "smallint":
    case "integer":
      return toInteger(value);
    case "real":
    case "double":
      return typeof value === "number" ? value : Number(value);
    default:
      return value; // varchar/text/char/uuid/enum/time → string passthrough
  }
}

/**
 * Convert a row to a plain dict of native values, restricted to known columns.
 * Strips any non-column properties; keeps `Date`/`bigint`/`Uint8Array` as-is.
 *
 * @param model The model class.
 * @param row The row object.
 * @returns A plain object with one entry per column.
 */
export function toDict<C extends ModelClass>(
  model: C,
  row: InferModel<C>,
): Record<string, unknown> {
  const columns = columnsOf(model);
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(columns)) {
    out[name] = (row as Record<string, unknown>)[name] ?? null;
  }
  return out;
}

/**
 * Convert a row to a JSON-safe object: `Date` → ISO string, `bigint` → string,
 * `Uint8Array` → base64. Ready to hand to `JSON.stringify`.
 *
 * @param model The model class.
 * @param row The row object.
 * @returns A JSON-safe object with one entry per column.
 */
export function toJSON<C extends ModelClass>(
  model: C,
  row: InferModel<C>,
): Record<string, unknown> {
  const columns = columnsOf(model);
  const out: Record<string, unknown> = {};
  for (const [name, col] of Object.entries(columns)) {
    out[name] = encodeValue(col, (row as Record<string, unknown>)[name] ?? null);
  }
  return out;
}

/** Convenience: `toJSON` then `JSON.stringify`. */
export function stringify<C extends ModelClass>(model: C, row: InferModel<C>): string {
  return JSON.stringify(toJSON(model, row));
}

/**
 * Build a validated row from an arbitrary dict/JSON object (e.g. an API body).
 *
 * Each known column is coerced from the input to its native type (strings back
 * to `Date`/`bigint`/`Uint8Array`, JSON strings parsed). A column that is
 * `notNull`, has no default, and is missing/null in the input is a validation
 * error. Unknown keys in the input are ignored.
 *
 * @param model The model class.
 * @param data The input object (parsed JSON or a plain dict).
 * @returns A typed row.
 * @throws ValidationError When a required column is absent.
 */
export function fromDict<C extends ModelClass>(
  model: C,
  data: Record<string, unknown>,
): InferModel<C> {
  const columns = columnsOf(model);
  const out: Record<string, unknown> = {};
  const issues: string[] = [];

  for (const [name, col] of Object.entries(columns)) {
    const present = name in data && data[name] !== undefined && data[name] !== null;
    if (!present) {
      const required = col.flags.notNull && !col.flags.hasDefault;
      if (required) {
        issues.push(`missing required column "${name}"`);
        continue;
      }
      out[name] = null;
      continue;
    }
    try {
      out[name] = decodeValue(col, data[name]);
    } catch (error) {
      issues.push(`column "${name}": ${(error as Error).message}`);
    }
  }

  if (issues.length > 0) {
    throw new ValidationError(model.tablename, issues);
  }
  return out as InferModel<C>;
}

/** Parse a JSON string then build a validated row. */
export function parse<C extends ModelClass>(model: C, json: string): InferModel<C> {
  return fromDict(model, JSON.parse(json) as Record<string, unknown>);
}

/** A per-column value decoder for the hot read path. */
type Decoder = (value: unknown) => unknown;

/**
 * Build the specialized decoder for a column type, or `null` when the type needs
 * no coercion (varchar/text/char/uuid/enum/time — plain string passthrough).
 * Dispatching on the kind once here (at build time) keeps the per-row path a
 * single indirect call instead of a switch.
 */
function decoderFor(type: ColumnType): Decoder | null {
  switch (type.kind) {
    case "bigint":
      return (v) => (v == null ? null : typeof v === "bigint" ? v : BigInt(v as string));
    case "date":
    case "datetime":
    case "timestamp":
      return (v) => (v == null ? null : v instanceof Date ? v : new Date(v as string));
    case "blob":
      return (v) =>
        v == null ? null : v instanceof Uint8Array ? v : fromBase64(v as string);
    case "json":
      return (v) => (v == null ? null : typeof v === "string" ? JSON.parse(v) : v);
    case "array": {
      const element = type.meta.element;
      const inner = element ? decoderFor(element) : null;
      if (!inner) return null;
      return (v) => (v == null ? null : Array.isArray(v) ? v.map(inner) : v);
    }
    case "numeric":
      return (v) => (v == null ? null : formatNumeric(v, type.meta.scale));
    case "boolean":
      return (v) =>
        v == null ? null : typeof v === "boolean" ? v : v === 1 || v === "true";
    case "smallint":
    case "integer":
      return (v) => (v == null ? null : toInteger(v));
    case "real":
    case "double":
      return (v) => (v == null ? null : typeof v === "number" ? v : Number(v));
    default:
      return null; // varchar/text/char/uuid/enum/time → passthrough
  }
}

/**
 * Everything needed to turn a raw driver row into a model row: how to rename the
 * keys back into property space, and how to coerce the values.
 */
interface RowMapper {
  /** Database column → property name, or `null` when every name is the identity. */
  readonly props: NameMap | null;
  /** Database column → decoder, for the columns that need coercion. */
  readonly decoders: Map<string, Decoder>;
}

/** Memoized per-model row mappers. */
const mapperCache = new WeakMap<ModelClass, RowMapper>();

/**
 * The (memoized) row mapper for a model. Keyed by **database** column name,
 * because that is what the driver hands back — a model that renames its columns
 * still lands in property space after one lookup.
 */
function mapperFor(model: ModelClass): RowMapper {
  const cached = mapperCache.get(model);
  if (cached) return cached;
  const props = columnPropsOf(model);
  const names = props
    ? Object.fromEntries(Object.entries(props).map(([db, prop]) => [prop, db]))
    : null;
  const decoders = new Map<string, Decoder>();
  for (const [prop, col] of Object.entries(columnsOf(model))) {
    const decoder = decoderFor(col.type);
    const codec = col.codec;
    if (codec) {
      // The codec runs **after** the base decoding, so a custom type over
      // `bigInteger` receives a bigint, not the driver's string.
      const decode: Decoder = decoder
        ? (value) =>
            value === null || value === undefined ? value : codec.fromDb(decoder(value))
        : (value) =>
            value === null || value === undefined ? value : codec.fromDb(value);
      decoders.set(names?.[prop] ?? prop, decode);
      continue;
    }
    if (decoder) decoders.set(names?.[prop] ?? prop, decoder);
  }
  const mapper: RowMapper = { props, decoders };
  mapperCache.set(model, mapper);
  return mapper;
}

/** What an aggregate says about its own result, for {@link coerceAggregateRow}. */
export interface AggregateShape {
  readonly fn: string;
  readonly column: unknown;
  readonly alias: string;
}

/**
 * Coerce a row of an aggregate query.
 *
 * An alias is not a column, so {@link coerceRow} would leave it as the driver sent
 * it — and drivers disagree: PostgreSQL answers `COUNT(*)`, `SUM` and `AVG` with a
 * string (they are `bigint` and `numeric` there), SQLite with a number. Both are
 * brought to the type the builder declares: `count`/`sum`/`avg` to `number`, and
 * `min`/`max`/`firstOf` over a column to that column's type.
 *
 * @param model The source model.
 * @param aggregates The aggregates the query projects.
 * @param raw The raw row returned by the driver.
 * @returns The row with native-typed values.
 */
export function coerceAggregateRow(
  model: ModelClass,
  aggregates: readonly AggregateShape[],
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const { decoders } = mapperFor(model);
  const names = columnNamesOf(model);
  const grouped: Record<string, unknown> = { ...raw };
  const computed: Record<string, unknown> = {};
  for (const { fn, column, alias } of aggregates) {
    const value = raw[alias];
    delete grouped[alias];
    if (value === null || value === undefined) {
      computed[alias] = null;
    } else if (fn === "count" || fn === "sum" || fn === "avg") {
      computed[alias] = Number(value);
    } else if (typeof column === "string") {
      const decode = decoders.get(names?.[column] ?? column);
      computed[alias] = decode ? decode(value) : value;
    } else {
      computed[alias] = value;
    }
  }
  return { ...coerceRow(model, grouped), ...computed };
}

/**
 * Coerce a raw driver row into native row values, by column type, renaming the
 * keys back to model property names when the model maps columns explicitly. Unlike
 * `fromDict`, it does NOT validate required columns — a row read from the
 * database (or a projection) is taken as-is, only its values are normalized
 * (e.g. `0/1` → boolean, ISO string → `Date`, JSON string → object). Keys that
 * are not columns of the model (or columns needing no coercion) pass through
 * untouched.
 *
 * Uses a memoized per-model decoder map so a large result set does not
 * re-reflect the model or re-dispatch the type switch on every row.
 *
 * @param model The model class.
 * @param raw The raw row returned by the driver.
 * @returns The row with native-typed values.
 */
export function coerceRow<C extends ModelClass>(
  model: C,
  raw: Record<string, unknown>,
): InferModel<C> {
  const { props, decoders } = mapperFor(model);
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(raw)) {
    const decode = decoders.get(name);
    out[props?.[name] ?? name] = decode ? decode(raw[name]) : raw[name];
  }
  return out as InferModel<C>;
}
