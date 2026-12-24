import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  Model,
  column,
  createEngine,
  insert,
  select,
} from "../src/index.js";

class Row extends Model {
  static override tablename = "rows";
  id = column.integer().primaryKey();
}

describe("awaiting execute() without a result method", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;
  let statements: string[];
  const unhandled: unknown[] = [];
  const collect = (error: unknown): void => {
    unhandled.push(error);
  };

  beforeEach(async () => {
    statements = [];
    unhandled.length = 0;
    process.on("unhandledRejection", collect);
    engine = createEngine("sqlite://:memory:", {
      onQuery: ({ sql }) => statements.push(sql),
    });
    session = engine.session();
    await session.raw("CREATE TABLE rows (id INTEGER PRIMARY KEY)");
    statements.length = 0;
  });

  afterEach(async () => {
    process.off("unhandledRejection", collect);
    await engine.close();
  });

  it("waits for the statement and gives the fetched result", async () => {
    await session.execute(insert(Row).values([{ id: 1 }, { id: 2 }]));
    const result = await session.execute(select(Row).orderBy("id"));
    expect(result.all()).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.first()).toEqual({ id: 1 });
    expect(statements).toHaveLength(2);
  });

  it("reports the failure to the caller, which rolls the block back", async () => {
    await expect(
      engine.transaction(async (tx) => {
        await tx.execute(insert(Row).values({ id: 1 }));
        await tx.execute(insert(Row).values({ id: 1 }));
      }),
    ).rejects.toThrow(/UNIQUE/);
    expect(await session.execute(select(Row)).all()).toEqual([]);
  });

  it("runs once, and raises nothing unhandled, with a result method", async () => {
    const result = session.execute(insert(Row).values({ id: 1 }));
    expect(await result.rowsAffected()).toBe(1);
    expect((await result).rowsAffected()).toBe(1);
    expect(statements).toHaveLength(1);
    await expect(
      session.execute(insert(Row).values({ id: 1 })).rowsAffected(),
    ).rejects.toThrow(/UNIQUE/);
    await expect(session.raw("SELECT nope").all()).rejects.toThrow(/nope/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandled).toEqual([]);
  });
});
