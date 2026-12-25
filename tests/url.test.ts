import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { InvalidDatabaseUrl, detectDialect, parseDatabaseUrl } from "../src/index.js";

describe("parseDatabaseUrl — SQLite", () => {
  it("parses an in-memory database", () => {
    const u = parseDatabaseUrl("sqlite://:memory:");
    expect(u.dialect).toBe("sqlite");
    expect(u.database).toBe(":memory:");
  });

  it("parses a relative path (three slashes)", () => {
    const u = parseDatabaseUrl("sqlite:///app.db");
    expect(u.dialect).toBe("sqlite");
    expect(u.database).toBe("app.db");
  });

  it("parses an absolute path (four slashes)", () => {
    const u = parseDatabaseUrl("sqlite:////var/data/app.db");
    expect(u.database).toBe("/var/data/app.db");
  });

  it("strips an async driver suffix", () => {
    const u = parseDatabaseUrl("sqlite+aiosqlite:///app.db");
    expect(u.dialect).toBe("sqlite");
    expect(u.driver).toBe("aiosqlite");
    expect(u.database).toBe("app.db");
  });
});

describe("parseDatabaseUrl — PostgreSQL", () => {
  it("parses host, port, credentials and database", () => {
    const u = parseDatabaseUrl("postgresql://app:secret@localhost:5432/mydb");
    expect(u.dialect).toBe("postgresql");
    expect(u.host).toBe("localhost");
    expect(u.port).toBe(5432);
    expect(u.user).toBe("app");
    expect(u.password).toBe("secret");
    expect(u.database).toBe("mydb");
  });

  it("accepts the postgres:// and pg:// aliases", () => {
    expect(parseDatabaseUrl("postgres://h/db").dialect).toBe("postgresql");
    expect(parseDatabaseUrl("pg://h/db").dialect).toBe("postgresql");
  });

  it("strips an async driver suffix and keeps query options", () => {
    const u = parseDatabaseUrl("postgresql+asyncpg://app@db/mydb?sslmode=require");
    expect(u.dialect).toBe("postgresql");
    expect(u.driver).toBe("asyncpg");
    expect(u.options.sslmode).toBe("require");
  });
});

describe("parseDatabaseUrl — errors", () => {
  it("throws on a missing scheme", () => {
    expect(() => parseDatabaseUrl("localhost/db")).toThrow(InvalidDatabaseUrl);
  });

  it("throws on an unknown dialect", () => {
    expect(() => parseDatabaseUrl("oracle://h/db")).toThrow(InvalidDatabaseUrl);
  });

  it("parses a MySQL URL (and the mariadb alias)", () => {
    const p = parseDatabaseUrl("mysql://app:secret@localhost:3306/shop");
    expect(p.dialect).toBe("mysql");
    expect(p.host).toBe("localhost");
    expect(p.port).toBe(3306);
    expect(p.user).toBe("app");
    expect(p.password).toBe("secret");
    expect(p.database).toBe("shop");
    expect(parseDatabaseUrl("mariadb://h/db").dialect).toBe("mysql");
  });

  it("detectDialect returns just the dialect", () => {
    expect(detectDialect("sqlite:///x.db")).toBe("sqlite");
    expect(detectDialect("postgresql://h/db")).toBe("postgresql");
    expect(detectDialect("mysql://h/db")).toBe("mysql");
  });
});

describe("InvalidDatabaseUrl", () => {
  it.each([
    ["postgresql://app:S3cret!@ho st/db", "postgresql://app:***@ho st/db"],
    ["postgresql://app:S3/cr?et@h:bad/db", "postgresql://app:***@h:bad/db"],
    ["postgresql://app:S3cret@x@h:bad/db", "postgresql://app:***@h:bad/db"],
    ["oracle://app:S3cret@h/db", "oracle://app:***@h/db"],
    ["app:S3cret@h/db", "app:***@h/db"],
    ["postgresql://app:S3cret", "postgresql://app:***"],
    ["postgresql://app:S3cret/db", "postgresql://app:***"],
    [
      "oracle://h:1521/db?user=app&password=S3cret&x=1",
      "oracle://h:1521/db?user=***&password=***&x=***",
    ],
    ["host=h password=S3cret dbname=db", "host=*** password=*** dbname=***"],
    ["host=h password='S3 cret' dbname=db", "host=*** password=*** dbname=***"],
    ["sqlite:///x.db?key=S3cret", "sqlite:///x.db?key=***"],
    ["sqlite:x.db?key=S3cret", "sqlite:x.db?key=***"],
    ["sqlite:///x.db?mode=ro&cipher=S3 cret", "sqlite:///x.db?mode=***&cipher=***"],
    ["postgresql://app:S3?a=cret@h:bad/db", "postgresql://app:***"],
    ["oracle://h/db?options=S3cret", "oracle://h/db?options=***"],
    ["oracle://h:1521/db", "oracle://h:1521/db"],
  ])("prints %s without a secret", (url, printed) => {
    let error: unknown;
    try {
      parseDatabaseUrl(url);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(InvalidDatabaseUrl);
    const text = `${(error as Error).message}\n${inspect(error)}`;
    expect(text).toContain(printed);
    expect(text).not.toMatch(/S3|cret/);
  });
});

describe("the query string of a SQLite URL", () => {
  it("is not part of the file name", () => {
    const parsed = parseDatabaseUrl("sqlite:///app.db?mode=ro");
    expect(parsed.database).toBe("app.db");
    expect(parsed.options).toEqual({ mode: "ro" });
    expect(parseDatabaseUrl("sqlite:///app.db?mode=rwc").database).toBe("app.db");
    expect(parseDatabaseUrl("sqlite:///what%3F.db").database).toBe("what?.db");
  });

  it.each([
    "sqlite:///app.db?mode=rw",
    "sqlite:///app.db?cache=shared",
    "sqlite:///app.db?check_same_thread=false",
    "sqlite://:memory:?cache=shared",
  ])("is refused when it asks for something else (%s)", (url) => {
    expect(() => parseDatabaseUrl(url)).toThrow(/not supported/);
  });
});
