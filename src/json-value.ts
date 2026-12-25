import { hasBrand } from "./brand.js";

/** The mark of a {@link JsonValue}. */
const JSON_VALUE = Symbol.for("tempest-db-js.json-value");

/**
 * A value of a JSON column, on its way to the database.
 *
 * A driver decides how to send a value by its JavaScript type, and for most of JSON
 * that is wrong: a string goes as the text itself, not as a JSON string, and a boolean
 * as the database's own boolean. Only the builder knows the column is JSON, so it
 * wraps the value in an object, which every driver sends as `JSON.stringify` writes it.
 */
export class JsonValue {
  /** Recognise an instance of another copy of the library. See {@link hasBrand}. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return hasBrand(value, JSON_VALUE);
  }

  /** The mark {@link hasBrand} looks for. */
  get [JSON_VALUE](): true {
    return true;
  }

  constructor(private readonly value: unknown) {}

  /** What `JSON.stringify` writes in place of this object. */
  toJSON(key: string): unknown {
    const nested = this.value as { toJSON?: unknown } | null | undefined;
    return typeof nested?.toJSON === "function" ? nested.toJSON(key) : this.value;
  }

  /** The JSON text, for where the server asks for a text. */
  toString(): string {
    return JSON.stringify(this);
  }
}

/** Mark a value as JSON. `null` stays as it is: it is the missing value of SQL. */
export function toJsonValue(value: unknown): unknown {
  if (value === null || value === undefined || value instanceof JsonValue) return value;
  return new JsonValue(value);
}
