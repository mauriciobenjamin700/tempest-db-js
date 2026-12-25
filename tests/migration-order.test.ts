/**
 * The order the operations of a file run in on PostgreSQL. Version 0.11 wrote them
 * table by table, and some of its files only worked because it skipped the foreign
 * keys and unique constraints of a changed column.
 */
import { describe, expect, it } from "vitest";
import { type ColumnType, column } from "../src/index.js";
import {
  type ColumnIR,
  type Operation,
  type SchemaIR,
  reflectSchema,
} from "../src/migrations/index.js";
import { orderOperations } from "../src/migrations/order.js";
import { type Columns, table } from "./support/migration-history.js";

const id = (): Columns => ({ id: column.integer().primaryKey() });
const schema = (...tables: [string, () => Columns][]): SchemaIR =>
  reflectSchema(tables.map(([name, columns]) => table(name, columns)));
const col = (from: SchemaIR, name: string, field: string): ColumnIR =>
  from.tables[name]?.columns[field] as ColumnIR;
const alter = (name: string, from: ColumnIR, to: ColumnIR): Operation => ({
  kind: "alter_column",
  table: name,
  name: from.name,
  from,
  to,
});
const typed = (from: ColumnIR, kind: ColumnType["kind"]): ColumnIR => ({
  ...from,
  type: { kind, meta: {} },
});
const execute: Operation = { kind: "execute", up: "SELECT 1", down: null };

describe("orderOperations", () => {
  const accounts = schema(
    ["accounts", () => ({ ...id(), email: column.text() })],
    ["posts", () => ({ ...id(), owner: column.integer().references("accounts.id") })],
  );
  const users = schema(
    ["users", () => ({ ...id(), email: column.text() })],
    ["posts", () => ({ ...id(), owner: column.integer().references("users.id") })],
  );
  const rename: Operation = { kind: "rename_table", from: "users", to: "accounts" };
  const point = alter(
    "posts",
    col(users, "posts", "owner"),
    col(accounts, "posts", "owner"),
  );

  it("renames a table before a foreign key is added to its new name", () => {
    expect(orderOperations([point, rename], users)).toEqual([rename, point]);
    expect(orderOperations([rename, point], users)).toEqual([rename, point]);
  });

  it("adds a foreign key to the old name before the rename", () => {
    const back: Operation = { kind: "rename_table", from: "accounts", to: "users" };
    const bare = schema(
      ["accounts", id],
      ["posts", () => ({ ...id(), owner: column.integer() })],
    );
    const add = alter(
      "posts",
      col(bare, "posts", "owner"),
      col(accounts, "posts", "owner"),
    );
    expect(orderOperations([add, back], bare)).toEqual([add, back]);
    expect(orderOperations([back, add], bare)).toEqual([add, back]);
  });

  it("lets nothing cross a piece of SQL", () => {
    expect(orderOperations([point, execute, rename], users)).toEqual([
      point,
      execute,
      rename,
    ]);
    expect(orderOperations([execute, point, rename, execute], users)).toEqual([
      execute,
      rename,
      point,
      execute,
    ]);
  });

  it("drops a foreign key before the constraint it uses, and adds it after", () => {
    const linked = schema(
      ["users", () => ({ ...id(), email: column.text().unique() })],
      ["posts", () => ({ ...id(), owner: column.text().references("users.email") })],
    );
    const apart = schema(
      ["users", () => ({ ...id(), email: column.text() })],
      ["posts", () => ({ ...id(), owner: column.text() })],
    );
    const unique = (from: SchemaIR, to: SchemaIR): Operation =>
      alter("users", col(from, "users", "email"), col(to, "users", "email"));
    const key = (from: SchemaIR, to: SchemaIR): Operation =>
      alter("posts", col(from, "posts", "owner"), col(to, "posts", "owner"));
    const off = [key(linked, apart), unique(linked, apart)];
    expect(orderOperations([...off].reverse(), linked)).toEqual(off);
    const on = [unique(apart, linked), key(apart, linked)];
    expect(orderOperations([...on].reverse(), apart)).toEqual(on);
  });

  it("creates a parent first and drops it last", () => {
    const [parent, child] = ["accounts", "posts"].map((name) => accounts.tables[name]);
    if (!parent || !child) throw new Error("missing table");
    const create = [parent, child].map(
      (t): Operation => ({ kind: "create_table", table: t }),
    );
    expect(orderOperations([...create].reverse(), { tables: {} })).toEqual(create);
    const drop = [child, parent].map(
      (t): Operation => ({ kind: "drop_table", table: t }),
    );
    expect(orderOperations([...drop].reverse(), accounts)).toEqual(drop);
  });

  it("splits a column that changes parents around a key that moves", () => {
    const by = (field: "email" | "code"): SchemaIR =>
      schema(
        [
          "users",
          () => ({
            email:
              field === "email" ? column.text().primaryKey() : column.text().notNull(),
            code: field === "code" ? column.text().primaryKey() : column.text().notNull(),
          }),
        ],
        ["posts", () => ({ ...id(), owner: column.text().references(`users.${field}`) })],
      );
    const [before, after] = [by("email"), by("code")];
    const move: Operation = {
      kind: "alter_primary_key",
      table: "users",
      from: ["email"],
      to: ["code"],
    };
    const repoint = alter(
      "posts",
      col(before, "posts", "owner"),
      col(after, "posts", "owner"),
    );
    const bare = { ...col(before, "posts", "owner"), references: null };
    expect(orderOperations([repoint, move], before)).toEqual([
      alter("posts", col(before, "posts", "owner"), bare),
      move,
      alter("posts", bare, col(after, "posts", "owner")),
    ]);
  });

  it("renames a column before what uses its new name, and only that", () => {
    const size = schema(["jobs", () => ({ ...id(), bytes: column.integer() })]);
    const on = (
      name: "bytes" | "size",
      kind: "create_index" | "drop_index",
    ): Operation => ({
      kind,
      table: "jobs",
      index: { name: `ix_${name}`, columns: [name], unique: false, where: null },
    });
    const constrain = (
      name: "bytes" | "size",
      kind: "add_constraint" | "drop_constraint",
    ): Operation => ({
      kind,
      table: "jobs",
      constraint: {
        type: "check",
        constraint: {
          name: "ck",
          expression: { kind: "fields", fields: { [name]: { gte: 0 } } },
        },
      },
    });
    const rename: Operation = {
      kind: "rename_column",
      table: "jobs",
      from: "bytes",
      to: "size",
    };
    const written = [
      on("bytes", "drop_index"),
      on("size", "create_index"),
      constrain("bytes", "drop_constraint"),
      constrain("size", "add_constraint"),
      rename,
    ];
    expect(orderOperations(written, size)).toEqual([
      on("bytes", "drop_index"),
      constrain("bytes", "drop_constraint"),
      rename,
      on("size", "create_index"),
      constrain("size", "add_constraint"),
    ]);
  });

  it("changes a type around the foreign key that joins two columns", () => {
    const text = schema(
      ["users", () => ({ code: column.text().primaryKey() })],
      ["posts", () => ({ ...id(), owner: column.text() })],
    );
    const parent = alter(
      "users",
      col(text, "users", "code"),
      typed(col(text, "users", "code"), "integer"),
    );
    const link = alter("posts", col(text, "posts", "owner"), {
      ...typed(col(text, "posts", "owner"), "integer"),
      references: { table: "users", column: "code" },
    });
    expect(orderOperations([link, parent], text)).toEqual([parent, link]);
    const back = [parent, link].map((op): Operation => {
      if (op.kind !== "alter_column") throw new Error("not a column");
      return { ...op, from: op.to, to: op.from };
    });
    const after = schema(
      ["users", () => ({ code: column.integer().primaryKey() })],
      ["posts", () => ({ ...id(), owner: column.integer().references("users.code") })],
    );
    expect(orderOperations(back, after)).toEqual([...back].reverse());
  });

  it("leaves an order it cannot improve alone", () => {
    const tangled = schema(
      ["a", () => ({ ...id(), b: column.integer().references("b.id") })],
      ["b", () => ({ ...id(), a: column.integer().references("a.id") })],
    );
    const create = Object.values(tangled.tables).map(
      (t): Operation => ({ kind: "create_table", table: t }),
    );
    expect(orderOperations(create, { tables: {} })).toEqual(create);
  });
});
