import { describe, expectTypeOf, it } from "vitest";
import {
  type AsyncSession,
  type InferModel,
  Model,
  type SyncResult,
  column,
  insert,
  join,
  select,
} from "../src/index.js";

class User extends Model {
  static override tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
}

type UserRow = InferModel<typeof User>;

declare const session: AsyncSession;

describe("AsyncResult is awaitable", () => {
  it("infers the row of the awaited result", async () => {
    const result = await session.execute(select(User));
    expectTypeOf(result).toEqualTypeOf<SyncResult<UserRow>>();
    expectTypeOf(result.all()).toEqualTypeOf<UserRow[]>();
    const joined = await session.execute(join(User, "u"));
    expectTypeOf(joined.all()).toEqualTypeOf<{ u: UserRow }[]>();
    const raw = await session.raw<{ n: number }>("SELECT 1 AS n");
    expectTypeOf(raw.one()).toEqualTypeOf<{ n: number }>();
  });

  it("keeps the result methods, and works where a promise-like does", async () => {
    expectTypeOf(session.execute(select(User)).all()).toEqualTypeOf<Promise<UserRow[]>>();
    expectTypeOf(
      session.execute(insert(User).values({ name: "a" })).rowsAffected(),
    ).toEqualTypeOf<Promise<number>>();
    const [first] = await Promise.all([session.execute(select(User))]);
    expectTypeOf(first).toEqualTypeOf<SyncResult<UserRow>>();
  });
});
