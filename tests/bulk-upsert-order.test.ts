/**
 * A batch leaves the database as writing its rows one by one, in the order given,
 * would, whatever the statements it takes. PostgreSQL runs when `TEST_DATABASE_URL`
 * is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  type ModelClass,
  OutboxRepository,
  auditLogModel,
  clearSignals,
  column,
  createEngine,
  enableAudit,
  onSignal,
  outboxModel,
  sql,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

class Reading extends Model {
  static override tablename = "order_readings";
  id = column.integer().primaryKey();
  a = column.integer();
  b = column.integer();
}

class Seat extends Model {
  static override tablename = "order_seats";
  static override tableArgs = () => [
    { kind: "unique", columns: ["room", "day"] } as const,
  ];
  id = column.integer().primaryKey();
  room = column.integer().notNull().default(1);
  day = column.date();
  code = column.text().unique();
  holder = column.text();
}

class Folder extends Model {
  static override tablename = "order_folders";
  id = column.integer().primaryKey();
  parentId = column.integer().references("order_folders.id");
  name = column.text();
}

class Log extends auditLogModel("order_log") {}

class Event extends outboxModel("order_events") {}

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

describe.each(targets)("the order of a batch on $name", ({ url, dialect }) => {
  let engine: AsyncEngine;
  let session: AsyncSession;
  let readings: BaseRepository<typeof Reading>;
  let seats: BaseRepository<typeof Seat>;
  const statements: string[] = [];
  const models: readonly ModelClass[] = [Reading, Seat, Folder, Log, Event];
  const onId = { conflictColumns: ["id"] } as const;
  const onSeat = { conflictColumns: ["room", "day"] } as const;
  const day = (hour: number): Date => new Date(Date.UTC(2026, 4, 1, hour));

  /** How many inserts ran since the last count. */
  const inserts = (): number => {
    const count = statements.filter((text) => text.startsWith("INSERT")).length;
    statements.length = 0;
    return count;
  };

  beforeAll(async () => {
    engine = createEngine(url, { onQuery: ({ sql: text }) => statements.push(text) });
    session = engine.session();
    for (const model of models) {
      await session.raw(`DROP TABLE IF EXISTS ${model.tablename}`).all();
      for (const statement of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        dialect,
      )) {
        await session.raw(statement).all();
      }
    }
    readings = new BaseRepository(Reading, session);
    seats = new BaseRepository(Seat, session);
  });

  beforeEach(async () => {
    clearSignals();
    for (const { tablename } of models)
      await session.raw(`DELETE FROM ${tablename}`).all();
    statements.length = 0;
  });

  afterAll(async () => {
    clearSignals();
    for (const { tablename } of models)
      await session.raw(`DROP TABLE ${tablename}`).all();
    await engine.close();
  });

  it("lets the last write of a repeated key win, column by column", async () => {
    const written = await readings.bulkUpsert(
      [
        { id: 1, a: 1 },
        { id: 1, a: 2, b: 5 },
        { id: 1, a: 3 },
      ],
      onId,
    );
    const last = { id: 1, a: 3, b: 5 };
    expect(await readings.list()).toEqual([last]);
    expect(written).toEqual([last, last, last]);
    expect(new Set(written).size).toBe(3);
    expect(inserts()).toBe(3);
  });

  it("does not move a row past an earlier one with its key", async () => {
    const written = await readings.bulkUpsert(
      [
        { id: 9, a: 0 },
        { id: 1, a: 1, b: 1 },
        { id: 1, a: 2 },
      ],
      onId,
    );
    expect(written).toEqual([
      { id: 9, a: 0, b: null },
      { id: 1, a: 2, b: 1 },
      { id: 1, a: 2, b: 1 },
    ]);
  });

  it("takes one statement per set of columns when no key repeats", async () => {
    await readings.bulkUpsert(
      Array.from({ length: 100 }, (_, id) => (id % 2 ? { id, a: 1 } : { id, b: 2 })),
      onId,
    );
    expect(inserts()).toBe(2);
    await readings.bulkUpsert(
      Array.from({ length: 100 }, (_, id) => ({ id, a: id })),
      onId,
    );
    expect(statements).toHaveLength(1);
  });

  it("compares keys by what the database stores", async () => {
    const written = await seats.bulkUpsert(
      [
        { room: 1, day: day(0), holder: "ana" },
        { day: day(9), holder: "beto" },
        { room: 1, day: day(23), holder: "cris" },
        { room: 2, day: day(9), holder: "duda" },
      ],
      onSeat,
    );
    expect(written.map((row) => [row.room, row.holder])).toEqual([
      [1, "cris"],
      [1, "cris"],
      [1, "cris"],
      [2, "duda"],
    ]);
    expect(await seats.count()).toBe(2);
  });

  it("keeps every row whose key is null, in one statement", async () => {
    const written = await seats.bulkUpsert(
      [{ holder: "ana" }, { holder: "beto" }, { holder: "ana" }],
      onSeat,
    );
    expect(written.map((row) => row.holder)).toEqual(["ana", "beto", "ana"]);
    expect(new Set(written.map((row) => row.id)).size).toBe(3);
    expect(inserts()).toBe(1);
  });

  it("applies rows in order when a key is a SQL expression", async () => {
    const written = await readings.bulkUpsert(
      [
        { id: 2, a: 1, b: 1 },
        { id: sql.raw("1 + 1") as never, a: 2 },
        { id: 2, a: 3 },
      ],
      onId,
    );
    const last = { id: 2, a: 3, b: 1 };
    expect(written).toEqual([last, last, last]);
  });

  it("stores nothing when a later row is refused", async () => {
    await seats.create({ id: 5, code: "taken" });
    await expect(
      seats.bulkUpsert(
        [
          { id: 1, holder: "ana" },
          { id: 1, holder: "beto" },
          { id: 2, code: "taken" },
        ],
        onId,
      ),
    ).rejects.toThrow();
    expect(await seats.count()).toBe(1);
  });

  it("lets a row take the unique value an earlier one gives up", async () => {
    await seats.create({ id: 1, code: "A" });
    const written = await seats.bulkUpsert(
      [
        { id: 9, code: "Z" },
        { id: 1, code: "B", holder: "ana" },
        { id: 2, code: "A" },
      ],
      onId,
    );
    expect(written.map((row) => [row.id, row.code])).toEqual([
      [9, "Z"],
      [1, "B"],
      [2, "A"],
    ]);
  });

  it("writes a parent before the row that points to it, in an open transaction too", async () => {
    const batch = [{ id: 9, parentId: null }, { id: 1 }, { id: 2, parentId: 1 }];
    const names = await session.transaction(async (tx) => {
      const folders = new BaseRepository(Folder, tx);
      await folders.create({ id: 5, name: "before" });
      await folders.bulkUpsert(batch, onId);
      return (await folders.list()).map((row) => row.id).sort();
    });
    expect(names).toEqual([1, 2, 5, 9]);
    await expect(
      new BaseRepository(Folder, session).bulkUpsert(
        [{ id: 20, parentId: null }, { id: 21 }, { id: 22, parentId: 404 }],
        onId,
      ),
    ).rejects.toThrow();
    expect(await new BaseRepository(Folder, session).count()).toBe(4);
  });

  it("skips a repeated key once in the other batch writes", async () => {
    const added = await readings.bulkInsertIgnore(
      [
        { id: 1, a: 1 },
        { id: 1, a: 2, b: 2 },
        { id: 2, a: 3 },
      ],
      onId,
    );
    expect(added).toBe(2);
    expect((await readings.getById(1)).a).toBe(1);
    await expect(
      readings.createMany([{ id: 3 }, { id: 4 }, { id: 3 }]),
    ).rejects.toThrow();
    expect(await readings.count()).toBe(2);
  });

  it("deletes, signals and audits a repeated key once", async () => {
    await readings.createMany([{ id: 1 }, { id: 2 }]);
    const disable = enableAudit(Reading, { log: Log, actor: () => "me" });
    const seen: string[] = [];
    onSignal(Reading, "preDelete", ({ row }) => {
      seen.push(`pre ${row.id}`);
    });
    onSignal(Reading, "postDelete", ({ row }) => {
      seen.push(`post ${row.id}`);
    });
    const apart = [1, ...new Array<number>(40_000).fill(2), 1];
    expect(await readings.deleteBatch(apart)).toBe(2);
    disable();
    expect(seen).toEqual(["pre 1", "pre 2", "post 1", "post 2"]);
    expect(await new BaseRepository(Log, session).count()).toBe(2);
  });

  it("confirms a repeated outbox event once", async () => {
    const outbox = new OutboxRepository(Event, session);
    await outbox.publish({ topic: "a", payload: {} });
    await outbox.publish({ topic: "b", payload: {} });
    const [first, second] = await outbox.list();
    const id = (first as { id: bigint }).id;
    expect(await outbox.markSent([id, id])).toBe(1);
    const left = await outbox.list({ status: "pending" } as never);
    expect(left).toEqual([second]);
  });
});
