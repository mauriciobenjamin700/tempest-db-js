/**
 * tempest-db-js — Phase 6: the schema differ.
 *
 * Compares two `SchemaIR`s (current vs target) and emits the typed `Operation[]`
 * that turns one into the other. Purely structural — no SQL, no DB.
 *
 * The operations come out in an order a database accepts, in both directions: the
 * inverse of the list, read backwards, has to work as well. Every operation is
 * applied to a running copy of the schema as it is emitted, so each one describes
 * the state it will really find.
 */

import type { ColumnType } from "../index.js";
import type { Dialect } from "../url.js";
import { canonical } from "./canonical.js";
import { dayOf } from "./ddl-common.js";
import {
  type ForeignKeyEdge,
  creationOrder,
  edgeId,
  foreignKeysOf,
  pointsAtStableKey,
  sameColumns,
} from "./foreign-keys.js";
import {
  type ColumnIR,
  type ForeignKeyIR,
  type IndexIR,
  type NamedConstraint,
  type SchemaIR,
  type TableIR,
  columnsInCondition,
} from "./ir.js";
import { withoutRepeatedKeys } from "./keys.js";
import type { Operation } from "./operations.js";
import { applyOperation } from "./state.js";

/** What the differ needs to know beyond the two schemas. */
export interface DiffOptions {
  /**
   * The database the operations are for. SQLite changes most things by rebuilding
   * the table, so there a table gets one `recreate_table` instead of a list of
   * operations SQLite has no statement for.
   */
  readonly dialect?: Dialect | undefined;
}

/** Collects operations and keeps the schema they lead to. */
class Plan {
  readonly operations: Operation[] = [];

  constructor(public schema: SchemaIR) {}

  emit(op: Operation): void {
    this.operations.push(op);
    this.schema = applyOperation(this.schema, op);
  }

  table(name: string): TableIR {
    return this.schema.tables[name] as TableIR;
  }

  /** Change one column to `to`, unless it already is that. */
  alter(table: string, to: ColumnIR): void {
    const from = this.table(table).columns[to.name] as ColumnIR;
    if (canonical(from) === canonical(to)) return;
    this.emit({ kind: "alter_column", table, name: to.name, from, to });
  }
}

/** The constraints and indexes of a table that are neither columns nor keys. */
type Extra =
  | { readonly kind: "constraint"; readonly named: NamedConstraint }
  | { readonly kind: "index"; readonly index: IndexIR };

/** The unique constraints, checks and indexes of a table, by kind and name. */
function extrasOf(table: TableIR): Map<string, Extra> {
  const extras: [string, Extra][] = [
    ...table.uniqueConstraints.map((constraint): [string, Extra] => [
      `unique:${constraint.name}`,
      { kind: "constraint", named: { type: "unique", constraint } },
    ]),
    ...table.checks.map((constraint): [string, Extra] => [
      `check:${constraint.name}`,
      { kind: "constraint", named: { type: "check", constraint } },
    ]),
    ...table.indexes.map((index): [string, Extra] => [
      `index:${index.name}`,
      { kind: "index", index },
    ]),
  ];
  return new Map(extras);
}

/** The columns a predicate of this constraint or index reads. */
function predicateColumns(extra: Extra): Set<string> {
  if (extra.kind === "index") {
    return extra.index.where ? columnsInCondition(extra.index.where) : new Set();
  }
  return extra.named.type === "check"
    ? columnsInCondition(extra.named.constraint.expression)
    : new Set();
}

/** The operation that adds or removes a constraint or index. */
function changeExtra(table: string, extra: Extra, add: boolean): Operation {
  if (extra.kind === "index") {
    return { kind: add ? "create_index" : "drop_index", table, index: extra.index };
  }
  return {
    kind: add ? "add_constraint" : "drop_constraint",
    table,
    constraint: extra.named,
  };
}

/** The names of the columns whose type is different on the two sides. */
function retypedColumns(current: TableIR, target: TableIR): Set<string> {
  const typeOf = (table: TableIR, name: string): ColumnType | undefined =>
    table.columns[name]?.type;
  return new Set(
    Object.keys(target.columns).filter(
      (name) =>
        current.columns[name] !== undefined &&
        canonical(typeOf(current, name)) !== canonical(typeOf(target, name)),
    ),
  );
}

/**
 * Add or remove one foreign key, in the form it was declared.
 *
 * @param plan The plan so far.
 * @param edge The foreign key.
 * @param target The schema that has it, or `null` to remove it.
 */
function changeForeignKey(
  plan: Plan,
  edge: ForeignKeyEdge,
  target: SchemaIR | null,
): void {
  if (edge.column === null) {
    plan.emit({
      kind: target ? "add_constraint" : "drop_constraint",
      table: edge.table,
      constraint: { type: "foreignKey", constraint: edge.key },
    });
    return;
  }
  const col = plan.table(edge.table).columns[edge.column] as ColumnIR;
  const references = target?.tables[edge.table]?.columns[edge.column]?.references ?? null;
  plan.alter(edge.table, { ...col, references });
}

/** Which foreign keys leave before anything else, and which come last. */
interface ForeignKeyPlan {
  readonly dropped: readonly ForeignKeyEdge[];
  readonly added: readonly ForeignKeyEdge[];
}

/**
 * Decide which foreign keys cannot be created or dropped along with their table.
 *
 * One stays out of the way when it changes, when a column on either side changes
 * type, when the key it points at is replaced, and when it closes a cycle between
 * tables that are created or dropped together.
 */
function planForeignKeys(current: SchemaIR, target: SchemaIR): ForeignKeyPlan {
  const edgesOf = (schema: SchemaIR): ForeignKeyEdge[] =>
    Object.values(schema.tables).flatMap(foreignKeysOf);
  const idsOf = (edges: readonly ForeignKeyEdge[]): Set<string> =>
    new Set(edges.map(edgeId));
  const only = (schema: SchemaIR, other: SchemaIR): TableIR[] =>
    Object.values(schema.tables).filter((table) => !other.tables[table.name]);
  const cyclicDrops: Set<string> = idsOf(creationOrder(only(current, target)).cyclic);
  const cyclicCreates: Set<string> = idsOf(creationOrder(only(target, current)).cyclic);
  const before: Set<string> = idsOf(edgesOf(current));
  const after: Set<string> = idsOf(edgesOf(target));

  const moves = (edge: ForeignKeyEdge): boolean => {
    const mine: TableIR | undefined = current.tables[edge.table];
    const next: TableIR | undefined = target.tables[edge.table];
    const retyped: Set<string> = mine && next ? retypedColumns(mine, next) : new Set();
    return (
      edge.key.columns.some((name) => retyped.has(name)) ||
      (current.tables[edge.key.refTable] !== undefined &&
        target.tables[edge.key.refTable] !== undefined &&
        !pointsAtStableKey(edge, current, target))
    );
  };
  const leavesWithOwner = (edge: ForeignKeyEdge, other: SchemaIR): boolean =>
    other.tables[edge.table] === undefined ||
    (edge.column !== null &&
      other.tables[edge.table]?.columns[edge.column] === undefined);

  return {
    dropped: edgesOf(current).filter((edge) =>
      leavesWithOwner(edge, target)
        ? cyclicDrops.has(edgeId(edge)) || moves(edge)
        : !after.has(edgeId(edge)) || moves(edge),
    ),
    added: edgesOf(target).filter((edge) =>
      leavesWithOwner(edge, current)
        ? cyclicCreates.has(edgeId(edge)) || moves(edge)
        : !before.has(edgeId(edge)) || moves(edge),
    ),
  };
}

/** A table without the foreign keys that are added later. */
function withoutForeignKeys(table: TableIR, later: ReadonlySet<string>): TableIR {
  const columns: Record<string, ColumnIR> = {};
  for (const [name, col] of Object.entries(table.columns)) {
    columns[name] = later.has(`${table.name}.${name}`)
      ? { ...col, references: null }
      : col;
  }
  return {
    ...table,
    columns,
    foreignKeys: table.foreignKeys.filter((fk) => !later.has(`${table.name}:${fk.name}`)),
  };
}

/** Where an edge lives, to find it again on another version of the table. */
const slotOf = (edge: ForeignKeyEdge): string =>
  edge.column === null
    ? `${edge.table}:${edge.key.name}`
    : `${edge.table}.${edge.column}`;

/**
 * Change the columns and the primary key of one table.
 *
 * The order of the columns inside the key is not a change: it follows the order the
 * model declares them in, and moving a line in a class should not rebuild a key.
 *
 * A column joins the key only once it is `NOT NULL`, and gives up `NOT NULL` only
 * after leaving it. Doing both here, instead of leaving it to the key change, is
 * what makes the way back restore the nullability.
 */
function changeColumns(plan: Plan, target: TableIR, later: ReadonlySet<string>): void {
  const name: string = target.name;
  const wanted: TableIR = withoutForeignKeys(target, later);
  const start: TableIR = plan.table(name);
  const keyChanges: boolean = !sameColumns(start.primaryKey, target.primaryKey);
  for (const col of Object.values(wanted.columns)) {
    const from: ColumnIR | undefined = plan.table(name).columns[col.name];
    if (!from) {
      const column: ColumnIR = keyChanges ? { ...col, primaryKey: false } : col;
      plan.emit({ kind: "add_column", table: name, column });
    } else {
      const heldByKey: boolean = keyChanges && from.primaryKey;
      plan.alter(name, {
        ...col,
        primaryKey: from.primaryKey,
        notNull: col.notNull || heldByKey,
      });
    }
  }
  if (keyChanges) {
    plan.emit({
      kind: "alter_primary_key",
      table: name,
      from: start.primaryKey,
      to: target.primaryKey,
    });
  }
  for (const col of Object.values(wanted.columns)) plan.alter(name, col);
  for (const col of Object.values(plan.table(name).columns)) {
    if (!wanted.columns[col.name]) {
      plan.emit({ kind: "drop_column", table: name, column: col });
    }
  }
}

/** Plan with one statement-sized operation per change. */
function planAlterations(current: SchemaIR, target: SchemaIR): Operation[] {
  const plan = new Plan(current);
  const { dropped, added } = planForeignKeys(current, target);
  const later: Set<string> = new Set(added.map(slotOf));
  const shared: TableIR[] = Object.values(target.tables).filter(
    (table) => current.tables[table.name],
  );
  const created: TableIR[] = Object.values(target.tables).filter(
    (table) => !current.tables[table.name],
  );
  const removed: TableIR[] = Object.values(current.tables).filter(
    (table) => !target.tables[table.name],
  );
  const names: Set<string> = new Set(
    Object.values(target.tables).flatMap((table) => [...extrasOf(table).keys()]),
  );
  for (const edge of dropped) changeForeignKey(plan, edge, null);
  for (const table of removed) {
    for (const [key, extra] of extrasOf(table)) {
      if (names.has(key) && !key.startsWith("check:")) {
        plan.emit(changeExtra(table.name, extra, false));
      }
    }
  }
  const restored: Operation[] = [];
  for (const table of shared) {
    const before: TableIR = current.tables[table.name] as TableIR;
    const retyped: Set<string> = retypedColumns(before, table);
    const now: Map<string, Extra> = extrasOf(table);
    const then: Map<string, Extra> = extrasOf(before);
    const moved = (key: string, extra: Extra): boolean =>
      canonical(then.get(key)) !== canonical(now.get(key)) ||
      [...predicateColumns(extra)].some((name) => retyped.has(name));
    for (const [key, extra] of then) {
      if (moved(key, extra)) plan.emit(changeExtra(table.name, extra, false));
    }
    for (const [key, extra] of now) {
      if (moved(key, extra)) restored.push(changeExtra(table.name, extra, true));
    }
  }
  for (const table of creationOrder(created).order) {
    plan.emit({ kind: "create_table", table: withoutForeignKeys(table, later) });
  }
  for (const table of shared) changeColumns(plan, table, later);
  for (const op of restored) plan.emit(op);
  for (const edge of added) changeForeignKey(plan, edge, target);
  for (const table of [...creationOrder(removed).order].reverse()) {
    plan.emit({ kind: "drop_table", table: plan.table(table.name) });
  }
  return plan.operations;
}

/**
 * Whether SQLite can add a column without rebuilding the table.
 *
 * It takes a constant default only, and refuses a key, a `UNIQUE`, and a `NOT NULL`
 * that would leave existing rows empty.
 *
 * @param col The new column.
 * @returns True when `ALTER TABLE ... ADD COLUMN` is enough.
 */
export function sqliteCanAddColumn(col: ColumnIR): boolean {
  const constant: boolean = col.default === null || col.default.kind === "literal";
  const empty: boolean =
    col.default === null ||
    (col.default.kind === "literal" && (col.default.value ?? null) === null);
  return (
    constant &&
    !col.primaryKey &&
    !col.unique &&
    !col.identity &&
    !(col.notNull && empty) &&
    !(col.references && !empty)
  );
}

/**
 * Whether SQLite can drop a column without rebuilding the table.
 *
 * @param table The table as it is, or `undefined` when the history does not know it.
 * @param col The column.
 * @returns True when nothing else in the table mentions the column.
 */
export function sqliteCanDropColumn(table: TableIR | undefined, col: ColumnIR): boolean {
  if (col.primaryKey || col.unique || col.references) return false;
  if (!table) return true;
  return (
    !table.primaryKey.includes(col.name) &&
    !table.foreignKeys.some((fk) => fk.columns.includes(col.name)) &&
    ![...extrasOf(table).values()].some(
      (extra) =>
        predicateColumns(extra).has(col.name) ||
        (extra.kind === "index"
          ? extra.index.columns.includes(col.name)
          : extra.named.type === "unique" &&
            extra.named.constraint.columns.includes(col.name)),
    )
  );
}

/** The changes to one table SQLite has statements for, or `null` to rebuild it. */
function sqliteAlterations(current: TableIR, target: TableIR): Operation[] | null {
  const table: string = target.name;
  const added: ColumnIR[] = Object.values(target.columns).filter(
    (col) => !current.columns[col.name],
  );
  const removed: ColumnIR[] = Object.values(current.columns).filter(
    (col) => !target.columns[col.name],
  );
  const removals: Operation[] = removed.map((column) => ({
    kind: "drop_column",
    table,
    column,
  }));
  const additions: Operation[] = added.map((column) => ({
    kind: "add_column",
    table,
    column,
  }));
  const nothingStays: boolean = removed.length === Object.keys(current.columns).length;
  const changedIndexes = (from: TableIR, other: TableIR): IndexIR[] =>
    from.indexes.filter(
      (ix) => !other.indexes.some((candidate) => canonical(candidate) === canonical(ix)),
    );
  const operations: Operation[] = [
    ...changedIndexes(current, target).map(
      (index): Operation => ({ kind: "drop_index", table, index }),
    ),
    ...(nothingStays ? [...additions, ...removals] : [...removals, ...additions]),
    ...changedIndexes(target, current).map(
      (index): Operation => ({ kind: "create_index", table, index }),
    ),
  ];
  const plan = new Plan({ tables: { [table]: current } });
  for (const op of operations) {
    const possible: boolean =
      op.kind === "drop_column"
        ? sqliteCanDropColumn(plan.table(table), op.column)
        : op.kind !== "add_column" || sqliteCanAddColumn(op.column);
    if (!possible) return null;
    plan.emit(op);
  }
  return sameTable(plan.table(table), target) ? operations : null;
}

/** Whether two tables are the same schema, whatever the order of their parts. */
export function sameTable(a: TableIR, b: TableIR): boolean {
  return tableId(a) === tableId(b);
}

/** Text that is equal for two tables with the same columns, keys and extras. */
function tableId(table: TableIR): string {
  const extras: [string, Extra][] = [...extrasOf(table)].sort(([x], [y]) =>
    x < y ? -1 : 1,
  );
  const foreignKeys: string[] = foreignKeysOf(table).map(edgeId).sort();
  const columns: Record<string, ColumnIR> = {};
  for (const [name, col] of Object.entries(table.columns)) {
    columns[name] = { ...col, references: null };
  }
  return canonical([
    table.name,
    columns,
    [...table.primaryKey].sort(),
    extras,
    foreignKeys,
  ]);
}

/** Plan with at most one rebuild per table. */
function planRebuilds(current: SchemaIR, target: SchemaIR): Operation[] {
  const missing = (schema: SchemaIR, other: SchemaIR): TableIR[] => [
    ...creationOrder(
      Object.values(schema.tables).filter((table) => !other.tables[table.name]),
    ).order,
  ];
  const plan = new Plan(current);
  const removed: TableIR[] = missing(current, target).reverse();
  const names: Set<string> = new Set(
    Object.values(target.tables).flatMap((table) => table.indexes.map((ix) => ix.name)),
  );
  for (const table of removed) {
    for (const index of table.indexes.filter((ix) => names.has(ix.name))) {
      plan.emit({ kind: "drop_index", table: table.name, index });
    }
  }
  for (const table of missing(target, current))
    plan.emit({ kind: "create_table", table });
  for (const to of Object.values(target.tables)) {
    const from: TableIR | undefined = current.tables[to.name];
    if (!from || sameTable(from, to)) continue;
    const alterations: Operation[] | null = sqliteAlterations(from, to);
    for (const op of alterations ?? [{ kind: "recreate_table" as const, from, to }]) {
      plan.emit(op);
    }
  }
  for (const table of removed) {
    plan.emit({ kind: "drop_table", table: plan.table(table.name) });
  }
  return plan.operations;
}

/**
 * Leave out an action that says what a foreign key does without one.
 *
 * @param key The foreign key, of a column or of the table.
 * @returns The key; `NO ACTION` written out is not a difference.
 */
function withoutDefaultActions<Key extends Pick<ForeignKeyIR, "onDelete" | "onUpdate">>(
  key: Key,
): Key {
  const { onDelete, onUpdate } = key;
  return {
    ...key,
    onDelete: onDelete === "no action" ? undefined : onDelete,
    onUpdate: onUpdate === "no action" ? undefined : onUpdate,
  };
}

/**
 * Bring a schema to the form the comparison works on.
 *
 * Each key once, no action spelled out that is the default one, and a day as the
 * default of a `date` column. Earlier versions kept the time a `Date` came with, which
 * such a column never stored; a file that still has it is not a change in the model.
 */
function comparable(schema: SchemaIR): SchemaIR {
  const tables: Record<string, TableIR> = {};
  for (const [name, table] of Object.entries(withoutRepeatedKeys(schema).tables)) {
    const columns: Record<string, ColumnIR> = {};
    for (const [key, col] of Object.entries(table.columns)) {
      const day: string | null =
        col.type.kind === "date" && col.default?.kind === "literal"
          ? dayOf(col.default.value)
          : null;
      columns[key] = {
        ...col,
        ...(day ? { default: { kind: "literal", value: new Date(day) } } : {}),
        references: col.references && withoutDefaultActions(col.references),
      };
    }
    const foreignKeys: ForeignKeyIR[] = table.foreignKeys.map(withoutDefaultActions);
    tables[name] = { ...table, columns, foreignKeys };
  }
  return { tables };
}

/**
 * Diff `current` → `target`, returning the operations to migrate forward.
 *
 * Foreign keys, constraints and indexes that are in the way are dropped first and
 * put back last; tables are created parents first and dropped children first, and a
 * foreign key that closes a cycle is added once both tables exist.
 *
 * @param current The current schema (e.g. from migration replay).
 * @param target The desired schema (e.g. from model reflection).
 * @param options The dialect, when the operations are for one.
 * @returns The forward operations.
 */
export function diffSchema(
  current: SchemaIR,
  target: SchemaIR,
  options: DiffOptions = {},
): Operation[] {
  const from: SchemaIR = comparable(current);
  const to: SchemaIR = comparable(target);
  return options.dialect === "sqlite"
    ? planRebuilds(from, to)
    : planAlterations(from, to);
}
