/** What the commands warn about before a generated migration runs. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeSqliteDriver, column, sql } from "../src/index.js";
import {
  type Operation,
  planMigration,
  reflectSchema,
  runMigrationCli,
} from "../src/migrations/index.js";
import { momentDefaults, narrowerTypes } from "../src/migrations/warnings.js";
import { type Columns, table } from "./support/migration-history.js";

/** The operations that change the type of `t.c`. */
function change(
  from: Columns[string],
  to: Columns[string],
  dialect: "sqlite" | "postgresql",
): Operation[] {
  const schema = (c: Columns[string]) =>
    reflectSchema([table("t", () => ({ id: column.integer().primaryKey(), c }))]);
  return planMigration(schema(from), schema(to), { dialect });
}

describe("a type that holds less", () => {
  const cases: [string, Columns[string], Columns[string], string | null][] = [
    [
      "numeric to integer",
      column.numeric(10, 2),
      column.integer(),
      "from numeric(10, 2) to integer, which rounds its values",
    ],
    [
      "double to integer",
      column.double(),
      column.integer(),
      "from double to integer, which rounds its values, and fails if a value is too large for the new type",
    ],
    [
      "bigint to double",
      column.bigInteger(),
      column.double(),
      "from bigint to double, which rounds its values",
    ],
    [
      "a smaller scale",
      column.numeric(10, 4),
      column.numeric(10, 2),
      "from numeric(10, 4) to numeric(10, 2), which rounds its values",
    ],
    [
      "a smaller integer",
      column.bigInteger(),
      column.integer(),
      "from bigint to integer, which fails if a value is too large for the new type",
    ],
    [
      "timestamp to date",
      column.timestamp({ timezone: true }),
      column.date(),
      "from timestamp to date, which drops the time of day",
    ],
    [
      "integer to boolean",
      column.integer(),
      column.boolean(),
      "from integer to boolean, which keeps only whether each value is zero",
    ],
    [
      "a shorter varchar",
      column.varchar(50),
      column.varchar(5),
      "from varchar(50) to varchar(5), which fails if a value is longer than 5",
    ],
    [
      "text to varchar",
      column.text(),
      column.varchar(5),
      "from text to varchar(5), which fails if a value is longer than 5",
    ],
    [
      "an enum with one value less",
      column.enum("a", "b"),
      column.enum("a"),
      "from enum to enum, which fails if a row still has b",
    ],
    ["integer to bigint", column.integer(), column.bigInteger(), null],
    ["integer to double", column.integer(), column.double(), null],
    ["integer to numeric", column.integer(), column.numeric(12, 2), null],
    ["a longer varchar", column.varchar(5), column.varchar(50), null],
    ["varchar to text", column.varchar(5), column.text(), null],
    ["date to timestamp", column.date(), column.timestamp(), null],
  ];
  it.each(cases)("%s", (_name, from, to, expected) => {
    expect(narrowerTypes(change(from, to, "postgresql"), "postgresql")).toEqual(
      expected === null ? [] : [`changes t.c ${expected}`],
    );
  });

  it("says that SQLite leaves the values alone", () => {
    const operations = change(column.numeric(10, 2), column.integer(), "sqlite");
    expect(narrowerTypes(operations, "sqlite")).toEqual([
      "changes t.c from numeric(10, 2) to integer, and SQLite does not convert the values that are there",
    ]);
  });
});

describe("a default that is the moment of the command", () => {
  let driver: NodeSqliteDriver;
  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
  });
  afterEach(() => driver.close());

  const cli = (at: Columns[string], ...argv: string[]) =>
    runMigrationCli(argv, {
      driver,
      dialect: "sqlite",
      migrations: [],
      models: [table("t", () => ({ id: column.integer().primaryKey(), at }))],
    });

  it("is reported when a migration is generated and by check", async () => {
    const warning = expect.stringMatching(
      /^the default of t\.at is the moment the models were loaded .* use \.default\(sql\.now\(\)\)$/,
    );
    for (const argv of [["revision", "-m", "x", "--autogenerate"], ["check"]]) {
      const moment = column.timestamp().default(new Date());
      expect((await cli(moment, ...argv)).warnings).toEqual([warning]);
      const today = column.date().default(new Date());
      expect((await cli(today, ...argv)).warnings).toEqual([warning]);
    }
  });

  it("is not a date written in the model, nor sql.now()", async () => {
    for (const at of [
      column.timestamp().default(new Date("2020-01-01T10:00:00Z")),
      column.timestamp().default(new Date(Date.now() + 86_400_000)),
      column.date().default(new Date("2020-01-01")),
      column.timestamp().default(sql.now()),
    ]) {
      const result = await cli(at, "revision", "-m", "x", "--autogenerate");
      expect(result.warnings).toBeUndefined();
    }
  });

  it("goes by when the process started", () => {
    const at = new Date("2026-01-01T00:00:10.000Z");
    const schema = reflectSchema([
      table("t", () => ({
        id: column.integer().primaryKey(),
        at: column.timestamp().default(at),
      })),
    ]);
    const operations = planMigration({ tables: {} }, schema);
    const seconds = (value: number): number =>
      Date.parse(`2026-01-01T00:00:${value}.000Z`);
    expect(momentDefaults(operations, seconds(10), seconds(20))).toHaveLength(1);
    expect(momentDefaults(operations, seconds(11), seconds(20))).toEqual([]);
  });
});
