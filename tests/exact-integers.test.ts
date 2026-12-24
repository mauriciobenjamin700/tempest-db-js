import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Model,
  type SyncEngine,
  type SyncSession,
  column,
  createSyncEngine,
  insert,
  join,
  select,
  update,
} from "../src/index.js";

class Event extends Model {
  static override tablename = "events";
  id = column.bigInteger().primaryKey();
  hits = column.integer();
  seen = column.boolean();
  ratio = column.double();
}

const BEYOND = 9_007_199_254_740_993n;
const LARGEST = 9_223_372_036_854_775_807n;
const SMALLEST = -9_223_372_036_854_775_808n;

describe.each(["node:sqlite", "better-sqlite3"])("64-bit integers (%s)", (driver) => {
  let engine: SyncEngine;
  let session: SyncSession;

  beforeEach(() => {
    engine = createSyncEngine("sqlite://:memory:", { driver });
    session = engine.session();
    session.raw(
      "CREATE TABLE events (id INTEGER PRIMARY KEY, hits INTEGER, seen INTEGER, ratio REAL)",
    );
  });

  afterEach(() => {
    engine.close();
  });

  it("come back exact, whatever reads them", () => {
    const written = session
      .execute(insert(Event).values({ id: BEYOND, hits: 1, seen: true }).returning())
      .one();
    expect(written).toEqual({ id: BEYOND, hits: 1, seen: true, ratio: null });
    session.execute(insert(Event).values([{ id: LARGEST }, { id: SMALLEST }]));

    const ids = [SMALLEST, BEYOND, LARGEST];
    const query = select(Event).orderBy("id");
    expect(
      session
        .execute(query)
        .all()
        .map((row) => row.id),
    ).toEqual(ids);
    expect([...session.stream(query)].map((row) => row.id)).toEqual(ids);
    expect(session.execute(select(Event).where({ id: BEYOND })).one().hits).toBe(1);
    const joined = join(Event, "e").where({ "e.id": BEYOND });
    expect(session.execute(joined).one().e.id).toBe(BEYOND);
  });

  it("write the row once when the returned value is beyond a number", () => {
    session.execute(insert(Event).values({ id: BEYOND, hits: 0 }));
    const bumped = session.raw("UPDATE events SET hits = hits + 1 RETURNING id, hits");
    expect(bumped.all()).toEqual([{ id: BEYOND, hits: 1 }]);
    expect(session.execute(select(Event)).one().hits).toBe(1);
  });

  it("stay numbers in raw() while a number holds them", () => {
    session.execute(
      insert(Event).values([{ id: 1n, hits: 7, ratio: 1e300 }, { id: BEYOND }]),
    );
    const rows = session.raw("SELECT id, hits, ratio FROM events ORDER BY id").all();
    expect(rows).toEqual([
      { id: 1, hits: 7, ratio: 1e300 },
      { id: BEYOND, hits: null, ratio: null },
    ]);
    const edge = session
      .raw("SELECT 9007199254740991 AS a, -9007199254740991 AS b")
      .one();
    expect(edge).toEqual({ a: 9007199254740991, b: -9007199254740991 });
    expect(session.raw("SELECT COUNT(*) AS n FROM events").one()).toEqual({ n: 2 });
  });

  it("are refused in an integer column, which could only round them", () => {
    session.raw("INSERT INTO events (id, hits) VALUES (1, 9007199254740993)");
    expect(() => session.execute(select(Event)).all()).toThrow(
      /9007199254740993.*bigInteger/,
    );
    session.execute(update(Event).set({ hits: 3 }).where({ id: 1n }));
    expect(session.execute(select(Event)).one().hits).toBe(3);
  });
});
