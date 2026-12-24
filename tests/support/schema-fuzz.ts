/**
 * Random schemas, random changes to them, and rows that must survive.
 *
 * A generated schema is valid on both databases and every change is one a migration
 * can make with the rows there: a value that fits every type a column may turn into,
 * a new `NOT NULL` column that has a default. So whatever fails is the migration.
 */
import {
  type Column,
  type FkAction,
  Model,
  type ModelClass,
  type TableConstraint,
  check,
  column,
  foreignKey,
  index,
  sql,
  unique,
} from "../../src/index.js";
import type { RenameCandidate } from "../../src/migrations/index.js";

// biome-ignore lint/suspicious/noExplicitAny: a column of any type.
type AnyColumn = Column<any, any>;

/** A small seeded generator (mulberry32), so a failure can be run again. */
export class Random {
  constructor(private state: number) {}

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)] as T;
  }

  shuffle<T>(items: readonly T[]): T[] {
    return items
      .map((item): [number, T] => [this.next(), item])
      .sort(([a], [b]) => a - b)
      .map(([, item]) => item);
  }
}

/** The types whose values turn into each other: `1` is `'1'` is `1.00`. */
const CONVERTIBLE = [
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "double",
  "varchar",
  "varchar long",
  "text",
  "enum",
] as const;

/** The types that stay what they are. */
const FIXED = ["boolean", "timestamp", "datetime", "date", "json", "uuid"] as const;

/** The types only PostgreSQL has. */
const ARRAYS = ["text array", "enum array"] as const;

type TypeName =
  | (typeof CONVERTIBLE)[number]
  | (typeof FIXED)[number]
  | (typeof ARRAYS)[number];

/** One column, as the generator sees it. */
interface ColumnSpec {
  readonly type: TypeName;
  readonly values: readonly string[];
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly unique: boolean;
  readonly identity: boolean;
  readonly references: ReferenceSpec | null;
}

interface ReferenceSpec {
  readonly table: string;
  readonly column: string;
  readonly onDelete: FkAction | undefined;
  readonly onUpdate: FkAction | undefined;
}

/** A constraint or index over some columns. */
interface ExtraSpec {
  readonly kind: "unique" | "index" | "check";
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly partial: boolean;
}

interface CompositeKeySpec {
  readonly columns: readonly string[];
  readonly table: string;
  readonly refColumns: readonly string[];
  readonly onDelete: FkAction | undefined;
}

interface TableSpec {
  readonly columns: Readonly<Record<string, ColumnSpec>>;
  readonly primaryKey: readonly string[];
  readonly extras: readonly ExtraSpec[];
  readonly foreignKeys: readonly CompositeKeySpec[];
}

/** A whole schema, by table name. */
export type SchemaSpec = Readonly<Record<string, TableSpec>>;

const ACTIONS: readonly (FkAction | undefined)[] = [
  "cascade",
  "restrict",
  "set null",
  "no action",
  undefined,
];
const NAMES: readonly string[] = ["colA", "b", "c c", "select", "e_f", 'q"q'];
const ENUM_EXTRA: readonly string[] = ["3", "it's", "5"];
const NUMERIC: ReadonlySet<TypeName> = new Set([
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "double",
]);
const INTEGERS: ReadonlySet<TypeName> = new Set(["smallint", "integer", "bigint"]);

const isConvertible = (type: TypeName): boolean =>
  (CONVERTIBLE as readonly TypeName[]).includes(type);

/** Generates schemas for one dialect. */
export class SchemaGenerator {
  constructor(
    private readonly random: Random,
    private readonly dialect: "sqlite" | "postgresql",
  ) {}

  /** The values of an enum: always the ones rows use, plus some around them. */
  private enumValues(): string[] {
    const extra: string[] = ENUM_EXTRA.filter(() => this.random.chance(0.4));
    return this.random.chance(0.7)
      ? ["1", "2", ...extra]
      : this.random.shuffle(["1", "2", ...extra]);
  }

  private column(existingRows: boolean): ColumnSpec {
    const fixed: readonly TypeName[] =
      this.dialect === "postgresql" ? [...FIXED, ...ARRAYS] : FIXED;
    const type: TypeName = this.random.pick(
      this.random.chance(0.75) ? CONVERTIBLE : fixed,
    );
    const hasDefault: boolean = this.random.chance(0.4);
    const notNull: boolean = this.random.chance(0.5) && (hasDefault || !existingRows);
    return {
      type,
      values: this.enumValues(),
      notNull,
      hasDefault,
      unique: isConvertible(type) && !hasDefault && this.random.chance(0.15),
      identity:
        this.dialect === "postgresql" &&
        INTEGERS.has(type) &&
        notNull &&
        !hasDefault &&
        !existingRows &&
        this.random.chance(0.2),
      references: null,
    };
  }

  private table(): TableSpec {
    const columns: Record<string, ColumnSpec> = {};
    const key: ColumnSpec = {
      ...this.column(false),
      type: this.random.pick(["integer", "integer", "bigint", "text", "varchar"]),
      notNull: true,
      hasDefault: false,
      unique: false,
      identity: false,
    };
    columns.id = key;
    for (const name of this.random.shuffle(NAMES).slice(0, 2 + this.random.next() * 4)) {
      columns[name] = this.column(false);
    }
    const second: string | undefined = Object.keys(columns).find(
      (name) => name !== "id" && isConvertible((columns[name] as ColumnSpec).type),
    );
    const primaryKey: string[] =
      second && this.random.chance(0.2)
        ? ["id", second]
        : this.random.chance(0.05)
          ? []
          : ["id"];
    const table: TableSpec = { columns, primaryKey, extras: [], foreignKeys: [] };
    return { ...table, extras: this.extras(table) };
  }

  private extras(table: TableSpec): ExtraSpec[] {
    const usable: string[] = this.random.shuffle(
      Object.keys(table.columns).filter((name) =>
        isConvertible((table.columns[name] as ColumnSpec).type),
      ),
    );
    const extras: ExtraSpec[] = [];
    for (const kind of ["unique", "index", "check"] as const) {
      if (usable.length === 0 || !this.random.chance(0.45)) continue;
      const count: number = kind !== "check" && this.random.chance(0.4) ? 2 : 1;
      extras.push({
        kind,
        columns: this.random.shuffle(usable).slice(0, count),
        unique: this.random.chance(0.3),
        partial: this.random.chance(0.3),
      });
    }
    return extras;
  }

  /** Generate a schema. */
  schema(): SchemaSpec {
    const schema: Record<string, TableSpec> = {};
    const count: number = 1 + Math.floor(this.random.next() * 3);
    for (let at = 0; at < count; at += 1) schema[`t${at}`] = this.table();
    return this.connect(schema, 0.6);
  }

  /** Point some columns at a key of some table, cycles and self references included. */
  private connect(schema: SchemaSpec, probability: number): SchemaSpec {
    const out: Record<string, TableSpec> = { ...schema };
    for (const name of Object.keys(out)) {
      if (!this.random.chance(probability)) continue;
      const target: string = this.random.pick(Object.keys(out));
      const parent = out[target] as TableSpec;
      const table = out[name] as TableSpec;
      const onDelete = this.random.pick(ACTIONS);
      if (parent.primaryKey.length === 2) {
        const columns: string[] = ["ref_1", "ref_2"];
        if (columns.some((column) => table.columns[column])) continue;
        out[name] = {
          ...table,
          columns: {
            ...table.columns,
            ref_1: this.reference(parent, parent.primaryKey[0] as string, null),
            ref_2: this.reference(parent, parent.primaryKey[1] as string, null),
          },
          foreignKeys: [
            ...table.foreignKeys,
            { columns, table: target, refColumns: parent.primaryKey, onDelete },
          ],
        };
        continue;
      }
      const keys: string[] = Object.keys(parent.columns).filter((column) =>
        isKey(parent, column),
      );
      if (keys.length === 0 || table.columns.ref) continue;
      const column: string = this.random.pick(keys);
      out[name] = {
        ...table,
        columns: {
          ...table.columns,
          ref: this.reference(parent, column, {
            table: target,
            column,
            onDelete,
            onUpdate: this.random.chance(0.3) ? this.random.pick(ACTIONS) : undefined,
          }),
        },
      };
    }
    return settle(out);
  }

  private reference(
    parent: TableSpec,
    column: string,
    references: ReferenceSpec | null,
  ): ColumnSpec {
    return {
      ...(parent.columns[column] as ColumnSpec),
      notNull: false,
      hasDefault: false,
      unique: this.random.chance(0.1),
      identity: false,
      references,
    };
  }

  /** Whether a change has something to change in a column. */
  private applies(what: string, spec: ColumnSpec): boolean {
    switch (what) {
      case "change enum":
        return spec.type === "enum" && !spec.references;
      case "toggle identity":
        return INTEGERS.has(spec.type) && !spec.hasDefault && !spec.references;
      case "change reference":
        return spec.references !== null;
      default:
        return true;
    }
  }

  /**
   * Choose the column a change is about.
   *
   * Few columns are an enum or a reference. Drawn among all of them, a change of the
   * action of a foreign key came up once in a thousand pairs.
   */
  private pickColumn(schema: SchemaSpec, what: string): readonly [string, string] {
    const all: (readonly [string, string, ColumnSpec])[] = Object.entries(schema).flatMap(
      ([name, { columns }]) =>
        Object.entries(columns).map(([column, spec]) => [name, column, spec] as const),
    );
    const fitting = all.filter(([, , spec]) => this.applies(what, spec));
    const [name, column] = this.random.pick(fitting.length > 0 ? fitting : all);
    return [name, column];
  }

  /** Change one thing. Returns the new schema, and the rename when it was one. */
  private change(schema: SchemaSpec): [SchemaSpec, RenameCandidate | null, string] {
    const what: string = this.random.pick([
      "add column",
      "drop column",
      "change type",
      "change type",
      "change enum",
      "toggle null",
      "toggle default",
      "toggle unique",
      "toggle identity",
      "change key",
      "change extras",
      "change extras",
      "change reference",
      "add references",
      "add table",
      "drop table",
      "rename column",
      "rename table",
    ]);
    const [name, column] = this.pickColumn(schema, what);
    const table = schema[name] as TableSpec;
    const spec = table.columns[column] as ColumnSpec;
    const withTable = (next: TableSpec): SchemaSpec => ({ ...schema, [name]: next });
    const withColumn = (next: ColumnSpec): SchemaSpec =>
      withTable({ ...table, columns: { ...table.columns, [column]: next } });
    const label = `${what} ${name}.${column}`;
    const same: [SchemaSpec, null, string] = [schema, null, "nothing"];
    switch (what) {
      case "add column": {
        const fresh = `n${Math.floor(this.random.next() * 90)}`;
        if (table.columns[fresh]) return same;
        const added: ColumnSpec = this.column(true);
        return [
          withTable({ ...table, columns: { ...table.columns, [fresh]: added } }),
          null,
          `add column ${name}.${fresh}`,
        ];
      }
      case "drop column": {
        if (Object.keys(table.columns).length < 2) return same;
        const { [column]: _gone, ...columns } = table.columns;
        return [withTable({ ...table, columns }), null, label];
      }
      case "change type": {
        if (!isConvertible(spec.type) || spec.references) return same;
        const type: TypeName = this.random.pick(CONVERTIBLE);
        return [withColumn({ ...spec, type, identity: false }), null, `${label} ${type}`];
      }
      case "change enum":
        return this.applies(what, spec)
          ? [withColumn({ ...spec, values: this.enumValues() }), null, label]
          : same;
      case "toggle null":
        return [withColumn({ ...spec, notNull: !spec.notNull }), null, label];
      case "toggle default":
        return [
          withColumn({ ...spec, hasDefault: !spec.hasDefault, identity: false }),
          null,
          label,
        ];
      case "toggle unique":
        return isConvertible(spec.type)
          ? [withColumn({ ...spec, unique: !spec.unique }), null, label]
          : same;
      case "toggle identity":
        return this.dialect === "postgresql" && this.applies(what, spec)
          ? [
              withColumn({ ...spec, notNull: true, identity: !spec.identity }),
              null,
              label,
            ]
          : same;
      case "change key": {
        if (!isConvertible(spec.type)) return same;
        const primaryKey: string[] = table.primaryKey.includes(column)
          ? table.primaryKey.filter((member) => member !== column)
          : this.random.chance(0.5)
            ? [column]
            : [...table.primaryKey, column].slice(-2);
        return [withTable({ ...table, primaryKey }), null, `${label} ${primaryKey}`];
      }
      case "change extras":
        return [withTable({ ...table, extras: this.extras(table) }), null, label];
      case "change reference":
        return spec.references
          ? [
              withColumn({
                ...spec,
                references: this.random.chance(0.4)
                  ? null
                  : {
                      ...spec.references,
                      [this.random.chance(0.6) ? "onDelete" : "onUpdate"]:
                        this.random.pick(ACTIONS),
                    },
              }),
              null,
              label,
            ]
          : same;
      case "add references":
        return [this.connect(schema, 0.5), null, what];
      case "add table": {
        const fresh = `x${Math.floor(this.random.next() * 9)}`;
        if (schema[fresh]) return same;
        return [
          this.connect({ ...schema, [fresh]: this.table() }, 0.4),
          null,
          `add table ${fresh}`,
        ];
      }
      case "drop table": {
        if (Object.keys(schema).length < 2) return same;
        const { [name]: _gone, ...rest } = schema;
        return [rest, null, label];
      }
      case "rename column": {
        const to = `r${Math.floor(this.random.next() * 90)}`;
        if (table.columns[to] || column.startsWith("r")) return same;
        return [
          renameColumn(schema, name, column, to),
          { kind: "column", table: name, from: column, to },
          `${label} → ${to}`,
        ];
      }
      default: {
        const to = `z${Math.floor(this.random.next() * 9)}`;
        if (schema[to] || name.startsWith("z")) return same;
        return [
          renameTable(schema, name, to),
          { kind: "table", from: name, to },
          `rename table ${name} → ${to}`,
        ];
      }
    }
  }

  /**
   * Change a schema a few times.
   *
   * Renames come first and touch a name once, because that is what telling a tool
   * about them means: these are the new names, now see what else changed.
   *
   * @returns The new schema, the renames, and what was done, for the report.
   */
  mutate(schema: SchemaSpec): {
    readonly schema: SchemaSpec;
    readonly renames: readonly RenameCandidate[];
    readonly log: readonly string[];
  } {
    let next: SchemaSpec = schema;
    const renames: RenameCandidate[] = [];
    const log: string[] = [];
    const count: number = 1 + Math.floor(this.random.next() * 5);
    let mayRename = true;
    for (let at = 0; at < count; at += 1) {
      const [changed, rename, what] = this.change(next);
      if (rename && !mayRename) continue;
      if (!rename) mayRename = false;
      if (rename) renames.push(rename);
      next = settle(changed);
      log.push(what);
    }
    const surviving: RenameCandidate[] = renames.filter((rename) =>
      rename.kind === "table"
        ? next[rename.to] !== undefined
        : next[rename.table]?.columns[rename.to] !== undefined,
    );
    return { schema: next, renames: surviving, log };
  }
}

/** Whether a column alone identifies a row. */
function isKey(table: TableSpec, column: string): boolean {
  return (
    (table.primaryKey.length === 1 && table.primaryKey[0] === column) ||
    table.columns[column]?.unique === true
  );
}

/** Follow the name of a renamed column everywhere. */
function renameColumn(
  schema: SchemaSpec,
  table: string,
  from: string,
  to: string,
): SchemaSpec {
  const rename = (name: string): string => (name === from ? to : name);
  const out: Record<string, TableSpec> = {};
  for (const [name, spec] of Object.entries(schema)) {
    const own: boolean = name === table;
    const columns: Record<string, ColumnSpec> = {};
    for (const [key, col] of Object.entries(spec.columns)) {
      columns[own ? rename(key) : key] =
        col.references?.table === table
          ? {
              ...col,
              references: { ...col.references, column: rename(col.references.column) },
            }
          : col;
    }
    out[name] = {
      columns,
      primaryKey: own ? spec.primaryKey.map(rename) : spec.primaryKey,
      extras: own
        ? spec.extras.map((ex) => ({ ...ex, columns: ex.columns.map(rename) }))
        : spec.extras,
      foreignKeys: spec.foreignKeys.map((fk) => ({
        ...fk,
        columns: own ? fk.columns.map(rename) : fk.columns,
        refColumns: fk.table === table ? fk.refColumns.map(rename) : fk.refColumns,
      })),
    };
  }
  return out;
}

/** Follow the name of a renamed table everywhere. */
function renameTable(schema: SchemaSpec, from: string, to: string): SchemaSpec {
  const rename = (name: string): string => (name === from ? to : name);
  const out: Record<string, TableSpec> = {};
  for (const [name, spec] of Object.entries(schema)) {
    const columns: Record<string, ColumnSpec> = {};
    for (const [key, col] of Object.entries(spec.columns)) {
      columns[key] = col.references
        ? {
            ...col,
            references: { ...col.references, table: rename(col.references.table) },
          }
        : col;
    }
    out[rename(name)] = {
      ...spec,
      columns,
      foreignKeys: spec.foreignKeys.map((fk) => ({ ...fk, table: rename(fk.table) })),
    };
  }
  return out;
}

/** Bring one table back to something a database accepts. */
function settleTable(schema: SchemaSpec, name: string): TableSpec {
  const table = schema[name] as TableSpec;
  const primaryKey: string[] = table.primaryKey.filter((key) => table.columns[key]);
  const foreignKeys: CompositeKeySpec[] = table.foreignKeys.filter((fk) => {
    const parent: TableSpec | undefined = schema[fk.table];
    return (
      parent !== undefined &&
      fk.columns.every((column) => table.columns[column]) &&
      parent.primaryKey.length === fk.refColumns.length &&
      fk.refColumns.every((column) => parent.primaryKey.includes(column))
    );
  });
  const columns: Record<string, ColumnSpec> = {};
  for (const [key, spec] of Object.entries(table.columns)) {
    const compositeParents: ColumnSpec[] = foreignKeys.flatMap((fk) => {
      const at: number = fk.columns.indexOf(key);
      const parent: ColumnSpec | undefined =
        schema[fk.table]?.columns[fk.refColumns[at] as string];
      return at >= 0 && parent ? [parent] : [];
    });
    const parentTable: TableSpec | undefined = schema[spec.references?.table ?? ""];
    const references: ReferenceSpec | null =
      spec.references &&
      parentTable &&
      isKey(parentTable, spec.references.column) &&
      compositeParents.length === 0
        ? spec.references
        : null;
    const parent: ColumnSpec | undefined = references
      ? parentTable?.columns[references.column]
      : compositeParents[0];
    const inKey: boolean = primaryKey.includes(key);
    const follows: Partial<ColumnSpec> = parent
      ? { type: parent.type, values: parent.values, identity: false }
      : {};
    const settled: ColumnSpec = { ...spec, ...follows, references };
    columns[key] = {
      ...settled,
      notNull: settled.notNull || inKey || settled.identity,
      hasDefault: settled.hasDefault && !settled.identity,
      identity: settled.identity && INTEGERS.has(settled.type),
    };
  }
  const extras: ExtraSpec[] = table.extras.filter((extra) =>
    extra.columns.every((column) => {
      const spec: ColumnSpec | undefined = columns[column];
      return spec !== undefined && isConvertible(spec.type);
    }),
  );
  return { columns, primaryKey, extras, foreignKeys };
}

/** Settle every table until nothing moves: a type travels along the references. */
function settle(schema: SchemaSpec): SchemaSpec {
  let current: SchemaSpec = schema;
  for (let round = 0; round < 12; round += 1) {
    const next: Record<string, TableSpec> = {};
    for (const name of Object.keys(current)) next[name] = settleTable(current, name);
    const typed: SchemaSpec = withoutEnumReferences(next);
    if (JSON.stringify(typed) === JSON.stringify(current)) return current;
    current = typed;
  }
  throw new Error("the generated schema does not settle");
}

/**
 * PostgreSQL gives every enum column a type of its own, and two of them cannot be
 * compared, so no foreign key joins them.
 */
function withoutEnumReferences(schema: Record<string, TableSpec>): SchemaSpec {
  const out: Record<string, TableSpec> = {};
  for (const [name, table] of Object.entries(schema)) {
    const isEnum = (column: string): boolean => table.columns[column]?.type === "enum";
    const columns: Record<string, ColumnSpec> = {};
    for (const [key, col] of Object.entries(table.columns)) {
      columns[key] = isEnum(key) ? { ...col, references: null } : col;
    }
    out[name] = {
      ...table,
      columns,
      foreignKeys: table.foreignKeys.filter((fk) => !fk.columns.some(isEnum)),
    };
  }
  return out;
}

/** Build the column a spec describes. */
function buildColumn(spec: ColumnSpec, inKey: boolean): AnyColumn {
  const builders: Readonly<Record<TypeName, () => [AnyColumn, unknown]>> = {
    smallint: () => [column.smallInteger(), 1],
    integer: () => [column.integer(), 1],
    bigint: () => [column.bigInteger(), 1n],
    numeric: () => [column.numeric(12, 2), "1.5"],
    double: () => [column.double(), 1.5],
    varchar: () => [column.varchar(20), "it's"],
    "varchar long": () => [column.varchar(40), 'a"b'],
    text: () => [column.text(), ""],
    enum: () => [column.enum(...spec.values), "2"],
    boolean: () => [column.boolean(), true],
    timestamp: () => [column.timestamp({ timezone: true }), sql.now()],
    datetime: () => [column.datetime(), new Date("2026-01-02T03:04:05.000Z")],
    date: () => [column.date(), sql.currentDate()],
    json: () => [column.json(), { a: [1, "it's"] }],
    "text array": () => [column.array(column.text()), ["a", "it's"]],
    "enum array": () => [column.array(column.enum("a", "b")), []],
    uuid: () => [column.uuid(), "00000000-0000-4000-8000-000000000000"],
  };
  const [bare, value] = builders[spec.type]();
  let built: AnyColumn = bare;
  if (spec.identity) built = built.identity({ always: true });
  if (spec.hasDefault) built = built.default(value);
  if (spec.unique) built = built.unique();
  if (spec.references) {
    const { table, column: parent, onDelete, onUpdate } = spec.references;
    built = built.references(`${table}.${parent}`, {
      ...(onDelete ? { onDelete } : {}),
      ...(onUpdate ? { onUpdate } : {}),
    });
  }
  if (inKey) return built.primaryKey();
  return spec.notNull ? built.notNull() : built;
}

/** Build the constraint or index a spec describes. */
function buildExtra(extra: ExtraSpec, table: TableSpec): TableConstraint {
  const [first] = extra.columns as [string];
  const numeric: boolean = NUMERIC.has((table.columns[first] as ColumnSpec).type);
  const holds: Record<string, unknown> = {
    [first]: numeric ? { gte: 0 } : { in: ["1", "2"] },
  };
  switch (extra.kind) {
    case "unique":
      return unique(...extra.columns);
    case "check":
      return check(holds, { name: `ck_${numeric ? "n" : "t"}` });
    case "index":
      return index(extra.columns, {
        unique: extra.unique,
        ...(extra.partial ? { where: holds } : {}),
      });
  }
}

/** Turn a schema into model classes. */
export function modelsOf(schema: SchemaSpec): ModelClass[] {
  return Object.entries(schema).map(([name, table]) => {
    class Generated extends Model {
      static override tablename = name;
      static override tableArgs = (): TableConstraint[] => [
        ...table.extras.map((extra) => buildExtra(extra, table)),
        ...table.foreignKeys.map((fk) =>
          foreignKey(
            [...fk.columns],
            fk.table,
            [...fk.refColumns],
            fk.onDelete ? { onDelete: fk.onDelete } : {},
          ),
        ),
      ];
      constructor() {
        super();
        for (const [key, spec] of Object.entries(table.columns)) {
          Object.assign(this, {
            [key]: buildColumn(spec, table.primaryKey.includes(key)),
          });
        }
      }
    }
    return Generated as unknown as ModelClass;
  });
}

/** What a column holds in row `n`, for the types that have a value for every row. */
function cellOf(type: TypeName, row: number): unknown {
  switch (type) {
    case "text array":
    case "enum array":
      return "{a}";
    case "boolean":
      return row === 1;
    case "timestamp":
    case "datetime":
      return "2026-01-02 03:04:05";
    case "date":
      return "2026-01-02";
    case "json":
      return '{"a": 1}';
    case "uuid":
      return `00000000-0000-4000-8000-00000000000${row}`;
    default:
      return NUMERIC.has(type) ? row : String(row);
  }
}

/** The statements that put two rows in every table. */
export function rowsOf(schema: SchemaSpec, dialect: "sqlite" | "postgresql"): string[] {
  const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
  return Object.entries(schema).flatMap(([name, table]) => {
    const columns: string[] = Object.keys(table.columns);
    const literal = (value: unknown): string => {
      if (typeof value === "boolean") {
        return dialect === "sqlite" ? String(Number(value)) : String(value);
      }
      return typeof value === "number" ? String(value) : `'${value}'`;
    };
    return [1, 2].map((row) => {
      const values: string[] = columns.map((key) =>
        literal(cellOf((table.columns[key] as ColumnSpec).type, row)),
      );
      const overriding: string =
        dialect === "postgresql" ? "OVERRIDING SYSTEM VALUE " : "";
      return `INSERT INTO ${quote(name)} (${columns.map(quote).join(", ")}) ${overriding}VALUES (${values.join(", ")})`;
    });
  });
}

/** The types a fraction may sit in, and the ones that keep its text. */
const FRACTIONAL: ReadonlySet<TypeName> = new Set(["numeric", "double"]);
const TEXTUAL: ReadonlySet<TypeName> = new Set([
  "varchar",
  "varchar long",
  "text",
  "enum",
]);

/**
 * Whether the rows of one schema can be the rows of another.
 *
 * Some changes no database makes with rows there: a required column that comes with
 * no value, a new column that is the same in every row and has to be unique, a
 * `1.00` that has to be one of an enum's values. Those are tried on empty tables.
 *
 * @param from The schema the rows are in.
 * @param to The schema they move to.
 * @param originalTable The name a table of `to` has in `from`.
 * @param originalColumn The name a column of `to` has in `from`.
 * @returns Whether the rows fit.
 */
export function rowsFit(
  from: SchemaSpec,
  to: SchemaSpec,
  originalTable: (table: string) => string,
  originalColumn: (table: string, column: string) => string,
): boolean {
  const isNew = (table: string, column: string): boolean => {
    const before: TableSpec | undefined = from[originalTable(table)];
    return before !== undefined && !before.columns[originalColumn(table, column)];
  };
  return Object.entries(to).every(([name, table]) => {
    const before: TableSpec | undefined = from[originalTable(name)];
    if (!before) return true;
    const covered: Set<string> = new Set([
      ...table.primaryKey,
      ...table.extras.flatMap((extra) => extra.columns),
      ...table.foreignKeys.flatMap((fk) => fk.columns),
    ]);
    const parents: [string, string][] = [
      ...Object.values(table.columns).flatMap(({ references }): [string, string][] =>
        references ? [[references.table, references.column]] : [],
      ),
      ...table.foreignKeys.flatMap((fk) =>
        fk.refColumns.map((column): [string, string] => [fk.table, column]),
      ),
    ];
    if (parents.some(([parent, column]) => isNew(parent, column))) return false;
    if (parents.some(([parent]) => !from[originalTable(parent)])) return false;
    return Object.entries(table.columns).every(([key, spec]) => {
      const old: ColumnSpec | undefined = before.columns[originalColumn(name, key)];
      if (old) return !(FRACTIONAL.has(old.type) && TEXTUAL.has(spec.type));
      if (spec.notNull && !spec.hasDefault) return false;
      return !(spec.hasDefault && (covered.has(key) || spec.unique || spec.references));
    });
  });
}

/** The columns two schemas share under any name, whose values must not change. */
export function sharedColumns(
  from: SchemaSpec,
  to: SchemaSpec,
  originalTable: (table: string) => string,
  originalColumn: (table: string, column: string) => string,
): { readonly from: [string, string]; readonly to: [string, string] }[] {
  return Object.entries(to).flatMap(([name, table]) =>
    Object.keys(table.columns).flatMap((key) => {
      const source: [string, string] = [originalTable(name), originalColumn(name, key)];
      return from[source[0]]?.columns[source[1]]?.type === table.columns[key]?.type
        ? [{ from: source, to: [name, key] as [string, string] }]
        : [];
    }),
  );
}
