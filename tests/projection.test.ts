/**
 * Queries that another statement reads by position, by a single column or under a new
 * name: a set operation, a CTE body, a subquery operand, a picked join.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  Model,
  aliased,
  attachCte,
  col,
  column,
  count,
  createEngine,
  cte,
  except,
  getDialect,
  insert,
  join,
  max,
  over,
  rowNumber,
  scalar,
  select,
  sum,
  union,
  unionAll,
} from "../src/index.js";

class Post extends Model {
  static override tablename = "posts";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  authorId = column.integer().notNull();
  createdAt = column.datetime().notNull();
}

/** The same columns as `Post`, declared in another order and named differently. */
class Note extends Model {
  static override tablename = "notes";
  createdAt = column.datetime().notNull();
  id = column.integer().primaryKey();
  authorId = column.integer().notNull();
}

const at = (second: number): Date => new Date(second * 1000);

function compile(
  builder: unknown,
  dialect: "sqlite" | "postgresql" | "mysql" = "postgresql",
) {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

describe("projection — columns paired by position", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    for (const ddl of [
      "CREATE TABLE posts (created_at TEXT NOT NULL, author_id INTEGER NOT NULL, id INTEGER PRIMARY KEY)",
      'CREATE TABLE notes ("createdAt" TEXT NOT NULL, "id" INTEGER PRIMARY KEY, "authorId" INTEGER NOT NULL)',
    ]) {
      await session.raw(ddl).all();
    }
    await session
      .execute(
        insert(Post).values([
          { id: 1, authorId: 10, createdAt: at(3) },
          { id: 2, authorId: 10, createdAt: at(1) },
          { id: 3, authorId: 20, createdAt: at(2) },
        ]),
      )
      .rowsAffected();
    await session
      .execute(
        insert(Note).values([
          { id: 4, authorId: 10, createdAt: at(5) },
          { id: 5, authorId: 30, createdAt: at(4) },
        ]),
      )
      .rowsAffected();
  });

  describe("set operations", () => {
    it("pairs the columns of the branches by name", async () => {
      const feed = union(
        select(Post, ["id", "authorId"]).where({ id: 1 }),
        select(Note, ["authorId", "id"]).where({ id: 4 }),
      );
      expect(compile(feed).sql).toContain('UNION SELECT "id", "authorId" FROM "notes"');
      expect(await engine.session().execute(feed.orderBy("id")).all()).toEqual([
        { id: 1, authorId: 10 },
        { id: 4, authorId: 10 },
      ]);
    });

    it("spells out the columns of a whole row", async () => {
      const feed = union(select(Post), select(Note)).orderBy("createdAt");
      expect(compile(feed).sql).toBe(
        'SELECT "id", "author_id", "created_at" FROM "posts" UNION SELECT "id", "authorId", "createdAt" FROM "notes" ORDER BY "created_at" ASC',
      );
      expect((await engine.session().execute(feed).all())[0]).toEqual({
        id: 2,
        authorId: 10,
        createdAt: at(1),
      });
    });

    it("keeps the parameters of a reordered projection in place", () => {
      const branch = (model: typeof Post) =>
        select(model, ["id"]).compute({ late: col("authorId") });
      const feed = unionAll(
        branch(Post).where({ id: 7 }),
        select(Post, [])
          .compute({ late: col("authorId"), id: col("id") })
          .where({ id: 8 }),
      );
      expect(compile(feed).sql).toBe(
        'SELECT "id", "author_id" AS "late" FROM "posts" WHERE "id" = $1 UNION ALL SELECT "id" AS "id", "author_id" AS "late" FROM "posts" WHERE "id" = $2',
      );
    });

    it("refuses branches with different columns", () => {
      expect(() =>
        union(select(Post, ["id"]), select(Note, ["id", "authorId"]) as never),
      ).toThrow(/union\(\).*"authorId"/);
      expect(() =>
        except(select(Post, ["id", "authorId"]), select(Note, ["id"]) as never),
      ).toThrow(/except\(\).*"authorId"/);
    });

    it("coerces the aggregates of the branches", async () => {
      const perAuthor = (model: typeof Post) =>
        select(model).aggregate(["authorId"], { n: count(), last: max("createdAt") });
      const query = union(perAuthor(Post), perAuthor(Note as never)).orderBy("n", "desc");
      const rows = await engine.session().execute(query).all();
      expect(rows[0]).toEqual({ authorId: 10, n: 2, last: at(3) });
      expect(rows).toHaveLength(4);
    });

    it("runs a branch with its own limit or offset on SQLite", async () => {
      const latest = union(
        select(Post, ["id"]).orderBy("createdAt", "desc").limit(1),
        select(Note, ["id"]).orderBy("createdAt", "desc").limit(1),
      );
      expect(compile(latest).sql).toMatch(/^\(SELECT .* UNION \(SELECT/);
      expect(await engine.session().execute(latest.orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 4 },
      ]);
      expect(
        compile(union(select(Post, ["id"]).offset(1), select(Note, ["id"]))).sql,
      ).toMatch(/^\(SELECT .* OFFSET \$1\) UNION/);
    });

    it("moves the WITH of a branch to the front of the statement", async () => {
      const late = cte("late", Post, select(Post).where({ createdAt: { gte: at(2) } }));
      const query = union(
        late.select(["id"]),
        select(Note, ["id"]).where({ id: 5 }),
        late.select(["id"]).where({ id: 1 }),
      );
      expect(compile(query).sql).toMatch(
        /^WITH "late" AS \(SELECT \* FROM "posts" WHERE [^)]*\) SELECT "id" FROM "late" UNION/,
      );
      expect(await engine.session().execute(query.orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 3 },
        { id: 5 },
      ]);
      const attached = attachCte(
        union(select(late.model, ["id"]), select(Note, ["id"])),
        late.node,
      );
      expect(await engine.session().execute(attached.orderBy("id")).all()).toHaveLength(
        4,
      );
    });

    it("refuses two WITH entries under one name", () => {
      const named = (id: number) => cte("same", Post, select(Post).where({ id }));
      expect(() => union(named(1).select(), named(2).select())).toThrow(/"same"/);
    });
  });

  describe("a picked join", () => {
    it("labels the columns the way the table does", async () => {
      const picked = join(Post, "p")
        .innerJoin(Post, "q", { "p.authorId": "q.authorId" })
        .where({ "q.id": 1 })
        .pick("p");
      expect(compile(picked).sql).toContain(
        'SELECT "p"."id" AS "id", "p"."author_id" AS "author_id", "p"."created_at" AS "created_at"',
      );
      const rows = await engine.session().execute(picked.orderBy("p.id")).all();
      expect(rows).toEqual([
        { id: 1, authorId: 10, createdAt: at(3) },
        { id: 2, authorId: 10, createdAt: at(1) },
      ]);
    });

    it("refuses a join with no condition", () => {
      expect(() => join(Post, "p").innerJoin(Note, "n", {})).toThrow(/"n".*condition/);
    });
  });

  describe("a CTE", () => {
    it("reads from itself when the body's model is an alias", () => {
      const named = cte("named", aliased(Post, "p"), select(aliased(Post, "p")));
      expect(compile(named.select()).sql).toBe(
        'WITH "named" AS (SELECT * FROM "posts" AS "p") SELECT * FROM "named"',
      );
    });

    it("gives its columns the names its model reads", async () => {
      const totals = cte(
        "totals",
        PostTotals,
        select(Post).aggregate(["authorId"], {
          postCount: count(),
        }),
      );
      expect(compile(totals.select()).sql).toBe(
        'WITH "totals" ("author_id", "post_count") AS (SELECT "author_id", COUNT(*) AS "postCount" FROM "posts" GROUP BY "author_id") SELECT * FROM "totals"',
      );
      expect(
        await engine
          .session()
          .execute(totals.select().where({ postCount: 2 }))
          .all(),
      ).toEqual([{ authorId: 10, postCount: 2 }]);
      const renamed = cte("renamed", Post, select(Note));
      expect(compile(renamed.select()).sql).toContain(
        '"renamed" ("created_at", "id", "author_id") AS (SELECT "createdAt", "id", "authorId" FROM "notes")',
      );
      expect(
        await engine
          .session()
          .execute(renamed.select().where({ id: 5 }))
          .all(),
      ).toEqual([{ id: 5, authorId: 30, createdAt: at(4) }]);
    });
  });

  it("aliases an alias from the table underneath", () => {
    const twice = aliased(aliased(Post, "a"), "b");
    expect(compile(select(twice)).sql).toBe('SELECT * FROM "posts" AS "b"');
  });

  describe("a subquery operand", () => {
    it("projects one column of a grouped query", async () => {
      const busy = select(Post)
        .aggregate(["authorId"], { n: count() })
        .having({ n: { gt: 1 } })
        .orderBy("n", "desc")
        .asSubquery("authorId");
      const query = select(Post, ["id"]).where({ authorId: { in: busy } });
      expect(compile(query).sql).toContain(
        'IN (SELECT "author_id" FROM "posts" GROUP BY "author_id" HAVING COUNT(*) > $1 ORDER BY COUNT(*) DESC)',
      );
      expect(await engine.session().execute(query.orderBy("id")).all()).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
    });

    it("projects an alias, or one column beside a computed one", async () => {
      const latest = select(Post)
        .aggregate([], { at: max("createdAt") })
        .asSubquery("at");
      expect(
        await engine
          .session()
          .execute(select(Post, ["id"]).where(col("createdAt").eq(scalar(latest))))
          .all(),
      ).toEqual([{ id: 1 }]);
      const ranked = select(Post)
        .compute({
          place: over(rowNumber(), { partitionBy: [], orderBy: [["id", "desc"]] }),
        })
        .orderBy("place")
        .limit(1)
        .asSubquery("id");
      expect(
        await engine
          .session()
          .execute(select(Post, ["id"]).where({ id: { in: ranked } }))
          .all(),
      ).toEqual([{ id: 3 }]);
    });

    it("refuses a column a grouped query does not have", () => {
      expect(() =>
        select(Post).aggregate(["authorId"], { n: count() }).asSubquery("id"),
      ).toThrow(/"id".*grouped/);
    });
  });

  describe("what a select projects", () => {
    it("projects only the computed expressions of an empty column list", () => {
      expect(compile(select(Post, []).compute({ x: col("id") })).sql).toBe(
        'SELECT "id" AS "x" FROM "posts"',
      );
      expect(() => compile(select(Post, []))).toThrow(/"posts".*projects nothing/);
    });

    it("projects the grouped columns when there is no aggregate", async () => {
      const authors = select(Post).aggregate(["authorId"], {}).orderBy("authorId");
      expect(compile(authors).sql).toBe(
        'SELECT "author_id" FROM "posts" GROUP BY "author_id" ORDER BY "author_id" ASC',
      );
      expect(await engine.session().execute(authors).all()).toEqual([
        { authorId: 10 },
        { authorId: 20 },
      ]);
    });

    it("skips rows with no limit on SQLite", async () => {
      const session = engine.session();
      const rest = select(Post, ["id"]).orderBy("id").offset(1);
      expect(compile(rest).sql).toMatch(/ORDER BY "id" ASC OFFSET \$1$/);
      expect(compile(rest, "sqlite").sql).toMatch(/LIMIT -1 OFFSET \?$/);
      expect(await session.execute(rest).all()).toEqual([{ id: 2 }, { id: 3 }]);
      const joined = join(Post, "p")
        .innerJoin(Post, "q", { "p.id": "q.id" })
        .pick("p")
        .orderBy("p.id")
        .offset(2);
      expect(await session.execute(joined).all()).toHaveLength(1);
      expect(
        await session
          .execute(
            union(select(Post, ["id"]), select(Note, ["id"]))
              .orderBy("id")
              .offset(4),
          )
          .all(),
      ).toEqual([{ id: 5 }]);
    });
  });

  it("orders by the sum of a union branch", () => {
    const query = unionAll(
      select(Post).aggregate(["authorId"], { total: sum("id") }),
      select(Note).aggregate(["authorId"], { total: sum("id") }),
    ).orderBy("total");
    expect(compile(query).sql).toContain('ORDER BY "total" ASC');
  });
});

class PostTotals extends Model {
  static override tablename = "post_totals";
  static override naming = "snake_case" as const;
  authorId = column.integer().primaryKey();
  postCount = column.integer().notNull();
}
