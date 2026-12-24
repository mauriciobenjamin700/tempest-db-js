/**
 * What a condition means when it is empty, or when a builder gets more than one.
 *
 * Both used to widen the statement without a trace: an empty `or()` compiled to no
 * WHERE at all, and a second `.where()` replaced the first.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  BaseRepository,
  Model,
  and,
  caseWhen,
  column,
  count,
  createEngine,
  del,
  getDialect,
  insert,
  join,
  not,
  or,
  select,
  update,
  val,
} from "../src/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
  name = column.text();
  age = column.integer();
}

function compile(builder: unknown, dialect: "sqlite" | "postgresql" = "postgresql") {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

describe("conditions — composition", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session
      .raw("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER)")
      .all();
    await session
      .execute(
        insert(User).values([
          { id: 1, name: "a", age: 10 },
          { id: 2, name: "b", age: 20 },
          { id: 3, name: "a", age: 30 },
        ]),
      )
      .all();
  });

  const ids = async (query: ReturnType<typeof select<typeof User>>): Promise<number[]> =>
    (await engine.session().execute(query.orderBy("id")).all()).map((row) => row.id);

  it("ANDs a second where with the first", async () => {
    expect(await ids(select(User).where({ name: "a" }).where({ age: 30 }))).toEqual([3]);
    expect(await ids(select(User).where({ name: "a" }).where({ id: 2 }))).toEqual([]);
  });

  it("ANDs a second where on update and delete", async () => {
    const session = engine.session();
    expect(
      await session
        .execute(del(User).where({ name: "a" }).where({ id: 2 }))
        .rowsAffected(),
    ).toBe(0);
    expect(
      await session
        .execute(
          update(User)
            .set({ age: 0 })
            .where({ name: "a" })
            .where({ id: { gt: 1 } }),
        )
        .rowsAffected(),
    ).toBe(1);
  });

  it("ANDs a second where on a join, and a second having", () => {
    const joined = join(User, "a")
      .innerJoin(User, "b", { "a.id": "b.age" })
      .where({ "a.id": 1 })
      .where({ "b.id": 2 });
    expect(compile(joined).sql).toContain('WHERE ("a"."id" = $1) AND ("b"."id" = $2)');
    const grouped = select(User)
      .aggregate(["name"], { n: count() })
      .having({ n: { gt: 1 } })
      .having({ name: "a" });
    expect(compile(grouped).sql).toContain('HAVING (COUNT(*) > $1) AND ("name" = $2)');
  });

  it("or() with no part matches nothing, like an empty IN", async () => {
    const wanted: number[] = [];
    expect(await ids(select(User).where(or(...wanted.map((id) => ({ id })))))).toEqual(
      [],
    );
    expect(
      await engine
        .session()
        .execute(del(User).where(or(...wanted.map((id) => ({ id })))))
        .rowsAffected(),
    ).toBe(0);
  });

  it("and() with no part, and an empty object, match everything", async () => {
    expect(await ids(select(User).where(and()))).toEqual([1, 2, 3]);
    expect(await ids(select(User).where({}))).toEqual([1, 2, 3]);
    expect(await ids(select(User).where(and({}, { id: 1 })))).toEqual([1]);
  });

  it("not() of a condition that is always true matches nothing", async () => {
    expect(await ids(select(User).where(not({})))).toEqual([]);
    expect(await ids(select(User).where(not(and())))).toEqual([]);
    expect(await ids(select(User).where(not(or())))).toEqual([1, 2, 3]);
  });

  it("a part that is always true makes the whole or() always true", async () => {
    expect(await ids(select(User).where(or({ id: 1 }, {})))).toEqual([1, 2, 3]);
    expect(await ids(select(User).where(or({ id: 1 }, or())))).toEqual([1]);
  });

  it("renders an always-true CASE condition instead of an empty one", async () => {
    const rows = await engine
      .session()
      .execute(
        select(User, ["id"])
          .compute({ x: caseWhen([[{}, val("hit")]], val("miss")) })
          .where({ id: 1 }),
      )
      .all();
    expect(rows).toEqual([{ id: 1, x: "hit" }]);
  });

  it("refuses a write whose where compiles to nothing", () => {
    for (const nothing of [{}, and(), or({}, { id: 1 })]) {
      expect(() => compile(del(User).where(nothing))).toThrow(/unguarded\(\)/);
      expect(() => compile(update(User).set({ age: 1 }).where(nothing))).toThrow(
        /unguarded\(\)/,
      );
    }
  });

  it("lets unguarded() accept a where that turned out empty", () => {
    expect(compile(del(User).unguarded()).sql).toBe('DELETE FROM "users"');
    expect(compile(del(User).where({}).unguarded()).sql).toBe('DELETE FROM "users"');
    expect(compile(update(User).set({ age: 1 }).where({}).unguarded()).sql).toBe(
      'UPDATE "users" SET "age" = $1',
    );
  });

  it("refuses an empty filter on a repository write", async () => {
    const repo = new BaseRepository(User, engine.session());
    await expect(repo.delete({})).rejects.toThrow(/unguarded\(\)/);
    await expect(repo.update({}, { age: 1 })).rejects.toThrow(/unguarded\(\)/);
    expect(await repo.count()).toBe(3);
  });
});
