/**
 * What a write puts in the statement: which keys count as given, how each value is
 * converted, and which table and column it lands on.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  Model,
  aliased,
  col,
  column,
  createEngine,
  customType,
  del,
  getDialect,
  insert,
  join,
  select,
  sql,
  unionAll,
  update,
} from "../src/index.js";

const money = customType<{ cents: number }, number>({
  base: () => column.integer(),
  toDb: (value) => value.cents * 10,
  fromDb: (value) => ({ cents: value / 10 }),
});

const cents = (value: number): { cents: number } => ({ cents: value });

class Wallet extends Model {
  static override tablename = "wallets";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  ownerName = column.text().notNull().default("nobody");
  openBalance = money().default(cents(3) as never);
  limitAmount = money().onUpdate(cents(4));
  touchedAt = column.integer().onUpdate(sql.raw("99"));
}

class Archive extends Model {
  static override tablename = "archives";
  id = column.integer().primaryKey();
  amount = column.integer();
  label = column.text();
}

class Source extends Model {
  static override tablename = "sources";
  static override naming = "snake_case" as const;
  id = column.integer().primaryKey();
  label = column.text();
  amount = column.integer();
}

type DialectName = "sqlite" | "postgresql" | "mysql";

function compile(builder: unknown, dialect: DialectName = "postgresql") {
  return getDialect(dialect).compile((builder as { node: never }).node);
}

describe("writes — what reaches the statement", () => {
  let engine: AsyncEngine;

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    for (const ddl of [
      "CREATE TABLE wallets (id INTEGER PRIMARY KEY, owner_name TEXT NOT NULL DEFAULT 'nobody', open_balance INTEGER DEFAULT 30, limit_amount INTEGER, touched_at INTEGER)",
      "CREATE TABLE archives (id INTEGER PRIMARY KEY, amount INTEGER, label TEXT)",
      "CREATE TABLE sources (label TEXT, amount INTEGER, id INTEGER PRIMARY KEY)",
      "INSERT INTO sources (id, label, amount) VALUES (1, 'a', 10), (2, 'b', 20)",
    ]) {
      await session.raw(ddl).all();
    }
  });

  describe("undefined is a key that was not given", () => {
    const missing = undefined as never;

    it("leaves a defaulted column to its default", async () => {
      const row = await engine
        .session()
        .execute(
          insert(Wallet)
            .values({ id: 1, ownerName: missing, openBalance: missing })
            .returning(["ownerName", "openBalance"]),
        )
        .one();
      expect(row).toEqual({ ownerName: "nobody", openBalance: cents(3) });
    });

    it("does not make the rows of a multi-row insert disagree", () => {
      const query = insert(Wallet).values([{ id: 1, ownerName: missing }, { id: 2 }]);
      expect(compile(query).sql).toBe('INSERT INTO "wallets" ("id") VALUES ($1), ($2)');
    });

    it("leaves a column out of set() and keeps its onUpdate", () => {
      const query = update(Wallet)
        .set({ ownerName: "x", openBalance: missing, touchedAt: missing })
        .where({ id: 1 });
      expect(compile(query).sql).toBe(
        'UPDATE "wallets" SET "owner_name" = $1, "limit_amount" = $2, "touched_at" = 99 WHERE "id" = $3',
      );
    });

    it("leaves a column out of the patch of an upsert", () => {
      const query = insert(Archive)
        .values({ id: 1, amount: 1 })
        .onConflictDoUpdate(["id"], { amount: 2, label: missing });
      expect(compile(query).sql).toContain('DO UPDATE SET "amount" = $3');
      expect(compile(query).params).toEqual([1, 1, 2]);
    });
  });

  describe("conversion", () => {
    it("converts the patch of an upsert and applies onUpdate", async () => {
      const query = insert(Wallet)
        .values({ id: 1, openBalance: cents(1) })
        .onConflictDoUpdate(["id"], { openBalance: cents(2) });
      expect(compile(query).sql).toContain(
        'DO UPDATE SET "open_balance" = $3, "limit_amount" = $4, "touched_at" = 99',
      );
      expect(compile(query).params).toEqual([1, 10, 20, 40]);
      const session = engine.session();
      await session.execute(query).rowsAffected();
      await session.execute(query).rowsAffected();
      expect(await session.execute(select(Wallet)).one()).toEqual({
        id: 1,
        ownerName: "nobody",
        openBalance: cents(2),
        limitAmount: cents(4),
        touchedAt: 99,
      });
    });

    it("lets the patch of an upsert override onUpdate", () => {
      const query = insert(Wallet)
        .values({ id: 1 })
        .onConflictDoUpdate(["id"], { touchedAt: 5, limitAmount: null });
      expect(compile(query).params).toEqual([1, 5, null]);
    });

    it("converts a literal onUpdate", () => {
      const query = update(Wallet).set({ ownerName: "x" }).where({ id: 1 });
      expect(compile(query).params).toEqual(["x", 40, 1]);
    });
  });

  describe("nothing to write", () => {
    it("refuses an update with no column", () => {
      expect(() => compile(update(Archive).set({}).where({ id: 1 }))).toThrow(
        /"archives".*nothing to set/,
      );
      expect(() =>
        compile(
          update(Archive)
            .set({ label: undefined as never })
            .where({ id: 1 }),
        ),
      ).toThrow(/nothing to set/);
    });

    it("refuses an upsert with no column, naming the alternative", () => {
      expect(() =>
        insert(Archive).values({ id: 1 }).onConflictDoUpdate(["id"], {}),
      ).toThrow(/onConflictDoNothing/);
    });

    it("refuses an insert with no row", () => {
      expect(() => compile(insert(Archive).values([]))).toThrow(/"archives".*no row/);
      expect(() => compile(insert(Archive))).toThrow(/"archives".*no row/);
    });

    it("inserts a row of defaults", async () => {
      for (const dialect of ["sqlite", "postgresql"] as const) {
        expect(compile(insert(Wallet).values({}).returning(["id"]), dialect).sql).toBe(
          'INSERT INTO "wallets" DEFAULT VALUES RETURNING "id"',
        );
      }
      expect(compile(insert(Wallet).values({}), "mysql").sql).toBe(
        "INSERT INTO `wallets` () VALUES ()",
      );
      const row = await engine
        .session()
        .execute(insert(Wallet).values({}).returning())
        .one();
      expect(row).toMatchObject({ id: 1, ownerName: "nobody", openBalance: cents(3) });
    });

    it("refuses several rows of defaults, and defaults with a conflict on SQLite", () => {
      expect(() => compile(insert(Wallet).values([{}, {}]))).toThrow(/one at a time/);
      const upsert = insert(Wallet).values({}).onConflictDoNothing(["id"]);
      expect(compile(upsert).sql).toBe(
        'INSERT INTO "wallets" DEFAULT VALUES ON CONFLICT ("id") DO NOTHING',
      );
      expect(() => compile(upsert, "sqlite")).toThrow(/DEFAULT VALUES/);
    });
  });

  describe("returning from a write with a second table", () => {
    it("names the written table on PostgreSQL", () => {
      const query = update(Archive)
        .set({ label: col("s.label") })
        .from(Source, "s")
        .where({ id: col("s.id") });
      expect(compile(query.returning()).sql).toContain(' RETURNING "archives".*');
      expect(compile(query.returning(["id", "label"])).sql).toContain(
        ' RETURNING "archives"."id", "archives"."label"',
      );
      expect(
        compile(
          del(Archive)
            .using(Source, "s")
            .where({ id: col("s.id") })
            .returning(),
        ).sql,
      ).toContain(' RETURNING "archives".*');
    });

    it("leaves the names bare on SQLite, which only returns the written table", async () => {
      const session = engine.session();
      await session.execute(insert(Archive).values({ id: 1, amount: 0 })).rowsAffected();
      const query = update(Archive)
        .set({ label: col("s.label") })
        .from(Source, "s")
        .where({ id: col("s.id") });
      expect(await session.execute(query.returning()).all()).toEqual([
        { id: 1, amount: 0, label: "a" },
      ]);
      expect(await session.execute(query.returning(["id", "label"])).all()).toEqual([
        { id: 1, label: "a" },
      ]);
    });
  });

  describe("an aliased model", () => {
    it("is read under the alias but from its own table", () => {
      const query = update(Archive)
        .set({ label: col("s.label") })
        .from(aliased(Source, "other"), "s")
        .where({ id: col("s.id") });
      expect(compile(query).sql).toContain('FROM "sources" AS "s"');
    });

    it("cannot be written to", () => {
      const alias = aliased(Archive, "sub");
      for (const write of [() => insert(alias), () => update(alias), () => del(alias)]) {
        expect(write).toThrow(/"sub" is an alias of "archives"/);
      }
    });
  });

  describe("INSERT ... SELECT", () => {
    it("matches the projection to the target columns by name", async () => {
      const session = engine.session();
      await session
        .execute(insert(Archive).fromSelect(["id", "amount", "label"], select(Source)))
        .rowsAffected();
      expect(await session.execute(select(Archive).orderBy("id")).all()).toEqual([
        { id: 1, amount: 10, label: "a" },
        { id: 2, amount: 20, label: "b" },
      ]);
    });

    it("matches a join, an expression and a combined query too", () => {
      const target = ["amount", "id"] as const;
      const flat = join(Source, "s")
        .innerJoin(Archive, "a", { "s.id": "a.id" })
        .pick("a");
      expect(
        compile(insert(Archive).fromSelect(["label", "id", "amount"], flat)).sql,
      ).toContain('SELECT "a"."label" AS "label", "a"."id" AS "id", "a"."amount"');
      expect(
        compile(
          insert(Archive).fromSelect(
            target,
            select(Source, ["id"]).compute({ amount: col("amount") }),
          ),
        ).sql,
      ).toContain('SELECT "amount" AS "amount", "id" FROM');
      expect(
        compile(
          insert(Archive).fromSelect(
            target,
            unionAll(select(Source, ["id", "amount"]), select(Source, ["id", "amount"])),
          ),
        ).sql,
      ).toBe(
        'INSERT INTO "archives" ("amount", "id") SELECT "amount", "id" FROM "sources" UNION ALL SELECT "amount", "id" FROM "sources"',
      );
    });

    it("refuses a query whose columns are not the target's", () => {
      expect(() => insert(Archive).fromSelect(["id", "amount"], select(Source))).toThrow(
        /fromSelect.*"label"/,
      );
      expect(() =>
        insert(Archive).fromSelect(["id", "amount"], select(Source, ["id"]) as never),
      ).toThrow(/fromSelect.*"amount"/);
    });

    it("keeps the conflict clause", async () => {
      const session = engine.session();
      await session.execute(insert(Archive).values({ id: 1, amount: 0 })).rowsAffected();
      const copy = insert(Archive).fromSelect(
        ["id", "amount"],
        select(Source, ["id", "amount"]),
      );
      expect(compile(copy.onConflictDoNothing(["id"])).sql).toBe(
        'INSERT INTO "archives" ("id", "amount") SELECT "id", "amount" FROM "sources" ON CONFLICT ("id") DO NOTHING',
      );
      expect(await session.execute(copy.onConflictDoNothing(["id"])).rowsAffected()).toBe(
        1,
      );
      expect(
        await session
          .execute(
            copy.onConflictDoUpdate(
              ["id"],
              { amount: sql.excluded("amount") },
              { updateWhere: { amount: { lt: 5 } } },
            ),
          )
          .rowsAffected(),
      ).toBe(1);
      expect(
        await session.execute(select(Archive, ["amount"]).orderBy("id")).all(),
      ).toEqual([{ amount: 10 }, { amount: 20 }]);
    });

    it("is replaced by a later values()", () => {
      const query = insert(Archive)
        .fromSelect(["id"], select(Source, ["id"]))
        .values({ id: 7 });
      expect(compile(query).sql).toBe('INSERT INTO "archives" ("id") VALUES ($1)');
    });
  });
});
