import { describe, expect, it } from "vitest";
import { createEngine, createSyncEngine } from "../src/index.js";

/**
 * A conflict resolved with `ROLLBACK` ends the transaction inside SQLite, so the
 * `ROLLBACK` the session sends next fails with "no transaction is active".
 */
const DDL = "CREATE TABLE codes (code TEXT PRIMARY KEY ON CONFLICT ROLLBACK)";
const INSERT = "INSERT INTO codes VALUES ('a')";

describe("the error of a failed transaction", () => {
  it("is the one that failed it, not the ROLLBACK's (async)", async () => {
    const failed: string[] = [];
    const engine = createEngine("sqlite://:memory:", {
      onQueryEnd: ({ sql, error }) => error && failed.push(sql),
    });
    const session = engine.session();
    await session.raw(DDL).all();
    const run = session.transaction(async (tx) => {
      await tx.raw(INSERT).all();
      await tx.raw(INSERT).all();
    });
    await expect(run).rejects.toThrow(/UNIQUE constraint failed/);
    expect(failed).toEqual([INSERT, "ROLLBACK"]);
    expect(await session.transaction(async () => "next")).toBe("next");
    await engine.close();
  });

  it("is the one that failed it, not the ROLLBACK's (sync)", () => {
    const engine = createSyncEngine("sqlite://:memory:");
    const session = engine.session();
    session.raw(DDL).all();
    const run = (): void =>
      session.transaction((tx) => {
        tx.raw(INSERT).all();
        tx.raw(INSERT).all();
      });
    expect(run).toThrow(/UNIQUE constraint failed/);
    expect(session.transaction(() => "next")).toBe("next");
    engine.close();
  });

  it("survives a savepoint that is already gone", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session.raw(DDL).all();
    const run = session.transaction((tx) =>
      tx.beginNested(async (sp) => {
        await sp.raw(INSERT).all();
        await sp.raw(INSERT).all();
      }),
    );
    await expect(run).rejects.toThrow(/UNIQUE constraint failed/);
    await engine.close();
  });
});
