import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BaseRepository,
  Model,
  type SyncEngine,
  type SyncSession,
  ValidationError,
  column,
  createEngine,
  createSyncEngine,
  customType,
  insert,
  select,
  sql,
  update,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";
import { formatNumeric } from "../src/numbers.js";

const reversed = customType({
  base: () => column.numeric(20, 1),
  toDb: (text: string) => [...text].reverse().join(""),
  fromDb: (text: string) => [...text].reverse().join(""),
});

class Product extends Model {
  static override tablename = "products";
  id = column.integer().primaryKey();
  price = column.numeric(20, 2);
  free = column.numeric();
  odd = reversed();
}

const DDL = renderOperation(
  { kind: "create_table", table: reflectTable(Product) },
  "sqlite",
);

describe.each(["node:sqlite", "better-sqlite3"])("numeric on SQLite (%s)", (driver) => {
  let engine: SyncEngine;
  let session: SyncSession;

  beforeEach(() => {
    engine = createSyncEngine("sqlite://:memory:", { driver });
    session = engine.session();
    for (const ddl of DDL) session.raw(ddl);
  });

  afterEach(() => {
    engine.close();
  });

  it.each([
    ["10.50", "10.50"],
    ["10", "10.00"],
    ["-0.10", "-0.10"],
    ["0", "0.00"],
    ["-0.00", "0.00"],
    ["0.07", "0.07"],
    ["1234567890123.45", "1234567890123.45"],
    ["1000000000000000000000.00", "1000000000000000000000.00"],
    ["9223372036854775807", "9223372036854775807.00"],
    ["1.005", "1.01"],
    ["-1.005", "-1.01"],
    ["999.995", "1000.00"],
  ])("reads %s back as %s", (written, read) => {
    session.execute(insert(Product).values({ id: 1, price: written }));
    expect(session.execute(select(Product)).one().price).toBe(read);
    expect(session.execute(select(Product).where({ price: written })).all()).toHaveLength(
      1,
    );
  });

  it("does not show the noise of a computed value", () => {
    session.execute(insert(Product).values({ id: 1, price: "0.10" }));
    session.execute(
      update(Product)
        .set({ price: sql.raw("price + 0.2") })
        .where({ id: 1 }),
    );
    expect(session.raw("SELECT price FROM products").one()).toEqual({
      price: 0.30000000000000004,
    });
    expect(session.execute(select(Product)).one().price).toBe("0.30");
  });

  it("reads a column without a scale as it is stored, never with an exponent", () => {
    session.execute(insert(Product).values({ id: 1, free: "10.50" }));
    session.execute(insert(Product).values({ id: 2, free: "0.0000001" }));
    session.execute(insert(Product).values({ id: 3, free: "2500000000000000000000000" }));
    const rows = session.execute(select(Product).orderBy("id")).all();
    expect(rows.map((row) => row.free)).toEqual([
      "10.5",
      "0.0000001",
      "2500000000000000000000000",
    ]);
  });

  it("refuses a value SQLite would round, wherever it is written", () => {
    const tooPrecise = { price: "12345678901234.567" };
    const write = [
      () => session.execute(insert(Product).values({ id: 1, ...tooPrecise })),
      () =>
        session.execute(insert(Product).values([{ id: 1 }, { id: 2, ...tooPrecise }])),
      () => session.execute(update(Product).set(tooPrecise).where({ id: 1 })),
      () =>
        session.execute(
          insert(Product).values({ id: 1 }).onConflictDoUpdate(["id"], tooPrecise),
        ),
      () =>
        session.execute(insert(Product).values({ id: 1, odd: "1.23456789012345678" })),
    ];
    for (const attempt of write) expect(attempt).toThrow(ValidationError);
    expect(write[0]).toThrow(/price.*12345678901234\.567.*17 significant digits.*15/);
    expect(session.execute(select(Product)).all()).toEqual([]);
  });
});

it("refuses it on the async engine too", async () => {
  const engine = createEngine("sqlite://:memory:");
  for (const ddl of DDL) await engine.session().raw(ddl);
  const products = new BaseRepository(Product, engine.session());
  await expect(products.create({ id: 1, price: "0.1234567890123456" })).rejects.toThrow(
    ValidationError,
  );
  expect((await products.create({ id: 1, price: "3.1" })).price).toBe("3.10");
  await engine.close();
});

describe("formatNumeric", () => {
  it.each([
    [1.5e-7, 9, "0.000000150"],
    [1.5e-7, 2, "0.00"],
    [-1.5e-7, 2, "0.00"],
    [1e21, undefined, "1000000000000000000000"],
    [-2.5e-8, undefined, "-0.000000025"],
    [12.5, 0, "13"],
    [12n, 3, "12.000"],
    ["10.5", 2, "10.5"],
    [Number.POSITIVE_INFINITY, 2, "Infinity"],
  ] as const)("prints %s with scale %s as %s", (value, scale, text) => {
    expect(formatNumeric(value, scale)).toBe(text);
  });
});
