/**
 * The repository's batch writes, ordering and filters, on every database the
 * package focuses on. PostgreSQL runs when `TEST_DATABASE_URL` is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  InvalidCursor,
  Model,
  TenantScopedRepository,
  col,
  column,
  createEngine,
  or,
  val,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class Note extends Model {
  static override tablename = "batch_notes";
  static override naming = "snake_case" as const;
  static override tableArgs = () => [
    { kind: "unique", columns: ["externalId"] } as const,
  ];
  id = column.integer().primaryKey();
  externalId = column.text().notNull();
  tenantId = column.text().notNull();
  seq = column.integer().notNull().unique();
  writtenAt = column.timestamp({ timezone: true }).notNull();
}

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

/** A note whose instant is shared by five others, the way whole seconds are. */
const note = (id: number, tenantId = "a") => ({
  id,
  externalId: `x${id}`,
  tenantId,
  seq: 1000 - id,
  writtenAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(id / 6))),
});

describe.each(targets)("repository batches on $name", ({ url, dialect }) => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;
  let notes: BaseRepository<typeof Note>;
  const statements: string[] = [];

  beforeAll(async () => {
    engine = createEngine(url, {
      onQuery: ({ sql }) => {
        statements.push(sql);
      },
    });
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS batch_notes", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(Note) },
      dialect,
    )) {
      await driver.execute(stmt, []);
    }
    session = engine.session();
    notes = new BaseRepository(Note, session);
  });

  beforeEach(async () => {
    await driver.execute("DELETE FROM batch_notes", []);
    statements.length = 0;
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS batch_notes", []);
    await engine.close();
  });

  it("counts in the database, in one row", async () => {
    await notes.createMany([note(1), note(2), note(3)]);
    statements.length = 0;
    expect(await notes.count()).toBe(3);
    expect(await notes.count({ id: { gt: 1 } })).toBe(2);
    expect(await notes.count({ id: 99 })).toBe(0);
    expect(statements.every((text) => text.startsWith("SELECT COUNT(*)"))).toBe(true);
  });

  it("takes a composed condition wherever it takes the object form", async () => {
    await notes.createMany([note(1), note(2), note(3)]);
    const either = or<{ id: number }>({ id: 1 }, { id: 3 });
    expect(await notes.count(either)).toBe(2);
    expect((await notes.list(either)).map((row) => row.id).sort()).toEqual([1, 3]);
    expect((await notes.first(col("id").eq(val(2))))?.id).toBe(2);
    expect(await notes.exists(col("id").gt(val(3)))).toBe(false);
    expect((await notes.paginate({ filters: either })).total).toBe(2);
    expect((await notes.cursorPaginate({ filters: either })).items).toHaveLength(2);
    expect(await notes.update(either, { tenantId: "z" })).toBe(2);
    expect(await notes.delete(either)).toBe(2);
    expect(await notes.count()).toBe(1);
  });

  it.each([true, false])("pages by several columns, ascending=%s", async (ascending) => {
    await notes.createMany(Array.from({ length: 23 }, (_, i) => note(i + 1)));
    const seen: { at: number; seq: number }[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = await notes.cursorPaginate({
        cursor,
        limit: 4,
        orderBy: ["writtenAt", "seq"],
        ascending,
      });
      seen.push(
        ...page.items.map((row) => ({ at: row.writtenAt.getTime(), seq: row.seq })),
      );
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const sign = ascending ? 1 : -1;
    const expected = [...seen].sort((a, b) => sign * (a.at - b.at || a.seq - b.seq));
    expect(seen).toEqual(expected);
    expect(new Set(seen.map((row) => row.seq)).size).toBe(23);
  });

  it("bounds the leading column on its own, and drops the tie-break a unique one makes", async () => {
    await notes.createMany([note(1), note(2), note(3)]);
    const first = await notes.cursorPaginate({
      limit: 1,
      orderBy: ["writtenAt", "seq"],
    });
    statements.length = 0;
    await notes.cursorPaginate({
      limit: 1,
      orderBy: ["writtenAt", "seq"],
      cursor: first.nextCursor,
    });
    const text = (statements[0] ?? "")
      .replace(/CAST\(CAST\(\$\d+ AS TEXT\) AS TIMESTAMP WITH TIME ZONE\)|\$\d+/g, "?")
      .replace(/CAST\(\? AS TEXT\)/g, "?")
      .replace(/[()]/g, "");
    expect(text).toContain('"written_at" <= ? AND "written_at" < ? OR "seq" < ?');
    expect(text).toContain('ORDER BY "written_at" DESC, "seq" DESC LIMIT');
  });

  it.each([
    ["no keys", { v: 1 }],
    ["a null in place of the keys", { v: 1, k: null }],
    ["an instant that is not one", { v: 1, k: { writtenAt: "soon", seq: 1 } }],
    ["an object in place of a value", { v: 1, k: { writtenAt: {}, seq: 1 } }],
  ])("refuses a cursor with %s", async (_name, payload) => {
    const cursor = Buffer.from(JSON.stringify(payload)).toString("base64url");
    await expect(
      notes.cursorPaginate({ cursor, orderBy: ["writtenAt", "seq"] }),
    ).rejects.toThrow(InvalidCursor);
  });

  it("skips the rows already stored and reports how many went in", async () => {
    const options = { conflictColumns: ["externalId"] } as const;
    expect(await notes.bulkInsertIgnore([], options)).toBe(0);
    expect(await notes.bulkInsertIgnore([note(1), note(2)], options)).toBe(2);
    const again = [{ ...note(1), id: 50, seq: 50 }, note(3)];
    expect(await notes.bulkInsertIgnore(again, options)).toBe(1);
    expect((await notes.list()).map((row) => row.id).sort()).toEqual([1, 2, 3]);
    await expect(
      notes.bulkInsertIgnore([note(4)], { conflictColumns: [] }),
    ).rejects.toThrow(/at least one conflict column/);
  });

  it("splits a batch over the parameter limit, and stores all of it or nothing", async () => {
    const rows = Array.from({ length: 7000 }, (_, i) => note(i + 1));
    const options = { conflictColumns: ["externalId"] } as const;
    expect(await notes.bulkInsertIgnore(rows, options)).toBe(7000);
    expect(statements.filter((text) => text.startsWith("INSERT"))).toHaveLength(2);

    await driver.execute("DELETE FROM batch_notes", []);
    const broken = [...rows.slice(0, -1), { ...note(7000), seq: 999 }];
    await expect(notes.bulkInsertIgnore(broken, options)).rejects.toThrow();
    expect(await notes.count()).toBe(0);
  });

  it("keeps a tenant's upsert and insert inside the tenant", async () => {
    await notes.create(note(1, "theirs"));
    const mine = new TenantScopedRepository(Note, session, {
      column: "tenantId",
      id: "mine",
    });
    const { tenantId: _one, ...first } = note(1);
    const { tenantId: _two, ...second } = note(2);
    const options = { conflictColumns: ["externalId"] as const };

    const written = await mine.bulkUpsert(
      [{ ...first, seq: 5 }, second] as never,
      options,
    );
    expect(written.map((row) => [row.id, row.tenantId])).toEqual([[2, "mine"]]);
    expect(await notes.getById(1)).toEqual(note(1, "theirs"));

    const [updated] = await mine.bulkUpsert([{ ...second, seq: 7 }] as never, options);
    expect(updated?.seq).toBe(7);

    const { tenantId: _three, ...third } = note(3);
    expect(await mine.bulkInsertIgnore([third] as never, options)).toBe(1);
    expect((await notes.getById(3)).tenantId).toBe("mine");
    await expect(mine.bulkUpsert([note(4, "theirs")], options)).rejects.toThrow(
      /Refusing to write/,
    );
  });
});

describe("a cursor over a null key", () => {
  it("compares with IS NULL, since nothing is less than null", async () => {
    class Task extends Model {
      static override tablename = "cursor_tasks";
      id = column.integer().primaryKey();
      due = column.integer();
    }
    const engine = createEngine("sqlite://:memory:");
    const { driver } = engine as unknown as { driver: AsyncDriver };
    await driver.execute(
      "CREATE TABLE cursor_tasks (id INTEGER PRIMARY KEY, due INT)",
      [],
    );
    const tasks = new BaseRepository(Task, engine.session());
    await tasks.createMany([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const first = await tasks.cursorPaginate({ limit: 2, orderBy: "due" });
    const second = await tasks.cursorPaginate({
      limit: 2,
      orderBy: "due",
      cursor: first.nextCursor,
    });
    expect([...first.items, ...second.items].map((row) => row.id)).toEqual([3, 2, 1]);
    await engine.close();
  });
});
