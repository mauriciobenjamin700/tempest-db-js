/**
 * What autogenerate writes: only what changed, in an order the database accepts, and
 * nothing the second time.
 */
import { describe, expect, it } from "vitest";
import {
  type Column,
  Model,
  type ModelClass,
  NodeSqliteDriver,
  type TableConstraint,
  check,
  col,
  column,
  customType,
  foreignKey,
  index,
  not,
  or,
  sql,
  unique,
  val,
} from "../src/index.js";
import {
  type Operation,
  type RenameCandidate,
  type SchemaIR,
  detectSchemaRenames,
  diffSchema,
  planMigration,
  reflectSchema,
  renderOperation,
} from "../src/migrations/index.js";
import { applyOperation } from "../src/migrations/state.js";

type Dialect = "sqlite" | "postgresql" | "mysql";
// biome-ignore lint/suspicious/noExplicitAny: a column of any type.
type Columns = Record<string, Column<any, any>>;

/** Build a model out of its parts. */
function table(
  name: string,
  columns: () => Columns,
  args: () => TableConstraint[] = () => [],
): ModelClass {
  class Generated extends Model {
    static override tablename = name;
    static override tableArgs = args;
    constructor() {
      super();
      Object.assign(this, columns());
    }
  }
  return Generated as unknown as ModelClass;
}

const schema = (...models: ModelClass[]): SchemaIR => reflectSchema(models);
const kinds = (ops: readonly Operation[]): string[] => ops.map((op) => op.kind);
const id = (): Columns => ({ id: column.integer().primaryKey() });

/** The statements that take one schema to another. */
function statements(
  from: SchemaIR,
  to: SchemaIR,
  dialect: Dialect,
  renames: RenameCandidate[] = [],
): string {
  let state = from;
  return planMigration(from, to, { dialect, renames })
    .flatMap((op) => {
      const rendered = renderOperation(op, dialect, { schema: state });
      state = applyOperation(state, op);
      return rendered;
    })
    .join(";\n");
}

describe("a changed column", () => {
  const with_ = (status: () => Columns[string]): SchemaIR =>
    schema(table("jobs", () => ({ ...id(), status: status() })));

  it("on PostgreSQL only touches what is different", () => {
    const plain = with_(() => column.varchar(20).default("new"));
    const required = with_(() => column.varchar(20).notNull().default("new"));
    expect(statements(plain, required, "postgresql")).toBe(
      'ALTER TABLE "jobs" ALTER COLUMN "status" SET NOT NULL',
    );
  });

  it("gets a real unique constraint and foreign key, and loses them", () => {
    const users = table("users", id);
    const before = schema(
      users,
      table("jobs", () => ({ ...id(), owner: column.integer() })),
    );
    const after = schema(
      users,
      table("jobs", () => ({
        ...id(),
        owner: column.integer().unique().references("users.id", { onDelete: "cascade" }),
      })),
    );
    const up = statements(before, after, "postgresql");
    expect(up).toContain('ALTER TABLE "jobs" ADD UNIQUE ("owner")');
    expect(up).toContain(
      'ALTER TABLE "jobs" ADD FOREIGN KEY ("owner") REFERENCES "users" ("id") ON DELETE CASCADE',
    );
    const down = statements(after, before, "postgresql");
    expect(down).toContain("c.contype = 'u'");
    expect(down).toContain("c.contype = 'f'");
    expect(down).not.toContain("ALTER COLUMN");
  });

  it("leaves the numbering of a key alone when the key changes type", () => {
    const small = schema(table("jobs", id));
    const large = schema(table("jobs", () => ({ id: column.bigInteger().primaryKey() })));
    const up = statements(small, large, "postgresql");
    expect(up).toContain('ALTER COLUMN "id" TYPE BIGINT');
    expect(up).toContain("ALTER SEQUENCE");
    expect(up).not.toContain("DROP DEFAULT");
  });

  it("moves the primary key", () => {
    const before = schema(
      table("jobs", () => ({ ...id(), code: column.text().notNull() })),
    );
    const after = schema(
      table("jobs", () => ({
        id: column.integer().notNull(),
        code: column.text().primaryKey(),
      })),
    );
    expect(kinds(diffSchema(before, after))).toContain("alter_primary_key");
    expect(statements(before, after, "postgresql")).toContain(
      'ALTER TABLE "jobs" ADD PRIMARY KEY ("code")',
    );
  });

  it("creates, changes and drops the type of an enum", () => {
    const text = with_(() => column.text());
    const two = with_(() => column.enum("new", "done"));
    const three = with_(() => column.enum("new", "failed", "done"));
    const up = statements(text, two, "postgresql");
    expect(up).toContain(`AS ENUM ('new', 'done')`);
    expect(up).toContain('USING "status"::text::');
    expect(statements(two, three, "postgresql")).toMatch(
      /ADD VALUE IF NOT EXISTS %L AFTER %L', kind, 'failed', 'new'/,
    );
    const removed = statements(three, two, "postgresql");
    expect(removed).toContain("CREATE TYPE");
    expect(removed).toContain("RENAME TO");
    expect(statements(two, text, "postgresql")).toContain("DROP TYPE");
  });

  it("quotes a block with a word its names do not contain", () => {
    const odd = "$tempest$ $tempest_$";
    const one = schema(table(odd, () => ({ kind: column.enum("a") })));
    const two = schema(table(odd, () => ({ kind: column.enum("a", odd) })));
    expect(statements(one, two, "postgresql")).toMatch(
      /^DO \$tempest__\$ [\s\S]+ \$tempest__\$$/,
    );
  });

  it("gives long names that begin the same a different end", () => {
    const start = "integration_webhook_delivery_attempt_configurations_by_";
    const names = ["strategy_on_timeout", "strategy_on_failure"].map((n) => start + n);
    const before = schema(table("t", () => ({ a: column.text(), b: column.text() })));
    const after = schema(
      table(
        "t",
        () => ({ a: column.text(), b: column.text() }),
        () => [
          index(["a"], { name: names[0] as string }),
          index(["b"], { name: names[1] as string }),
        ],
      ),
    );
    const created = [
      ...statements(before, after, "postgresql").matchAll(/INDEX "([^"]+)"/g),
    ].map(([, name]) => name as string);
    expect(new Set(created).size).toBe(2);
    expect(created.every((name) => name.length === 63)).toBe(true);
    expect(statements(before, after, "sqlite")).toContain(names[0]);
  });

  it("goes from a boolean to any number, and back", () => {
    const flag = with_(() => column.boolean());
    const count = with_(() => column.bigInteger());
    expect(statements(flag, count, "postgresql")).toContain('"status"::integer::BIGINT');
    expect(statements(count, flag, "postgresql")).toContain('"status" <> 0');
  });
});

describe("SQLite", () => {
  it("rebuilds a table once, however much of it changed", () => {
    const before = schema(
      table("jobs", () => ({
        ...id(),
        a: column.text(),
        b: column.text(),
        c: column.text(),
      })),
    );
    const after = schema(
      table(
        "jobs",
        () => ({
          ...id(),
          a: column.integer(),
          b: column.text().notNull(),
          d: column.text(),
        }),
        () => [unique("a"), index(["b"])],
      ),
    );
    expect(kinds(planMigration(before, after, { dialect: "sqlite" }))).toEqual([
      "recreate_table",
    ]);
  });

  it("adds and drops a plain column without a rebuild", () => {
    const one = schema(table("jobs", id));
    const two = schema(
      table("jobs", () => ({ ...id(), note: column.text().default("-") })),
    );
    expect(kinds(planMigration(one, two, { dialect: "sqlite" }))).toEqual(["add_column"]);
    expect(kinds(planMigration(two, one, { dialect: "sqlite" }))).toEqual([
      "drop_column",
    ]);
  });

  it.each([
    ["sql.now()", () => column.timestamp().default(sql.now())],
    ["sql.currentDate()", () => column.date().default(sql.currentDate())],
    ["sql.uuidv4()", () => column.uuid().default(sql.uuidv4())],
  ])("rebuilds to add a column with %s, which it cannot add", (_name, make) => {
    const one = schema(table("jobs", id));
    const two = schema(table("jobs", () => ({ ...id(), at: make() })));
    expect(kinds(planMigration(one, two, { dialect: "sqlite" }))).toEqual([
      "recreate_table",
    ]);
  });

  it("rebuilds for a column no existing row could have, which an empty table takes", () => {
    const one = schema(table("notes", id));
    const two = schema(
      table("notes", () => ({ ...id(), title: column.text().notNull() })),
    );
    expect(kinds(planMigration(one, two, { dialect: "sqlite" }))).toEqual([
      "recreate_table",
    ]);
    const driver = NodeSqliteDriver.open(":memory:");
    const script: string = [
      statements(schema(), one, "sqlite"),
      statements(one, two, "sqlite"),
    ].join(";\n");
    for (const statement of script.split(";\n")) driver.execute(statement, []);
    expect(() => driver.execute('INSERT INTO "notes" ("id") VALUES (1)', [])).toThrow(
      /NOT NULL/,
    );
    driver.close();
  });

  it("refuses what it cannot do while the migration is being written", () => {
    const one = schema(table("jobs", id));
    const two = schema(
      table("jobs", () => ({ ...id(), seq: column.integer().identity() })),
    );
    expect(() => planMigration(one, two, { dialect: "sqlite" })).toThrow(/identity\(\)/);
  });

  it("refuses a table without columns, which is a model that declares none", () => {
    const empty = schema(table("users", () => ({})));
    for (const dialect of ["sqlite", "postgresql"] as const) {
      expect(() => planMigration(schema(), empty, { dialect })).toThrow(
        /table "users" has no columns/,
      );
    }
  });
});

describe("the order of a plan", () => {
  const parent = table("z_parent", id);
  const child = table("a_child", () => ({
    ...id(),
    parent: column.integer().references("z_parent.id"),
  }));

  it("creates a table after the ones it references, and drops it before", () => {
    const both = schema(child, parent);
    const empty = schema();
    const names = (ops: Operation[]): string[] =>
      ops.map((op) =>
        "table" in op && typeof op.table === "object" ? op.table.name : "",
      );
    for (const dialect of ["sqlite", "postgresql", "mysql"] as const) {
      expect(names(planMigration(empty, both, { dialect }))).toEqual([
        "z_parent",
        "a_child",
      ]);
      expect(names(planMigration(both, empty, { dialect }))).toEqual([
        "a_child",
        "z_parent",
      ]);
    }
  });

  it("adds the foreign key that closes a cycle once both tables exist", () => {
    const users = table("users", () => ({
      ...id(),
      team: column.integer().references("teams.id"),
    }));
    const teams = table("teams", () => ({
      ...id(),
      owner: column.integer().references("users.id"),
    }));
    const plan = planMigration(schema(), schema(users, teams), { dialect: "postgresql" });
    expect(kinds(plan)).toEqual(["create_table", "create_table", "alter_column"]);
    const down = planMigration(schema(users, teams), schema(), { dialect: "postgresql" });
    expect(kinds(down)).toEqual(["alter_column", "drop_table", "drop_table"]);
  });
});

describe("renames", () => {
  const before = schema(
    table("owners", id),
    table(
      "users",
      () => ({ ...id(), name: column.text().notNull(), age: column.integer() }),
      () => [unique("name"), check(col("age").gte(0)), index(["name", "age"])],
    ),
    table("posts", () => ({ ...id(), author: column.integer().references("users.id") })),
  );
  const after = schema(
    table("owners", id),
    table(
      "people",
      () => ({ ...id(), full_name: column.text().notNull(), age: column.integer() }),
      () => [unique("full_name"), check(col("age").gte(0)), index(["full_name", "age"])],
    ),
    table("posts", () => ({ ...id(), author: column.integer().references("people.id") })),
  );
  const renames: RenameCandidate[] = [
    { kind: "table", from: "users", to: "people" },
    { kind: "column", table: "users", from: "name", to: "full_name" },
  ];

  it.each(["sqlite", "postgresql"] as const)(
    "leave nothing for the next autogenerate on %s",
    (dialect) => {
      const plan = planMigration(before, after, { dialect, renames });
      expect(kinds(plan).slice(0, 2)).toEqual(["rename_table", "rename_column"]);
      expect(kinds(plan)).not.toContain("drop_column");
      expect(kinds(plan)).not.toContain("drop_table");
      const reached = plan.reduce(applyOperation, before);
      expect(planMigration(reached, after, { dialect })).toEqual([]);
    },
  );

  it("follow a renamed primary key", () => {
    const one = schema(table("users", id));
    const two = schema(table("users", () => ({ uid: column.integer().primaryKey() })));
    const plan = planMigration(one, two, {
      dialect: "postgresql",
      renames: [{ kind: "column", table: "users", from: "id", to: "uid" }],
    });
    expect(kinds(plan)).toEqual(["rename_column"]);
  });

  it("are found although SQLite puts the columns in a rebuild", () => {
    const one = schema(
      table("users", () => ({ ...id(), name: column.text().notNull() })),
    );
    const two = schema(
      table("users", () => ({ ...id(), full_name: column.text().notNull() })),
    );
    expect(detectSchemaRenames(one, two)).toEqual([
      { kind: "column", table: "users", from: "name", to: "full_name" },
    ]);
  });

  it("find a table that references itself", () => {
    const tree = (name: string): ModelClass =>
      table(name, () => ({ ...id(), parent: column.integer().references(`${name}.id`) }));
    expect(detectSchemaRenames(schema(tree("nodes")), schema(tree("items")))).toEqual([
      { kind: "table", from: "nodes", to: "items" },
    ]);
  });

  it.each<[RenameCandidate, string]>([
    [
      { kind: "table", from: "nobody", to: "people" },
      "the migrations have no such table",
    ],
    [{ kind: "table", from: "users", to: "nobody" }, "the models have no such table"],
    [
      { kind: "table", from: "users", to: "owners" },
      "already have a table with that name",
    ],
    [
      { kind: "column", table: "posts", from: "writer", to: "author" },
      "the migrations have no such column",
    ],
  ])("refuse %j", (rename, message) => {
    expect(() => planMigration(before, after, { renames: [rename] })).toThrow(message);
  });
});

describe("a key that is said twice", () => {
  it("is one constraint", () => {
    const once = schema(
      table(
        "t",
        () => ({ id: column.text().primaryKey(), code: column.text() }),
        () => [unique("code")],
      ),
    );
    const twice = schema(
      table(
        "t",
        () => ({ id: column.text().primaryKey().unique(), code: column.text().unique() }),
        () => [unique("code"), unique("id")],
      ),
    );
    expect(planMigration(once, twice, { dialect: "postgresql" })).toEqual([]);
    expect(planMigration(twice, once, { dialect: "sqlite" })).toEqual([]);
  });
});

describe("a foreign key", () => {
  it.each([
    ["onDelete", "ON DELETE"],
    ["onUpdate", "ON UPDATE"],
  ] as const)("is made again when only its %s changes", (action, clause) => {
    const users = table("users", id);
    const posts = (options: Partial<Record<typeof action, "cascade">>): ModelClass =>
      table("posts", () => ({
        ...id(),
        author: column.integer().references("users.id", options),
      }));
    const plain = schema(users, posts({}));
    const cascades = schema(users, posts({ [action]: "cascade" }));
    const sql: string = statements(plain, cascades, "postgresql");
    expect(sql).toMatch(/^DO .*DROP CONSTRAINT/s);
    expect(sql).toMatch(new RegExp(`ADD FOREIGN KEY .* ${clause} CASCADE$`));
    expect(sql).not.toContain("ALTER COLUMN");
    expect(kinds(planMigration(plain, cascades, { dialect: "sqlite" }))).toEqual([
      "recreate_table",
    ]);
  });

  it("is the same whether it says NO ACTION or nothing", () => {
    const users = table("users", id);
    const posts = (options: { onDelete?: "no action" }): ModelClass =>
      table("posts", () => ({
        ...id(),
        author: column.integer().references("users.id", options),
      }));
    for (const dialect of ["sqlite", "postgresql"] as const) {
      expect(
        planMigration(
          schema(users, posts({})),
          schema(users, posts({ onDelete: "no action" })),
          { dialect },
        ),
      ).toEqual([]);
    }
  });

  it("steps aside when the constraint under it is replaced by another", () => {
    const parent = (...args: TableConstraint[]): ModelClass =>
      table(
        "parents",
        () => ({ ...id(), code: column.text().notNull() }),
        () => args,
      );
    const child = table(
      "children",
      () => ({ ...id(), code: column.text() }),
      () => [foreignKey(["code"], "parents", ["code"])],
    );
    const named: TableConstraint = { kind: "unique", name: "by_code", columns: ["code"] };
    const plan = planMigration(
      schema(parent(unique("code")), child),
      schema(parent(named), child),
      { dialect: "postgresql" },
    );
    expect(kinds(plan)).toEqual([
      "drop_constraint",
      "drop_constraint",
      "add_constraint",
      "add_constraint",
    ]);
  });
});

describe("defaults", () => {
  const with_ = (make: () => Columns[string]): SchemaIR =>
    schema(table("t", () => ({ ...id(), v: make() })));
  const ddl = (make: () => Columns[string], dialect: Dialect): string =>
    statements(schema(), with_(make), dialect);

  it("are bytes for a blob, on both databases", () => {
    const bytes = () => column.blob().default(new Uint8Array([1, 2, 255]));
    expect(ddl(bytes, "sqlite")).toContain("DEFAULT X'0102ff'");
    expect(ddl(bytes, "postgresql")).toContain("DEFAULT '\\x0102ff'");
    const buffer = () => column.blob().default(Buffer.from([1, 2, 255]));
    expect(planMigration(with_(bytes), with_(buffer), { dialect: "sqlite" })).toEqual([]);
  });

  it("put right the blob an earlier version wrote as JSON", () => {
    const now = with_(() => column.blob().default(new Uint8Array([1, 2])));
    const before = JSON.parse(JSON.stringify(now)) as SchemaIR;
    expect(statements(before, now, "postgresql")).toBe(
      `ALTER TABLE "t" ALTER COLUMN "v" DROP DEFAULT;\nALTER TABLE "t" ALTER COLUMN "v" SET DEFAULT '\\x0102'`,
    );
  });

  it("are the day of a date, as each database keeps it", () => {
    const day = () => column.date().default(new Date("2026-01-15T18:30:00.000Z"));
    expect(ddl(day, "sqlite")).toContain("DEFAULT '2026-01-15T00:00:00.000Z'");
    expect(ddl(day, "postgresql")).toContain("DEFAULT '2026-01-15'");
  });

  it("do not change because an earlier version kept the time of a date", () => {
    const now = with_(() => column.date().default(new Date("2026-01-15T18:30:00.000Z")));
    const before = structuredClone(now);
    Object.assign(before.tables.t?.columns.v as object, {
      default: { kind: "literal", value: "2026-01-15T18:30:00.000Z" },
    });
    expect(planMigration(before, now, { dialect: "sqlite" })).toEqual([]);
    expect(planMigration(before, now, { dialect: "postgresql" })).toEqual([]);
  });

  it("write the moment on SQLite the way every other moment is stored", () => {
    expect(ddl(() => column.timestamp().default(sql.now()), "sqlite")).toContain(
      "DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    );
    expect(ddl(() => column.date().default(sql.currentDate()), "sqlite")).toContain(
      "DEFAULT (strftime('%Y-%m-%dT00:00:00.000Z', 'now'))",
    );
  });

  it("carry the value a custom type stores", () => {
    const flags = customType<string[], string>({
      base: () => column.text(),
      toDb: (value) => value.join("|"),
      fromDb: (value) => value.split("|"),
    });
    const target = with_(() => flags().default(["a", "b"]));
    expect(target.tables.t?.columns.v?.default).toEqual({
      kind: "literal",
      value: "a|b",
    });
    expect(statements(schema(), target, "postgresql")).toContain("DEFAULT 'a|b'");
  });
});

describe("a CHECK and a partial index", () => {
  const cents = customType<number, number>({
    base: () => column.integer(),
    toDb: (value) => Math.round(value * 100),
    fromDb: (value) => value / 100,
  });
  const priced = (...args: TableConstraint[]): SchemaIR =>
    schema(
      table(
        "items",
        () => ({
          ...id(),
          price: cents(),
          day: column.date(),
          doc: column.jsonb(),
          "n.b": column.integer(),
        }),
        () => args,
      ),
    );
  const create = (dialect: Dialect, ...args: TableConstraint[]): string =>
    statements(schema(), priced(...args), dialect);

  it.each([
    [{ price: { gte: 1.5 } }, '"price" >= 150'],
    [{ price: 2 }, '"price" = 200'],
    [{ price: { in: [1, 2] } }, '"price" IN (100, 200)'],
    [{ price: { between: [1, 2] } }, '"price" BETWEEN 100 AND 200'],
    [{ price: { isNull: false } }, '"price" IS NOT NULL'],
    [not({ price: 1 }), 'NOT ("price" = 100)'],
    [or({ price: 1 }, col("price").gt(3)), '("price" = 100) OR ("price" > 300)'],
    [val(1).lt(col("price")), '"price" > 100'],
  ])("store %j the way the column does", (condition, expected) => {
    for (const dialect of ["sqlite", "postgresql"] as const) {
      expect(create(dialect, check(condition, { name: "ck" }))).toContain(expected);
      expect(create(dialect, index(["id"], { name: "ix", where: condition }))).toContain(
        `WHERE ${expected}`,
      );
    }
  });

  it("compare a day with the day of a Date, and a document with its text", () => {
    const day = check({ day: new Date("2026-01-15T18:30:00.000Z") }, { name: "ck" });
    expect(create("sqlite", day)).toContain("2026-01-15T00:00:00.000Z");
    expect(create("sqlite", day)).not.toContain("18:30");
    const doc = check({ doc: { contains: { kind: "a" } } }, { name: "ck" });
    expect(create("postgresql", doc)).toContain(`'{"kind":"a"}'`);
  });

  it("accept what the model accepts once they are in the database", () => {
    const driver = NodeSqliteDriver.open(":memory:");
    const ddl = create("sqlite", check({ price: { gte: 1 } }));
    for (const statement of ddl.split(";\n")) driver.execute(statement, []);
    driver.execute("INSERT INTO items (price) VALUES (?)", [100]);
    expect(() => driver.execute("INSERT INTO items (price) VALUES (?)", [99])).toThrow(
      /CHECK/,
    );
    driver.close();
  });
});
