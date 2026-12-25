/**
 * tempest-db-js — the order the operations of one migration run in.
 *
 * Version 0.11 wrote the operations of a file table by table, and skipped on
 * PostgreSQL the foreign keys and unique constraints of a changed column. Those files
 * are valid, and with every operation really running some of them ask for a foreign
 * key to a table that is renamed two lines below, or drop a unique constraint a
 * foreign key still uses.
 *
 * Only what has to move moves. Each rule says that one operation needs another to run
 * first, and an order that breaks none is returned as it is. Nothing crosses an
 * `op.execute()`: what its SQL needs is not known.
 */

import type { ColumnType } from "../index.js";
import { canonical } from "./canonical.js";
import { columnForeignKey, foreignKeysOf } from "./foreign-keys.js";
import {
  type ColumnIR,
  type ForeignKeyIR,
  type SchemaIR,
  type TableIR,
  columnsInCondition,
} from "./ir.js";
import { keysOf, uniqueId } from "./keys.js";
import type { Operation } from "./operations.js";
import { applyOperation } from "./state.js";

/** A foreign key an operation adds or drops, with the names it uses and what they are. */
interface Reference {
  readonly key: ForeignKeyIR;
  /** The table it points at, by identity. */
  readonly target: string;
  /** The columns it points at, by identity. */
  readonly columns: readonly string[];
}

/** What an operation needs, brings and takes away, by identity. */
interface Effects {
  /** The table the operation is about. */
  readonly owner: string;
  readonly addedReferences: readonly Reference[];
  readonly droppedReferences: readonly Reference[];
  /** Keys as `table(columns)`. */
  readonly addedKeys: readonly string[];
  readonly droppedKeys: readonly string[];
  /** Columns as `table.column`. */
  readonly addedColumns: readonly string[];
  readonly droppedColumns: readonly string[];
  readonly retypedColumns: readonly string[];
  /** The columns of its own table it needs, by the names it uses. */
  readonly usedColumns: readonly string[];
  /** Every column of its own table it is about, by identity; `null` for all of them. */
  readonly touchedColumns: ReadonlySet<string> | null;
  /** The name of the constraint or index it is about. */
  readonly object: string | null;
}

/** The table an operation is about, by the name it has when the operation starts. */
function ownerName(op: Operation): string {
  switch (op.kind) {
    case "create_table":
    case "drop_table":
      return op.table.name;
    case "rename_table":
      return op.from;
    case "recreate_table":
      return op.from.name;
    case "execute":
      return "";
    default:
      return op.table;
  }
}

/**
 * What the names in a list of operations stand for.
 *
 * The same table has two names in a migration that renames it, and an operation may
 * use the new one before the rename. An identity is the name at the start, or the
 * place of the operation that creates the table.
 */
class Identities {
  constructor(
    private readonly operations: readonly Operation[],
    private readonly schema: SchemaIR,
  ) {}

  /** The table a name stands for in the operation at a position. */
  table(name: string, at: number): string {
    let known: string = name;
    let changed = false;
    for (let i = at - 1; i >= 0; i--) {
      const op = this.operations[i] as Operation;
      if (op.kind === "create_table" && op.table.name === known) return `${known}#${i}`;
      if (op.kind === "rename_table" && op.to === known) {
        known = op.from;
        changed = true;
      }
    }
    if (changed || this.schema.tables[known]) return known;
    for (let i = at; i < this.operations.length; i++) {
      const op = this.operations[i] as Operation;
      if (op.kind === "create_table" && op.table.name === known) return `${known}#${i}`;
      if (op.kind === "rename_table" && op.to === known) return this.table(op.from, i);
    }
    return known;
  }

  /** The column a name stands for, in a table given by its identity. */
  column(table: string, name: string, at: number): string {
    let known: string = name;
    let changed = false;
    const renamed = (op: Operation, i: number): boolean =>
      op.kind === "rename_column" && op.to === known && this.table(op.table, i) === table;
    for (let i = at - 1; i >= 0; i--) {
      const op = this.operations[i] as Operation;
      if (op.kind === "rename_column" && renamed(op, i)) {
        known = op.from;
        changed = true;
      }
    }
    if (changed || this.schema.tables[table]?.columns[known]) return known;
    for (let i = at; i < this.operations.length; i++) {
      const op = this.operations[i] as Operation;
      if (op.kind === "rename_column" && renamed(op, i)) {
        return this.column(table, op.from, i);
      }
    }
    return known;
  }
}

/** The columns of its own table an operation needs to find there. */
function usedColumns(op: Operation): string[] {
  switch (op.kind) {
    case "alter_column":
      return [op.name];
    case "alter_primary_key":
      return [...op.to];
    case "create_index":
      return [
        ...op.index.columns,
        ...(op.index.where ? columnsInCondition(op.index.where) : []),
      ];
    case "add_constraint":
      return op.constraint.type === "check"
        ? [...columnsInCondition(op.constraint.constraint.expression)]
        : [...op.constraint.constraint.columns];
    default:
      return [];
  }
}

/** Every column of its own table an operation is about; `null` for the whole table. */
function touchedColumns(op: Operation): string[] | null {
  switch (op.kind) {
    case "add_column":
    case "drop_column":
      return [op.column.name];
    case "rename_column":
      return [op.from, op.to];
    case "alter_column":
      return [op.name, ...ownReferences(op.table, columnForeignKey(op.from))].concat(
        ownReferences(op.table, columnForeignKey(op.to)),
      );
    case "alter_primary_key":
      return [...op.from, ...op.to];
    case "create_index":
    case "drop_index":
      return [
        ...op.index.columns,
        ...(op.index.where ? columnsInCondition(op.index.where) : []),
      ];
    case "add_constraint":
    case "drop_constraint": {
      const { type, constraint } = op.constraint;
      if (type === "check") return [...columnsInCondition(constraint.expression)];
      return type === "unique"
        ? [...constraint.columns]
        : [...constraint.columns, ...ownReferences(op.table, constraint)];
    }
    default:
      return null;
  }
}

/** The columns a foreign key points at, when they are of the same table. */
function ownReferences(table: string, key: ForeignKeyIR | null): readonly string[] {
  return key?.refTable === table ? key.refColumns : [];
}

/** The name of the constraint or index an operation creates or drops. */
function objectOf(op: Operation): string | null {
  switch (op.kind) {
    case "create_index":
    case "drop_index":
      return op.index.name;
    case "add_constraint":
    case "drop_constraint":
      return op.constraint.constraint.name;
    default:
      return null;
  }
}

/** Work out what the operation at a position does to foreign keys and keys. */
function effectsOf(op: Operation, at: number, names: Identities): Effects {
  const creates: boolean = op.kind === "create_table";
  const owner: string = names.table(ownerName(op), creates ? at + 1 : at);
  const column = (name: string): string => `${owner}.${names.column(owner, name, at)}`;
  const key = (columns: readonly string[]): string => uniqueId(columns.map(column));
  const reference = (fk: ForeignKeyIR): Reference => {
    const target: string =
      creates && fk.refTable === ownerName(op) ? owner : names.table(fk.refTable, at);
    return {
      key: fk,
      target,
      columns: fk.refColumns.map((name) => `${target}.${names.column(target, name, at)}`),
    };
  };
  const references = (keys: readonly (ForeignKeyIR | null)[]): Reference[] =>
    keys.filter((fk) => fk !== null).map(reference);
  const touched: string[] | null = touchedColumns(op);
  const none: Effects = {
    owner,
    addedReferences: [],
    droppedReferences: [],
    addedKeys: [],
    droppedKeys: [],
    addedColumns: [],
    droppedColumns: [],
    retypedColumns: [],
    usedColumns: usedColumns(op),
    touchedColumns: touched === null ? null : new Set(touched.map(column)),
    object: objectOf(op),
  };
  switch (op.kind) {
    case "create_table":
    case "drop_table": {
      const held: Reference[] = references(foreignKeysOf(op.table).map((e) => e.key));
      return creates
        ? { ...none, addedReferences: held }
        : { ...none, droppedReferences: held };
    }
    case "add_column":
      return {
        ...none,
        addedColumns: [column(op.column.name)],
        addedReferences: references([columnForeignKey(op.column)]),
        addedKeys: op.column.unique ? [key([op.column.name])] : [],
      };
    case "drop_column":
      return {
        ...none,
        droppedColumns: [column(op.column.name)],
        droppedReferences: references([columnForeignKey(op.column)]),
      };
    case "alter_column": {
      const moved: boolean =
        canonical(op.from.references) !== canonical(op.to.references);
      return {
        ...none,
        droppedReferences: moved ? references([columnForeignKey(op.from)]) : [],
        addedReferences: moved ? references([columnForeignKey(op.to)]) : [],
        droppedKeys: op.from.unique && !op.to.unique ? [key([op.name])] : [],
        addedKeys: op.to.unique && !op.from.unique ? [key([op.name])] : [],
        retypedColumns:
          canonical(op.from.type) === canonical(op.to.type) ? [] : [column(op.name)],
      };
    }
    case "alter_primary_key":
      return {
        ...none,
        droppedKeys: op.from.length > 0 ? [key(op.from)] : [],
        addedKeys: op.to.length > 0 ? [key(op.to)] : [],
      };
    case "add_constraint":
      return {
        ...none,
        addedReferences:
          op.constraint.type === "foreignKey"
            ? references([op.constraint.constraint])
            : [],
        addedKeys:
          op.constraint.type === "unique" ? [key(op.constraint.constraint.columns)] : [],
      };
    case "drop_constraint":
      return {
        ...none,
        droppedReferences:
          op.constraint.type === "foreignKey"
            ? references([op.constraint.constraint])
            : [],
        droppedKeys:
          op.constraint.type === "unique" ? [key(op.constraint.constraint.columns)] : [],
      };
    case "create_index":
      return { ...none, addedKeys: op.index.unique ? [key(op.index.columns)] : [] };
    case "drop_index":
      return { ...none, droppedKeys: op.index.unique ? [key(op.index.columns)] : [] };
    default:
      return none;
  }
}

/** The types PostgreSQL compares with each other, so a foreign key may join them. */
function family(type: ColumnType | undefined): string {
  switch (type?.kind) {
    case "smallint":
    case "integer":
    case "bigint":
    case "numeric":
    case "real":
    case "double":
      return "number";
    case "text":
    case "varchar":
    case "char":
      return "string";
    default:
      return type?.kind ?? "";
  }
}

/** Everything the rules look at. */
class Plan {
  readonly effects: readonly Effects[];
  /** The schema before each operation, and after the last. */
  private readonly schemas: readonly SchemaIR[];

  constructor(
    readonly operations: readonly Operation[],
    schema: SchemaIR,
  ) {
    const names = new Identities(operations, schema);
    this.effects = operations.map((op, at) => effectsOf(op, at, names));
    const schemas: SchemaIR[] = [schema];
    for (const op of operations) {
      schemas.push(applyOperation(schemas[schemas.length - 1] as SchemaIR, op));
    }
    this.schemas = schemas;
  }

  /**
   * Whether the operation at `first` has to run before the one at `then`.
   *
   * Two operations about the same thing stay in the order of the file, unless a rule
   * says the opposite.
   */
  precedes(first: number, then: number): boolean {
    if (this.needs(first, then)) return true;
    return first < then && this.touch(first, then) && !this.needs(then, first);
  }

  /**
   * Whether two operations are about the same column, constraint or index.
   *
   * Two constraints or indexes over one column have nothing to do with each other.
   */
  private touch(one: number, other: number): boolean {
    const a = this.effects[one] as Effects;
    const b = this.effects[other] as Effects;
    if (a.object !== null && b.object !== null) return a.object === b.object;
    if (a.owner !== b.owner) return false;
    const columns: ReadonlySet<string> | null = b.touchedColumns;
    if (a.touchedColumns === null || columns === null) return true;
    return [...a.touchedColumns].some((name) => columns.has(name));
  }

  /** Whether a rule says that `first` has to run before `then`. */
  private needs(first: number, then: number): boolean {
    const a = this.effects[first] as Effects;
    const b = this.effects[then] as Effects;
    return (
      b.addedReferences.some((ref) => this.enables(first, then, ref)) ||
      a.droppedReferences.some((ref) => this.disables(first, then, ref)) ||
      a.addedReferences.some((ref) => this.usesOldName(then, ref)) ||
      (a.owner === b.owner &&
        (this.waitsForName(then, first) || this.waitsForColumn(then, first)))
    );
  }

  /** Whether an operation uses a column that a later one adds, or renames to that. */
  private waitsForColumn(at: number, added: number): boolean {
    const op = this.operations[added] as Operation;
    const name: string | null =
      op.kind === "add_column"
        ? op.column.name
        : op.kind === "rename_column"
          ? op.to
          : null;
    const table: TableIR | undefined =
      this.schemas[at]?.tables[ownerName(this.operations[at] as Operation)];
    return (
      at < added &&
      name !== null &&
      table !== undefined &&
      table.columns[name] === undefined &&
      (this.effects[at] as Effects).usedColumns.includes(name)
    );
  }

  /** Whether an operation names its table the way a later rename will call it. */
  private waitsForName(at: number, rename: number): boolean {
    const op = this.operations[rename] as Operation;
    return (
      op.kind === "rename_table" &&
      op.to === ownerName(this.operations[at] as Operation) &&
      this.schemas[at]?.tables[op.to] === undefined
    );
  }

  /** Whether `first` brings what the foreign key `then` adds has to find. */
  private enables(first: number, then: number, ref: Reference): boolean {
    const op = this.operations[first] as Operation;
    const { owner, addedKeys, addedColumns, retypedColumns } = this.effects[
      first
    ] as Effects;
    if (owner !== ref.target) return false;
    switch (op.kind) {
      case "create_table":
        return true;
      case "rename_table":
        return op.to === ref.key.refTable;
      case "rename_column":
        return ref.key.refColumns.includes(op.to);
      default:
        return (
          (addedKeys.includes(uniqueId(ref.columns)) && !this.hasKey(then, ref)) ||
          addedColumns.some((name) => ref.columns.includes(name)) ||
          (retypedColumns.some((name) => ref.columns.includes(name)) &&
            !this.fits(ref.key, then, then))
        );
    }
  }

  /** Whether `then` cannot run while the foreign key `first` drops is there. */
  private disables(first: number, then: number, ref: Reference): boolean {
    const { owner, droppedKeys, droppedColumns, retypedColumns } = this.effects[
      then
    ] as Effects;
    if (owner !== ref.target) return false;
    return (
      (this.operations[then] as Operation).kind === "drop_table" ||
      droppedKeys.includes(uniqueId(ref.columns)) ||
      droppedColumns.some((name) => ref.columns.includes(name)) ||
      (retypedColumns.some((name) => ref.columns.includes(name)) &&
        !this.fits(ref.key, first, then))
    );
  }

  /** Whether the operation at a position renames what a foreign key still calls so. */
  private usesOldName(at: number, ref: Reference): boolean {
    const op = this.operations[at] as Operation;
    if ((this.effects[at] as Effects).owner !== ref.target) return false;
    return (
      (op.kind === "rename_table" && op.from === ref.key.refTable) ||
      (op.kind === "rename_column" && ref.key.refColumns.includes(op.from))
    );
  }

  /** Whether the columns a foreign key points at are unique before an operation. */
  private hasKey(at: number, ref: Reference): boolean {
    const table: TableIR | undefined = this.schemas[at]?.tables[ref.key.refTable];
    const wanted: string = uniqueId(ref.key.refColumns);
    return table !== undefined && keysOf(table).some((key) => uniqueId(key) === wanted);
  }

  /**
   * Whether both sides of a foreign key can be compared at some point.
   *
   * @param key The foreign key.
   * @param holder The operation on the table that holds it.
   * @param after The operation that has just run, in the order of the file.
   */
  private fits(key: ForeignKeyIR, holder: number, after: number): boolean {
    const schema = this.schemas[after + 1] as SchemaIR;
    const mine: TableIR | undefined =
      schema.tables[ownerName(this.operations[holder] as Operation)];
    const other: TableIR | undefined = schema.tables[key.refTable];
    if (!mine || !other) return true;
    return key.columns.every(
      (name, i) =>
        family(mine.columns[name]?.type) ===
        family(other.columns[key.refColumns[i] ?? ""]?.type),
    );
  }
}

/** Order operations by the rules, taking the first one written that can run. */
function sorted(operations: readonly Operation[], schema: SchemaIR): Operation[] | null {
  const plan = new Plan(operations, schema);
  const left: Set<number> = new Set(operations.keys());
  const result: Operation[] = [];
  while (left.size > 0) {
    const next: number | undefined = [...left].find((at) =>
      [...left].every((other) => other === at || !plan.precedes(other, at)),
    );
    if (next === undefined) return null;
    left.delete(next);
    result.push(operations[next] as Operation);
  }
  return result;
}

/**
 * Take the foreign key of a changed column out into operations of its own.
 *
 * A column that goes from one parent to another drops a foreign key and adds one, and
 * the key of a parent may have to change in between.
 */
function splitReferences(op: Operation): Operation[] {
  if (op.kind !== "alter_column") return [op];
  if (canonical(op.from.references) === canonical(op.to.references)) return [op];
  const bare = (col: ColumnIR): ColumnIR => ({ ...col, references: null });
  const steps: [ColumnIR, ColumnIR][] = [
    [op.from, bare(op.from)],
    [bare(op.from), bare(op.to)],
    [bare(op.to), op.to],
  ];
  return steps
    .filter(([from, to]) => canonical(from) !== canonical(to))
    .map(([from, to]) => ({ ...op, from, to }));
}

/** Order the operations between two pieces of SQL. */
function orderGroup(group: readonly Operation[], schema: SchemaIR): Operation[] {
  return (
    sorted(group, schema) ?? sorted(group.flatMap(splitReferences), schema) ?? [...group]
  );
}

/**
 * Put the operations of a migration in an order that can run.
 *
 * @param operations The operations as the file has them.
 * @param schema The schema before the first.
 * @returns The same operations. When they are in an order that works, in that one.
 */
export function orderOperations(
  operations: readonly Operation[],
  schema: SchemaIR,
): Operation[] {
  const result: Operation[] = [];
  let group: Operation[] = [];
  let before: SchemaIR = schema;
  const flush = (): void => {
    result.push(...orderGroup(group, before));
    before = group.reduce(applyOperation, before);
    group = [];
  };
  for (const op of operations) {
    if (op.kind === "execute") {
      flush();
      result.push(op);
    } else {
      group.push(op);
    }
  }
  flush();
  return result;
}
