/**
 * Aggregates executed on every database the package focuses on.
 *
 * The result types are what each driver disagrees about, so the same assertions run
 * on SQLite and, when `TEST_DATABASE_URL` is set, on PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  Model,
  avg,
  col,
  column,
  count,
  createEngine,
  cte,
  firstOf,
  getDialect,
  insert,
  max,
  min,
  over,
  select,
  sum,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class Post extends Model {
  static override tablename = "agg_posts";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  room = column.text().notNull();
  authorName = column.text();
  size = column.bigInteger().notNull();
  pinned = column.boolean().notNull();
  sentAt = column.timestamp({ timezone: true }).notNull();
}

const at = (seconds: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

const ROWS = [
  { id: 1, room: "a", authorName: "Zoe", size: 5n, pinned: false, sentAt: at(1) },
  { id: 2, room: "a", authorName: "Ana", size: 9n, pinned: true, sentAt: at(2) },
  { id: 3, room: "a", authorName: null, size: 7n, pinned: false, sentAt: at(3) },
  { id: 4, room: "b", authorName: null, size: 1n, pinned: false, sentAt: at(4) },
];

const targets = [
  { name: "SQLite", url: "sqlite://:memory:", dialect: "sqlite" as const },
  ...(process.env.TEST_DATABASE_URL
    ? [
        {
          name: "PostgreSQL",
          url: process.env.TEST_DATABASE_URL,
          dialect: "postgresql" as const,
        },
      ]
    : []),
];

describe.each(targets)("aggregates on $name", ({ url, dialect }) => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;

  beforeAll(async () => {
    engine = createEngine(url);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS agg_posts", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(Post) },
      dialect,
    )) {
      await driver.execute(stmt, []);
    }
    session = engine.session();
    await session.execute(insert(Post).values(ROWS));
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS agg_posts", []);
    await engine.close();
  });

  it("answers count, sum and avg as numbers", async () => {
    const [row] = await session
      .execute(
        select(Post)
          .where({ room: "a" })
          .aggregate([], { n: count(), total: sum("size"), mean: avg("size") }),
      )
      .all();
    expect(row).toEqual({ n: 3, total: 21, mean: 7 });
  });

  it("answers min and max in the type of their column", async () => {
    const [row] = await session
      .execute(
        select(Post).aggregate([], {
          first: min("sentAt"),
          last: max("sentAt"),
          biggest: max("size"),
          name: min("authorName"),
        }),
      )
      .all();
    expect(row).toEqual({ first: at(1), last: at(4), biggest: 9n, name: "Ana" });
  });

  it("keeps an alias that is also the name of a column of another type", async () => {
    const [row] = await session
      .execute(select(Post).aggregate([], { sentAt: count(), size: max("sentAt") }))
      .all();
    expect(row).toEqual({ sentAt: 4, size: at(4) });
  });

  it("answers null over an empty set, and zero for count", async () => {
    const [row] = await session
      .execute(
        select(Post)
          .where({ room: "nowhere" })
          .aggregate([], {
            n: count(),
            total: sum("size"),
            last: max("sentAt"),
            name: firstOf("authorName", { orderBy: ["sentAt"] }),
          }),
      )
      .all();
    expect(row).toEqual({ n: 0, total: null, last: null, name: null });
  });

  it("filters each aggregate on its own", async () => {
    const rows = await session
      .execute(
        select(Post)
          .where({ id: { gt: 0 } })
          .aggregate(["room"], {
            all: count(),
            pinned: count().filter({ pinned: true }),
            large: count().filter(col("size").gt(val(6))),
          })
          .orderBy("room"),
      )
      .all();
    expect(rows).toEqual([
      { room: "a", all: 3, pinned: 1, large: 2 },
      { room: "b", all: 1, pinned: 0, large: 0 },
    ]);
  });

  it("filters by the filtered aggregate in HAVING", async () => {
    const rows = await session
      .execute(
        select(Post)
          .aggregate(["room"], { pinned: count().filter({ pinned: true }) })
          .having({ pinned: { gt: 0 } }),
      )
      .all();
    expect(rows).toEqual([{ room: "a", pinned: 1 }]);
  });

  it("reads a column from the first row of the group", async () => {
    const rows = await session
      .execute(
        select(Post)
          .aggregate(["room"], {
            opener: firstOf("authorName", { orderBy: ["sentAt"] }),
            latest: firstOf("authorName", { orderBy: [["sentAt", "desc"]] }),
            latestNamed: firstOf("authorName", {
              orderBy: [["sentAt", "desc"]],
            }).filter({ authorName: { isNull: false } }),
            latestSize: firstOf("size", { orderBy: [["sentAt", "desc"]] }),
            latestPinned: firstOf("pinned", { orderBy: [["size", "desc"]] }),
            latestAt: firstOf("sentAt", { orderBy: [["sentAt", "desc"]] }),
          })
          .orderBy("room"),
      )
      .all();
    expect(rows).toEqual([
      {
        room: "a",
        opener: "Zoe",
        latest: null,
        latestNamed: "Ana",
        latestSize: 7n,
        latestPinned: true,
        latestAt: at(3),
      },
      {
        room: "b",
        opener: null,
        latest: null,
        latestNamed: null,
        latestSize: 1n,
        latestPinned: false,
        latestAt: at(4),
      },
    ]);
  });

  it("binds a CTE's parameters before the projection's", async () => {
    const recent = cte("recent", Post, select(Post).where({ room: "a" }));
    const rows = await session
      .execute(
        recent
          .select()
          .aggregate([], { large: count().filter({ size: { gt: 6n } }), n: count() }),
      )
      .all();
    expect(rows).toEqual([{ large: 2, n: 3 }]);
  });
});

describe("what an aggregate refuses", () => {
  const filtered = select(Post).aggregate([], { n: count().filter({ pinned: true }) });
  const first = select(Post).aggregate([], {
    name: firstOf("authorName", { orderBy: ["id"] }),
  });

  it("throws on MySQL instead of emitting SQL it does not have", () => {
    const mysql = getDialect("mysql");
    expect(() => mysql.compile(filtered.node)).toThrow(/no FILTER clause/);
    expect(() => mysql.compile(first.node)).toThrow(/PostgreSQL\/SQLite only/);
  });

  it("throws for firstOf without an ordering", () => {
    expect(() => firstOf("authorName", { orderBy: [] })).toThrow(/needs an orderBy/);
  });

  it("throws inside over(), where the filter would be dropped", () => {
    expect(() => over(count().filter({ pinned: true }))).toThrow(/not supported/);
    expect(() => over(firstOf("authorName", { orderBy: ["id"] }))).toThrow(
      /use firstValue/,
    );
  });
});
