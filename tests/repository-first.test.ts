import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  BaseRepository,
  Model,
  column,
  createEngine,
} from "../src/index.js";

class Item extends Model {
  static override tablename = "items";
  id = column.integer().primaryKey();
  kind = column.text().notNull();
}

describe("reads that need one row", () => {
  let engine: AsyncEngine;
  let repo: BaseRepository<typeof Item>;
  let fetched: number;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, kind TEXT)", []);
    repo = new BaseRepository(Item, engine.session());
    await repo.createMany(
      Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kind: "same" })),
    );
    fetched = 0;
    const execute = driver.execute.bind(driver);
    driver.execute = async (sql, params) => {
      const result = await execute(sql, params);
      fetched += result.rows.length;
      return result;
    };
  });

  afterEach(async () => {
    await engine.close();
  });

  it("first fetches one row, not every match", async () => {
    expect(await repo.first({ kind: "same" })).toMatchObject({ kind: "same" });
    expect(fetched).toBe(1);
  });

  it("exists fetches one row, not every match", async () => {
    expect(await repo.exists({ kind: "same" })).toBe(true);
    expect(await repo.exists({ kind: "other" })).toBe(false);
    expect(fetched).toBe(1);
  });
});
