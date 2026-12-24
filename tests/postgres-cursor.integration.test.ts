/**
 * PostgreSQL integration for cursor pagination — the part a compilation test
 * cannot prove: the expanded key comparison ordering the same way the database
 * does, across pages, with a timestamp as the sort column.
 *
 * Gated on `TEST_DATABASE_URL`, and uses its own table so it can run in parallel
 * with the other integration files.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  BaseRepository,
  InvalidCursor,
  Model,
  column,
  createEngine,
  withTimestamps,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

class CursorEvent extends withTimestamps(Model) {
  static override tablename = "cursor_events";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  bucket = column.integer().notNull();
  rank = column.integer();
  doneAt = column.timestamp();
  score = column.double();
}

describe.skipIf(!url)("PostgreSQL — cursor pagination", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let repo: BaseRepository<typeof CursorEvent>;

  beforeAll(async () => {
    engine = createEngine(url as string);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS cursor_events CASCADE", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(CursorEvent) },
      "postgresql",
    )) {
      await driver.execute(stmt, []);
    }
    repo = new BaseRepository(CursorEvent, engine.session());
    await repo.createMany(
      Array.from({ length: 25 }, (_, i) => ({
        id: i + 1,
        bucket: i % 5,
        rank: i % 3 === 0 ? null : i % 4,
        doneAt: i % 2 === 0 ? null : new Date(Date.UTC(2026, 0, 1 + (i % 7))),
        score: i % 5 === 0 ? null : i % 6,
      })),
    );
    await driver.execute(
      `UPDATE cursor_events SET
         score = CASE id % 3 WHEN 0 THEN 'NaN' WHEN 1 THEN 'Infinity' ELSE '-Infinity' END::float8,
         done_at = CASE id % 2 WHEN 0 THEN 'infinity' ELSE '-infinity' END::timestamp
       WHERE id BETWEEN 8 AND 16`,
      [],
    );
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS cursor_events CASCADE", []);
    await engine.close();
  });

  it("walks every row exactly once, ascending and descending", async () => {
    for (const ascending of [true, false]) {
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 30; guard++) {
        const page = await repo.cursorPaginate({ cursor, limit: 7, ascending });
        seen.push(...page.items.map((r) => r.id));
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(new Set(seen).size).toBe(25);
      expect([...seen].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 25 }, (_, i) => i + 1),
      );
    }
  });

  it.each([true, false])(
    "walks a tie of now(), finer than a Date, once: ascending=%s",
    async (ascending) => {
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 30; guard++) {
        const page = await repo.cursorPaginate({
          cursor,
          limit: 6,
          orderBy: "createdAt",
          ascending,
        });
        seen.push(...page.items.map((r) => r.id));
        expect(Object.keys(page.items[0] ?? {}).sort()).toEqual([
          "bucket",
          "createdAt",
          "doneAt",
          "id",
          "rank",
          "score",
          "updatedAt",
        ]);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(seen).toHaveLength(25);
      expect(new Set(seen).size).toBe(25);
    },
  );

  it.each([
    [["rank"], true],
    [["rank"], false],
    [["doneAt"], true],
    [["doneAt"], false],
    [["score"], true],
    [["score"], false],
    [["rank", "doneAt"], true],
    [["rank", "doneAt"], false],
  ] as const)(
    "reads the rows of %j once when it holds nulls and infinities, ascending=%s",
    async (orderBy, ascending) => {
      const all = await repo.cursorPaginate({ limit: 100, orderBy, ascending });
      const whole = all.items.map((r) => r.id);
      expect(whole).toHaveLength(25);
      for (const limit of [1, 4, 7]) {
        const seen: number[] = [];
        let cursor: string | null = null;
        for (let guard = 0; guard < 30; guard++) {
          const page: { items: { id: number }[]; nextCursor: string | null } =
            await repo.cursorPaginate({ cursor, limit, orderBy, ascending });
          seen.push(...page.items.map((r) => r.id));
          if (page.nextCursor === null) break;
          cursor = page.nextCursor;
        }
        expect(seen).toEqual(whole);
      }
    },
  );

  it("refuses a cursor whose instant is not one", async () => {
    const forged = Buffer.from(
      JSON.stringify({ v: 1, k: { createdAt: "not a date", id: 1 } }),
    ).toString("base64url");
    await expect(
      repo.cursorPaginate({ cursor: forged, orderBy: "createdAt" }),
    ).rejects.toThrow(InvalidCursor);
  });

  it("keeps the boundary stable when a row is inserted mid-walk", async () => {
    const first = await repo.cursorPaginate({ limit: 5, ascending: true });
    await repo.create({ id: 1000, bucket: 0 });
    const second = await repo.cursorPaginate({
      cursor: first.nextCursor,
      limit: 5,
      ascending: true,
    });
    expect(second.items.map((r) => r.id)).toEqual([6, 7, 8, 9, 10]);
    await repo.delete({ id: 1000 });
  });
});
