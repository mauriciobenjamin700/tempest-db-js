/** Splitting a script into statements, which SQLite needs and never complains about. */
import { describe, expect, it } from "vitest";
import {
  foreignKeysPragma,
  splitStatements,
  transactionControl,
} from "../src/migrations/sql-text.js";
import type { Dialect } from "../src/url.js";

/** The text of each statement. */
const texts = (sql: string, dialect: Dialect): string[] =>
  splitStatements(sql, dialect).map((statement) => statement.text);

describe("splitStatements", () => {
  it("ignores semicolons inside quotes, comments and bracketed names", () => {
    expect(
      texts(
        `-- one; two\nSELECT ';' AS "a;b" /* ; */; SELECT [c;d], \`e;f\` FROM t -- end;`,
        "sqlite",
      ),
    ).toEqual([`SELECT ';' AS "a;b" /* ; */`, "SELECT [c;d], `e;f` FROM t -- end;"]);
  });

  it("yields nothing for blank text and comments", () => {
    for (const dialect of ["sqlite", "postgresql", "mysql"] as const) {
      expect(texts(" ;; -- nothing\n /* at all */ ;", dialect)).toEqual([]);
    }
  });

  it("keeps dollar-quoted bodies and nested comments whole on PostgreSQL", () => {
    const body = "CREATE FUNCTION f() RETURNS int AS $fn$ BEGIN; $$ ; $$ END; $fn$";
    expect(texts(`${body}; SELECT $1; SELECT a$b$c`, "postgresql")).toEqual([
      body,
      "SELECT $1",
      "SELECT a$b$c",
    ]);
    expect(texts("/* a /* ; */ b; */ SELECT 1; SELECT E'\\';'", "postgresql")).toEqual([
      "SELECT 1",
      "SELECT E'\\';'",
    ]);
  });

  it("keeps the body of a trigger and of an atomic function whole", () => {
    const trigger =
      "CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET x = CASE WHEN 1 THEN 2 END; DELETE FROM b; END";
    expect(texts(`${trigger}; SELECT 1`, "sqlite")).toEqual([trigger, "SELECT 1"]);
    const atomic =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END";
    expect(texts(`${atomic}; SELECT 1`, "postgresql")).toEqual([atomic, "SELECT 1"]);
  });

  it("does not take a table called trigger for a body", () => {
    expect(texts("CREATE TABLE trigger_log (a INT); SELECT 1", "sqlite")).toHaveLength(2);
  });

  it("copes with a quote or comment that never closes", () => {
    expect(texts("SELECT 'open; SELECT 1", "sqlite")).toHaveLength(1);
    expect(texts("SELECT 1 /* open; SELECT 1", "postgresql")).toHaveLength(1);
    expect(texts("SELECT $a$ open; SELECT 1", "postgresql")).toHaveLength(1);
  });

  it("honours backslash escapes and # comments on MySQL only", () => {
    expect(texts("SELECT 'a\\'; b'; # x; y\nSELECT 2", "mysql")).toEqual([
      "SELECT 'a\\'; b'",
      "SELECT 2",
    ]);
  });
});

describe("transactionControl", () => {
  it.each([
    ["begin", "begin"],
    ["BEGIN ISOLATION LEVEL SERIALIZABLE", "begin"],
    ["START TRANSACTION", "begin"],
    ["/* x */ commit", "end"],
    ["END", "end"],
    ["ABORT", "end"],
    ["ROLLBACK", "end"],
    ["PREPARE TRANSACTION 'x'", "end"],
    ["ROLLBACK TO s", null],
    ["ROLLBACK TRANSACTION TO SAVEPOINT s", null],
    ["SAVEPOINT s", null],
    ["PREPARE q AS SELECT 1", null],
    ["START SLAVE", null],
    ["UPDATE t SET a = 'COMMIT'", null],
  ])("%s → %s", (sql, expected) => {
    const [statement] = splitStatements(sql, "postgresql");
    expect(statement && transactionControl(statement)).toBe(expected);
  });
});

describe("foreignKeysPragma", () => {
  it.each([
    ["PRAGMA foreign_keys=off", false],
    ["pragma main.foreign_keys = ON", true],
    ["PRAGMA foreign_keys(0)", false],
    ["PRAGMA foreign_keys", null],
    ["PRAGMA foreign_key_check", null],
    ["PRAGMA journal_mode=WAL", null],
  ])("%s → %s", (sql, expected) => {
    const [statement] = splitStatements(sql, "sqlite");
    expect(statement && foreignKeysPragma(statement)).toBe(expected);
  });
});
