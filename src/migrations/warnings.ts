/**
 * tempest-db-js — what a person should know before running a generated migration.
 *
 * None of it is wrong: it is what was asked for. It is also what is only noticed later,
 * when the data is gone.
 */

import type { ColumnType, ColumnTypeKind } from "../index.js";
import type { Dialect } from "../url.js";
import type { ColumnIR } from "./ir.js";
import type { Operation } from "./operations.js";

/** Name a column that is dropped, and the option that would keep its data. */
const droppedColumn = (table: string, name: string): string =>
  `drops the column ${table}.${name} and its data; if it was renamed, generate again with --rename-column ${table}.${name}:<new name>`;

/**
 * What a set of operations deletes, one line for each table and column.
 *
 * A rename nobody confirmed looks exactly like this, so the line says how to turn it
 * into one. A constraint a repair drops is listed too: it may have been added by hand.
 *
 * @param operations The operations of a migration.
 * @returns The warnings; empty when no data is lost.
 */
export function destructiveChanges(operations: readonly Operation[]): string[] {
  return operations.flatMap((op) => {
    switch (op.kind) {
      case "drop_table":
        return [
          `drops the table ${op.table.name} and its data; if it was renamed, generate again with --rename-table ${op.table.name}:<new name>`,
        ];
      case "drop_column":
        return [droppedColumn(op.table, op.column.name)];
      case "recreate_table":
        return Object.keys(op.from.columns)
          .filter((name) => !op.to.columns[name])
          .map((name) => droppedColumn(op.to.name, name));
      case "repair":
        return op.fix.type === "drop_unique" || op.fix.type === "drop_foreign_key"
          ? [
              `drops the constraint ${op.fix.constraint.name} of ${op.table}, which no migration declares`,
            ]
          : [];
      default:
        return [];
    }
  });
}

/** How many digits a whole number of each size can have. */
const DIGITS: Partial<Record<ColumnTypeKind, number>> = {
  smallint: 5,
  integer: 10,
  bigint: 19,
};

/** How many significant digits a floating point number keeps. */
const SIGNIFICANT: Partial<Record<ColumnTypeKind, number>> = { real: 6, double: 15 };

/** What a number can hold before and after its decimal point. */
interface NumberSize {
  readonly whole: number;
  readonly fraction: number;
  readonly significant: number;
}

/** The size of a numeric type, or `null` for one that is not a number. */
function numberSize({ kind, meta }: ColumnType): NumberSize | null {
  const digits: number | undefined = DIGITS[kind];
  if (digits !== undefined) return { whole: digits, fraction: 0, significant: digits };
  const significant: number | undefined = SIGNIFICANT[kind];
  const any: number = Number.POSITIVE_INFINITY;
  if (significant !== undefined) return { whole: any, fraction: any, significant };
  if (kind !== "numeric") return null;
  if (meta.precision === undefined)
    return { whole: any, fraction: any, significant: any };
  const fraction: number = meta.scale ?? 0;
  return { whole: meta.precision - fraction, fraction, significant: meta.precision };
}

/** The kinds whose values are texts of any content. */
const TEXTS: ReadonlySet<ColumnTypeKind> = new Set(["text", "varchar", "char"]);

/** The kinds that are a day and a time. */
const MOMENTS: ReadonlySet<ColumnTypeKind> = new Set(["timestamp", "datetime"]);

/** What happens to the values of a column whose new type holds less. */
interface Narrowing {
  /** What they lose, when the change goes through. */
  readonly loss?: string;
  /** When it does not go through. */
  readonly refusal?: string;
}

/** Compare two numeric types. */
function narrowerNumber(from: NumberSize, to: NumberSize): Narrowing {
  const rounds: boolean =
    to.fraction < from.fraction ||
    (to.whole === Number.POSITIVE_INFINITY && to.significant < from.significant);
  return {
    ...(rounds ? { loss: "rounds its values" } : {}),
    ...(to.whole < from.whole
      ? { refusal: "a value is too large for the new type" }
      : {}),
  };
}

/** What the values of a column lose in another type. */
function narrowing(from: ColumnType, to: ColumnType): Narrowing {
  const [oldSize, newSize] = [numberSize(from), numberSize(to)];
  if (oldSize && newSize) return narrowerNumber(oldSize, newSize);
  if (oldSize && to.kind === "boolean") {
    return { loss: "keeps only whether each value is zero" };
  }
  if (MOMENTS.has(from.kind) && to.kind === "date")
    return { loss: "drops the time of day" };
  if (MOMENTS.has(from.kind) && to.kind === "time") return { loss: "drops the date" };
  if (from.kind === "enum" && to.kind === "enum") {
    const kept: readonly string[] = to.meta.values ?? [];
    const gone = (from.meta.values ?? []).filter((value) => !kept.includes(value));
    return gone.length > 0 ? { refusal: `a row still has ${gone.join(" or ")}` } : {};
  }
  const length: number | undefined = to.meta.length;
  return TEXTS.has(from.kind) &&
    TEXTS.has(to.kind) &&
    length !== undefined &&
    length < (from.meta.length ?? Number.POSITIVE_INFINITY)
    ? { refusal: `a value is longer than ${length}` }
    : {};
}

/** A type as a person writes it. */
function typeName({ kind, meta }: ColumnType): string {
  const size: number[] = [meta.length, meta.precision, meta.scale].filter(
    (part) => part !== undefined,
  );
  return size.length > 0 ? `${kind}(${size.join(", ")})` : kind;
}

/** Put a change of type in words, when it may cost data. */
function narrowerColumn(
  table: string,
  from: ColumnIR,
  to: ColumnIR,
  dialect: Dialect,
): string[] {
  const { loss, refusal } = narrowing(from.type, to.type);
  if (!loss && !refusal) return [];
  const converts: boolean = dialect !== "sqlite" || to.type.kind === "enum";
  const effect: string = converts
    ? `which ${[loss, refusal && `fails if ${refusal}`].filter(Boolean).join(", and ")}`
    : "and SQLite does not convert the values that are there";
  return [
    `changes ${table}.${to.name} from ${typeName(from.type)} to ${typeName(to.type)}, ${effect}`,
  ];
}

/**
 * The columns whose new type holds less than the old one.
 *
 * @param operations The operations of a migration.
 * @param dialect The database they are for. SQLite has no types to convert to.
 * @returns What happens to the values, one line each.
 */
export function narrowerTypes(
  operations: readonly Operation[],
  dialect: Dialect,
): string[] {
  return operations.flatMap((op) => {
    if (op.kind === "alter_column") {
      return narrowerColumn(op.table, op.from, op.to, dialect);
    }
    if (op.kind !== "recreate_table") return [];
    return Object.values(op.to.columns).flatMap((to) => {
      const from: ColumnIR | undefined = op.from.columns[to.name];
      return from ? narrowerColumn(op.to.name, from, to, dialect) : [];
    });
  });
}

/** The columns a migration gives a default to. */
function* defaultsOf(op: Operation): Generator<[table: string, column: ColumnIR]> {
  switch (op.kind) {
    case "create_table":
      for (const column of Object.values(op.table.columns)) yield [op.table.name, column];
      return;
    case "recreate_table":
      for (const column of Object.values(op.to.columns)) yield [op.to.name, column];
      return;
    case "add_column":
      yield [op.table, op.column];
      return;
    case "alter_column":
      yield [op.table, op.to];
      return;
    default:
  }
}

/** The start of a day, in UTC. */
const dayOf = (moment: number): string => new Date(moment).toISOString().slice(0, 10);

/**
 * The defaults that are the moment the models were loaded.
 *
 * `.default(new Date())` reads like "now" and is a constant: every row gets the moment
 * the process started, and every run of the command finds another value to migrate to.
 *
 * @param operations The operations of a migration.
 * @param started When this process started. A date written in the model is not later.
 * @param now The current time.
 * @returns One line for each column.
 */
export function momentDefaults(
  operations: readonly Operation[],
  started: number = performance.timeOrigin,
  now: number = Date.now(),
): string[] {
  const lines: string[] = operations.flatMap((op) =>
    [...defaultsOf(op)].flatMap(([table, column]) => {
      const value: unknown =
        column.default?.kind === "literal" ? column.default.value : null;
      if (!(value instanceof Date)) return [];
      const at: number = value.getTime();
      const isNow: boolean =
        column.type.kind === "date"
          ? dayOf(at) === dayOf(now)
          : at >= Math.floor(started) && at <= now;
      return isNow
        ? [
            `the default of ${table}.${column.name} is the moment the models were loaded (${value.toISOString()}), and is another one in every process; for the time of the insert, use .default(sql.now())`,
          ]
        : [];
    }),
  );
  return [...new Set(lines)];
}
