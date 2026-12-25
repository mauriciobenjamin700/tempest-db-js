/**
 * tempest-db-js — what a column reference means where it is written.
 *
 * `"total"`, `"c.total"` and `col("orders.total")` are all property names, and each
 * has to become the right database name, belong to the right table and convert the
 * value beside it with the right codec. A clause that resolved only one of the three
 * would compile to SQL that runs and answers something else, so every clause of every
 * statement asks the same object.
 */

import type { ColumnCodec, ColumnKinds, ColumnTypeKind, NameMap } from "./index.js";

/** How the columns of one table are named and converted. */
export interface SourceColumns {
  /** Property → column map, when the table renames any. */
  readonly names?: NameMap | undefined;
  /** Codecs by property name, when the table converts any. */
  readonly codecs?: Readonly<Record<string, ColumnCodec>> | undefined;
  /** The type of each column whose comparisons depend on it, by property name. */
  readonly kinds?: ColumnKinds | undefined;
}

/** The tables a statement can refer to, by the name each is read under. */
export type SourceMap = ReadonlyMap<string, SourceColumns>;

/** A statement with no table in reach yet. */
export const NO_SOURCES: SourceMap = new Map();

/** Resolves the column references of one clause. */
export interface ColumnScope {
  /** Render a property reference (`"total"` or `"c.total"`) as a SQL identifier. */
  id(ref: string): string;
  /**
   * Convert a value compared with a reference into what its column stores.
   *
   * No column stores a bare object, so one left here is a misspelled operator. Bound,
   * it would match no row — or, beside another filter, let a `DELETE` through with a
   * condition nobody wrote.
   *
   * @param ref The reference.
   * @param value The value as written.
   */
  encode(ref: string, value: unknown): unknown;
  /** The type of the column behind a reference, when a comparison depends on it. */
  kind(ref: string): ColumnTypeKind | undefined;
  /** The names of the columns a bare reference points at. */
  readonly names: NameMap | undefined;
  /** Every table in reach, for the subqueries written inside this clause. */
  readonly sources: SourceMap;
}

/**
 * Put one more table in reach, hiding an outer one read under the same name.
 *
 * @param outer The tables already in reach.
 * @param name The name the table is read under.
 * @param columns How its columns are named and converted.
 * @returns The extended map; `outer` is left as it was.
 */
export function withSource(
  outer: SourceMap,
  name: string,
  columns: SourceColumns,
): SourceMap {
  const plain = !columns.names && !columns.codecs && !columns.kinds;
  if (plain && !outer.has(name)) return outer;
  return new Map(outer).set(name, columns);
}

/** Split `"c.total"` into its table and its column, or `null` for a bare name. */
function splitRef(ref: string): readonly [string, string] | null {
  const dot = ref.indexOf(".");
  if (dot <= 0 || dot === ref.length - 1) return null;
  return [ref.slice(0, dot), ref.slice(dot + 1)];
}

/** True for an object literal, as opposed to an instance of a class. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Build the scope of a clause.
 *
 * @param quote Quotes an identifier for the dialect.
 * @param own The table a bare name belongs to.
 * @param sources Every table in reach, `own` included.
 * @param qualifier Written before a bare name, for a statement where the name alone
 *   could be a column of another table.
 * @returns The scope.
 */
export function columnScope(
  quote: (name: string) => string,
  own: SourceColumns,
  sources: SourceMap,
  qualifier = "",
): ColumnScope {
  return {
    names: own.names,
    sources,
    id(ref: string): string {
      const mapped = own.names?.[ref];
      if (mapped !== undefined) return `${qualifier}${quote(mapped)}`;
      const parts = splitRef(ref);
      if (!parts) return `${qualifier}${quote(ref)}`;
      const [table, prop] = parts;
      return `${quote(table)}.${quote(sources.get(table)?.names?.[prop] ?? prop)}`;
    },
    kind(ref: string): ColumnTypeKind | undefined {
      const kind = own.kinds?.[ref];
      if (kind) return kind;
      const parts = splitRef(ref);
      return parts ? sources.get(parts[0])?.kinds?.[parts[1]] : undefined;
    },
    encode(ref: string, value: unknown): unknown {
      let codec = own.codecs?.[ref];
      if (!codec) {
        const parts = splitRef(ref);
        if (parts) codec = sources.get(parts[0])?.codecs?.[parts[1]];
      }
      const stored = codec ? codec.toDb(value) : value;
      if (isPlainObject(stored)) {
        throw new Error(
          `${JSON.stringify(ref)} is compared with an object that is neither a value of the column nor an operator object: { ${Object.keys(stored).join(", ")} }.`,
        );
      }
      return stored;
    },
  };
}

/**
 * Refuse an operand that would compile into a comparison no row can pass.
 *
 * A missing variable binds as `NULL`, which answers "no rows" instead of failing.
 *
 * @param subject What the operand is compared with, for the message.
 * @param operand The operand, already in stored representation.
 * @throws Error When the operand is `undefined`.
 */
export function assertOperand(subject: string, operand: unknown): void {
  if (operand === undefined) {
    throw new Error(
      `${subject} is compared with undefined. Leave the condition out, or use null to match NULL.`,
    );
  }
}
