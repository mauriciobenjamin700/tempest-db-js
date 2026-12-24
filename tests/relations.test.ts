import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  BaseRepository,
  type InferModel,
  Model,
  type WithRelations,
  belongsTo,
  column,
  createEngine,
  hasMany,
  insert,
  loadRelations,
  select,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
  name = column.varchar(80).notNull();
}

class Post extends Model {
  static override tablename = "posts";
  id = column.integer().primaryKey();
  userId = column.integer().notNull();
  title = column.varchar(120).notNull();
}

type UserRow = InferModel<typeof User>;
type PostRow = InferModel<typeof Post>;

describe("relations — eager loading (real SQLite)", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    // biome-ignore lint/suspicious/noExplicitAny: driver access for DDL in tests.
    const driver = (engine as any).driver;
    await driver.execute(
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
      [],
    );
    await driver.execute(
      "CREATE TABLE posts (id INTEGER PRIMARY KEY, userId INTEGER NOT NULL, title TEXT NOT NULL)",
      [],
    );
    const s = engine.session();
    await s.execute(
      insert(User).values([
        { id: 1, name: "Ana" },
        { id: 2, name: "Beto" },
      ]),
    );
    await s.execute(
      insert(Post).values([
        { id: 10, userId: 1, title: "A1" },
        { id: 11, userId: 1, title: "A2" },
        { id: 12, userId: 2, title: "B1" },
      ]),
    );
  });

  it("hasMany attaches an array per base row (1 query, no N+1)", async () => {
    const s = engine.session();
    const users = await s.execute(select(User).orderBy("id")).all();
    const withPosts = await loadRelations(s, users, {
      posts: hasMany(() => Post, { localKey: "id", foreignKey: "userId" }),
    });

    expect(withPosts[0]?.name).toBe("Ana");
    expect(withPosts[0]?.posts.map((p: PostRow) => p.title)).toEqual(["A1", "A2"]);
    expect(withPosts[1]?.posts.map((p: PostRow) => p.title)).toEqual(["B1"]);
  });

  it("hasMany yields [] for a base row with no children", async () => {
    const s = engine.session();
    await s.execute(insert(User).values({ id: 3, name: "Cris" }));
    const users = await s.execute(select(User).where({ id: 3 })).all();
    const withPosts = await loadRelations(s, users, {
      posts: hasMany(() => Post, { localKey: "id", foreignKey: "userId" }),
    });
    expect(withPosts[0]?.posts).toEqual([]);
  });

  it("belongsTo attaches a single row or null", async () => {
    const s = engine.session();
    const posts = await s.execute(select(Post).orderBy("id")).all();
    const withAuthor = await loadRelations(s, posts, {
      author: belongsTo(() => User, { localKey: "userId", foreignKey: "id" }),
    });
    expect((withAuthor[0]?.author as UserRow | null)?.name).toBe("Ana");
    expect((withAuthor[2]?.author as UserRow | null)?.name).toBe("Beto");
  });

  it("result type is widened (compile-time check)", async () => {
    const s = engine.session();
    const users = await s.execute(select(User)).all();
    const withPosts = await loadRelations(s, users, {
      posts: hasMany(() => Post, { localKey: "id", foreignKey: "userId" }),
    });
    // Type assertion: posts is PostRow[]
    const _typed: WithRelations<
      UserRow,
      { posts: ReturnType<typeof hasMany<typeof Post>> }
    >[] = withPosts;
    expect(Array.isArray(_typed[0]?.posts)).toBe(true);
  });
});

class Station extends Model {
  static override tablename = "stations";
  id = column.bigInteger().primaryKey();
  openedAt = column.datetime();
  digest = column.blob();
}

class Reading extends Model {
  static override tablename = "readings";
  id = column.integer().primaryKey();
  stationId = column.integer();
  takenAt = column.datetime();
  digest = column.blob();
}

describe("relations — keys that JavaScript does not compare by value", () => {
  let engine: AsyncEngine;
  let stations: InferModel<typeof Station>[];
  let readings: InferModel<typeof Reading>[];
  let statements: string[];

  beforeEach(async () => {
    statements = [];
    engine = createEngine("sqlite://:memory:", {
      onQuery: ({ sql }) => {
        statements.push(sql);
      },
    });
    const { driver } = engine as unknown as { driver: AsyncDriver };
    for (const model of [Station, Reading]) {
      for (const stmt of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        "sqlite",
      )) {
        await driver.execute(stmt, []);
      }
    }
    const session = engine.session();
    stations = await new BaseRepository(Station, session).createMany([
      { id: 1n, openedAt: new Date(1_000), digest: new Uint8Array([1]) },
      { id: 2n, openedAt: null, digest: null },
    ]);
    readings = await new BaseRepository(Reading, session).createMany([
      { id: 10, stationId: 1, takenAt: new Date(1_000), digest: new Uint8Array([1]) },
      { id: 11, stationId: 1, takenAt: null, digest: null },
      { id: 12, stationId: null, takenAt: null, digest: null },
    ]);
  });

  it("matches an integer foreign key with a bigInteger primary key", async () => {
    const session = engine.session();
    const down = await loadRelations(session, stations, {
      readings: hasMany(() => Reading, { localKey: "id", foreignKey: "stationId" }),
    });
    expect(down.map((row) => row.readings.map((r: { id: number }) => r.id))).toEqual([
      [10, 11],
      [],
    ]);
    const up = await loadRelations(session, readings, {
      station: belongsTo(() => Station, { localKey: "stationId", foreignKey: "id" }),
    });
    expect(up.map((row) => row.station?.id ?? null)).toEqual([1n, 1n, null]);
  });

  it.each([
    ["Date", "openedAt", "takenAt"],
    ["Uint8Array", "digest", "digest"],
  ])("matches a %s key, and never a null one", async (_name, localKey, foreignKey) => {
    const loaded = await loadRelations(engine.session(), stations, {
      readings: hasMany(() => Reading, { localKey, foreignKey }),
    });
    expect(loaded.map((row) => row.readings.map((r: { id: number }) => r.id))).toEqual([
      [10],
      [],
    ]);
  });

  it("asks nothing when every key is null", async () => {
    statements.length = 0;
    const [row] = await loadRelations(engine.session(), readings.slice(2), {
      station: belongsTo(() => Station, { localKey: "stationId", foreignKey: "id" }),
    });
    expect(row?.station).toBeNull();
    expect(statements).toEqual([]);
  });

  it("names a key the rows do not carry", async () => {
    await expect(
      loadRelations(engine.session(), stations, {
        readings: hasMany(() => Reading, { localKey: "idd", foreignKey: "stationId" }),
      }),
    ).rejects.toThrow(/"readings".*"idd"/);
  });

  it("splits a key list over the parameter limit", async () => {
    const rows = Array.from({ length: 70_000 }, (_, i) => ({ id: i + 1 }));
    statements.length = 0;
    const loaded = await loadRelations(engine.session(), rows, {
      readings: hasMany(() => Reading, { localKey: "id", foreignKey: "stationId" }),
    });
    expect(loaded[0]?.readings).toHaveLength(2);
    expect(loaded[69_999]?.readings).toEqual([]);
    expect(statements).toHaveLength(3);
  });
});
