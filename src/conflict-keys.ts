/**
 * tempest-db-js — telling whether two rows of a batch have the same key, before the
 * database sees either of them.
 *
 * The database compares what it **stores**, not what the caller wrote: `5` and `5n`,
 * `"1.5"` and `"1.50"`, two moments of one day in a `date` column. Where a spelling is
 * equal on one database and not on another it reads as equal here. A batch that is
 * split without need only costs a statement; one that is not split writes the rows in
 * the wrong order.
 */

import {
  type Column,
  type ColumnType,
  type ModelClass,
  columnsOf,
  isExpression,
  isSqlExpression,
} from "./index.js";
import { narrowInteger } from "./numbers.js";

/** A key no other row has: a `NULL` never conflicts, and a generated one is new. */
export const ALONE: unique symbol = Symbol("alone");

/** A key only the database can work out. */
export const OPEN: unique symbol = Symbol("open");

/** A key, or one column of it, in a form that `Object.is` and a `Set` compare. */
export type KeyPart = string | number | bigint | typeof ALONE | typeof OPEN;

/** The length of a UTC day. */
const MS_PER_DAY: number = 86_400_000;

/**
 * Default expressions that give each row a value of its own.
 *
 * Any other one (`now()`, a setting of the session) may well give two rows the same.
 */
const GENERATOR: RegExp = /uuid|ulid|cuid|nanoid|random|nextval/i;

/** Read an integer. */
function integerPart(value: unknown): KeyPart {
  if (typeof value === "bigint") return narrowInteger(value);
  const number: number = Number(value) + 0;
  if (Number.isSafeInteger(number)) return number;
  if (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)) return BigInt(value);
  return Number.isInteger(number) ? BigInt(number) : OPEN;
}

/** Read a float. */
function floatPart(value: unknown): KeyPart {
  return Number(value) + 0;
}

/** Read a decimal the way a `NUMERIC` with this scale stores it. */
function decimalPart(value: unknown, scale: number | undefined): KeyPart {
  const text = /^\s*([+-]?)(\d*)\.?(\d*)\s*$/.exec(String(value));
  if (!text) return OPEN;
  const [, sign = "", whole = "", fraction = ""] = text;
  const kept: string =
    scale === undefined
      ? fraction.replace(/0+$/, "")
      : fraction.slice(0, scale).padEnd(scale, "0");
  let units: bigint = BigInt(whole + kept || "0");
  if (scale !== undefined && (fraction[scale] ?? "0") >= "5") units += 1n;
  if (units === 0n) return "0";
  return `${sign === "-" ? "-" : ""}${units}e-${kept.length}`;
}

/** Read a moment, as its milliseconds. */
function instantPart(value: unknown): KeyPart {
  const instant: number =
    value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isNaN(instant) ? OPEN : instant;
}

/** Read a day, as its number. */
function dayPart(value: unknown): KeyPart {
  const instant: KeyPart = instantPart(value);
  return typeof instant === "number" ? Math.floor(instant / MS_PER_DAY) : instant;
}

/** Read a time of day, whose seconds may be left out. */
function timePart(value: unknown): KeyPart {
  const text = /^\s*(\d+):(\d+)(?::(\d+(?:\.\d+)?))?(.*)$/.exec(String(value));
  if (!text) return OPEN;
  const [, hours, minutes, seconds = "0", zone = ""] = text;
  const total: number = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return `${total}${zone.trim()}`;
}

/** Read a UUID, which PostgreSQL takes in either case and without its hyphens. */
function uuidPart(value: unknown): KeyPart {
  const text: string = String(value).toLowerCase();
  if (text.length === 36) return text;
  const hex: string = text.replace(/[^0-9a-f]/g, "");
  if (hex.length !== 32) return text;
  return [0, 8, 12, 16, 20]
    .map((start, index, starts) => hex.slice(start, starts[index + 1]))
    .join("-");
}

/** Read bytes. */
function bytesPart(value: unknown): KeyPart {
  if (!(value instanceof Uint8Array)) return OPEN;
  const { buffer, byteOffset, byteLength } = value;
  return Buffer.from(buffer, byteOffset, byteLength).toString("base64");
}

/**
 * How a stored value of a type is read into a key.
 *
 * @param type The column type.
 * @returns The reader. For a type without one spelling per value, such as JSON, it
 *   leaves the answer to the database.
 */
function readerFor({ kind, meta }: ColumnType): (value: unknown) => KeyPart {
  switch (kind) {
    case "smallint":
    case "integer":
    case "bigint":
    case "boolean":
      return integerPart;
    case "real":
      return (value) => Math.fround(Number(value)) + 0;
    case "double":
      return floatPart;
    case "numeric": {
      const scale = meta.scale ?? (meta.precision === undefined ? undefined : 0);
      return (value) => decimalPart(value, scale);
    }
    case "date":
      return dayPart;
    case "datetime":
    case "timestamp":
      return instantPart;
    case "time":
      return timePart;
    case "uuid":
      return uuidPart;
    case "blob":
      return bytesPart;
    case "char":
      return (value) => String(value).replace(/ +$/, "");
    case "json":
    case "array":
      return () => OPEN;
    default:
      return String;
  }
}

/** One column of a conflict target. */
interface KeyColumn {
  readonly name: string;
  /** Read a value the caller wrote. */
  readonly read: (value: unknown) => KeyPart;
  /** What a row that leaves the column out has there. */
  readonly omitted: KeyPart;
}

/** What the database puts in a column a row leaves out. */
function omittedPart(
  { defaultValue }: Column<unknown>,
  read: (stored: unknown) => KeyPart,
): KeyPart {
  if (defaultValue === null) return ALONE;
  if (defaultValue.kind === "literal") {
    return defaultValue.value === null ? ALONE : read(defaultValue.value);
  }
  return GENERATOR.test(JSON.stringify(defaultValue.expression)) ? ALONE : OPEN;
}

/** Work out how a column is read. */
function keyColumn(model: ModelClass, name: string): KeyColumn {
  const column = columnsOf(model)[name];
  if (!column) throw new Error(`"${name}" is not a column of ${model.tablename}.`);
  const readStored = readerFor(column.type);
  const { codec } = column;
  return {
    name,
    read: codec ? (value) => readStored(codec.toDb(value)) : readStored,
    omitted: omittedPart(column, readStored),
  };
}

/** Reads the key of a row, for one conflict target. */
export class KeyReader {
  private columns: readonly KeyColumn[];

  /**
   * Prepare to read keys.
   *
   * @param model The model class.
   * @param names The columns of the conflict target.
   * @throws Error When one of them is not a column of the model.
   */
  constructor(model: ModelClass, names: readonly string[]) {
    this.columns = names.map((name) => keyColumn(model, name));
  }

  /**
   * Read the key of a row.
   *
   * @param row The row, without properties set to `undefined`.
   * @returns The key: equal for two rows that the database may find equal.
   */
  of(row: object): KeyPart {
    const { columns } = this;
    const values = row as Record<string, unknown>;
    if (columns.length === 1) return partOf(columns[0] as KeyColumn, values);
    let text = "";
    let alone = false;
    let open = false;
    for (const column of columns) {
      const part: KeyPart = partOf(column, values);
      if (part === ALONE) alone = true;
      else if (part === OPEN) open = true;
      else {
        const spelled: string = String(part);
        text += `${spelled.length}:${spelled}`;
      }
    }
    if (alone) return ALONE;
    return open ? OPEN : text;
  }

  /**
   * Leave out the columns that a row holds an open value in.
   *
   * Rows are then told apart by the columns that are left, and two rows that agree on
   * those count as equal. With none left, every row counts as equal to every other.
   *
   * @param row A row whose key is open.
   */
  ignoreOpen(row: object): void {
    const values = row as Record<string, unknown>;
    this.columns = this.columns.filter((column) => partOf(column, values) !== OPEN);
  }
}

/** Read one column of a row's key. */
function partOf(column: KeyColumn, row: Record<string, unknown>): KeyPart {
  const value: unknown = row[column.name];
  if (value === undefined) return column.omitted;
  if (value === null) return ALONE;
  if (isSqlExpression(value) || isExpression(value)) return OPEN;
  return column.read(value);
}
