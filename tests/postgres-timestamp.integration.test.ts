/**
 * PostgreSQL integration for `timestamp` without time zone: what comes back is the
 * instant that was written, whatever the zone of the session and of the process.
 *
 * The server is the oracle — every parsed value is compared with what
 * `column::timestamptz` gives in the same session, across the transitions of zones
 * with different rules.
 *
 * Gated on `TEST_DATABASE_URL`; uses temporary tables, so it can run in parallel
 * with the other integration files.
 */
import { describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  BaseRepository,
  Model,
  column,
  createEngine,
  join,
  sql,
} from "../src/index.js";

const url = process.env.TEST_DATABASE_URL;

class Stamp extends Model {
  static override tablename = "naive_stamps";
  id = column.integer().primaryKey();
  naive = column.timestamp();
  zoned = column.timestamp({ timezone: true });
  stamped = column.datetime().default(sql.now());
  day = column.date();
}

/** An engine with one connection whose session is in `zone`. */
function engineIn(zone: string, driverOptions?: Record<string, unknown>): AsyncEngine {
  return createEngine(url as string, {
    pool: { size: 1 },
    driverOptions: { connection: { TimeZone: zone }, ...driverOptions },
  });
}

/** Create the table for the life of the engine's only connection. */
async function createTable(engine: AsyncEngine): Promise<void> {
  await engine
    .session()
    .raw(
      `CREATE TEMP TABLE naive_stamps (
         id integer PRIMARY KEY, naive timestamp, zoned timestamptz,
         stamped timestamp DEFAULT now(), day date)`,
    )
    .all();
}

const ZONES = [
  "UTC",
  "America/Sao_Paulo",
  "America/New_York",
  "Europe/Dublin",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
  "Pacific/Apia",
];

describe.skipIf(!url)("PostgreSQL — timestamp without time zone", () => {
  it.each(ZONES)(
    "gives back the instant that was written, session in %s",
    async (zone) => {
      const engine = engineIn(zone);
      try {
        await createTable(engine);
        const repo = new BaseRepository(Stamp, engine.session());
        const instant = new Date("2026-01-15T12:00:00.123Z");
        const created = await repo.create({ id: 1, naive: instant, zoned: instant });
        expect(created.naive).toEqual(instant);
        expect(created.zoned).toEqual(instant);
        expect(Math.abs(Date.now() - (created.stamped as Date).getTime())).toBeLessThan(
          60_000,
        );

        const [found] = await repo.list({ naive: instant });
        expect(found?.naive).toEqual(instant);
        await repo.update({ id: 1 }, { naive: found?.naive as Date });
        expect((await repo.getById(1)).naive).toEqual(instant);
      } finally {
        await engine.close();
      }
    },
  );

  it.each([...ZONES, "<-03>+03"])(
    "agrees with the server on every hour, session in %s",
    async (zone) => {
      const engine = engineIn(zone);
      try {
        const rows = await engine
          .session()
          .raw<{ naive: Date; epoch: number; text: string }>(
            `SELECT t AS naive, t::text AS text,
                (extract(epoch FROM t::timestamptz) * 1000)::float8 AS epoch
           FROM (
             SELECT generate_series(timestamp '2026-01-01', timestamp '2026-12-31', '30 min') AS t
             UNION ALL
             SELECT generate_series(timestamp '1905-01-01', timestamp '2040-01-01', '37 days 5 hours')
           ) AS wall`,
          )
          .all();
        const wrong = rows.filter(({ naive, epoch }) => naive.getTime() !== epoch);
        expect(wrong.slice(0, 5)).toEqual([]);
        expect(rows.length).toBeGreaterThan(17_000);
      } finally {
        await engine.close();
      }
    },
  );

  it.each(ZONES)("stores the day that was written, session in %s", async (zone) => {
    const engine = engineIn(zone);
    try {
      await createTable(engine);
      const repo = new BaseRepository(Stamp, engine.session());
      const day = new Date("2026-01-15T00:00:00.000Z");
      const late = new Date("2026-01-15T23:59:59.999Z");
      expect((await repo.create({ id: 1, day })).day).toEqual(day);
      expect((await repo.create({ id: 2, day: late })).day).toEqual(day);
      expect(await repo.list({ day })).toHaveLength(2);
      const next = new Date("2026-01-16T00:00:00.000Z");
      expect(await repo.list({ day: { gte: day, lt: next } })).toHaveLength(2);
      expect(await repo.list({ day: { in: [next] } })).toEqual([]);
      await repo.update({ id: 2 }, { day: next });
      expect((await repo.getById(2)).day).toEqual(next);
    } finally {
      await engine.close();
    }
  });

  it("is not affected by the zone another connection switched to", async () => {
    const engine = createEngine(url as string, {
      pool: { size: 2 },
      driverOptions: { connection: { TimeZone: "UTC" } },
    });
    const noon = "SELECT timestamp '2026-01-15 12:00:00' AS v";
    const expected = [{ v: new Date("2026-01-15T12:00:00.000Z") }];
    try {
      const reads = await engine.session().transaction(async (tx) => {
        await tx.raw("SET LOCAL TIME ZONE 'Asia/Tokyo'").all();
        return Promise.all([engine.session().raw(noon).all(), tx.raw(noon).all()]);
      });
      expect(reads).toEqual([expected, expected]);
    } finally {
      await engine.close();
    }
  });

  it("still tells the application about session parameters", async () => {
    const seen: string[] = [];
    const engine = engineIn("Asia/Kolkata", {
      onparameter: (key: string, value: string) => seen.push(`${key}=${value}`),
    });
    try {
      await engine.session().raw("SELECT 1").all();
      expect(seen).toContain("TimeZone=Asia/Kolkata");
    } finally {
      await engine.close();
    }
  });

  it("stores a text as the server would, and an explicit zone as an instant", async () => {
    const engine = engineIn("America/Sao_Paulo");
    const stored = async (value: unknown): Promise<string | undefined> => {
      const rows = await engine
        .session()
        .raw<{ v: string }>("SELECT ($1::timestamp)::text AS v", [value])
        .all();
      return rows[0]?.v;
    };
    try {
      expect(await stored("2026-01-15 12:00:00.123456")).toBe(
        "2026-01-15 12:00:00.123456",
      );
      expect(await stored("2026-01-15")).toBe("2026-01-15 00:00:00");
      expect(await stored("infinity")).toBe("infinity");
      expect(await stored("2026-01-15T12:00:00Z")).toBe("2026-01-15 09:00:00");
      expect(await stored("2026-01-15T12:00:00+03:00")).toBe("2026-01-15 06:00:00");
    } finally {
      await engine.close();
    }
  });

  it("filters a joined date column by its day", async () => {
    const engine = engineIn("America/Sao_Paulo");
    try {
      await createTable(engine);
      const repo = new BaseRepository(Stamp, engine.session());
      const day = new Date("2026-01-15T00:00:00.000Z");
      await repo.create({ id: 1, day });
      const rows = await engine
        .session()
        .execute(
          join(Stamp, "a")
            .innerJoin(Stamp, "b", { "a.id": "b.id" })
            .where({ "a.day": day }),
        )
        .all();
      expect(rows.map(({ a }) => a.id)).toEqual([1]);
    } finally {
      await engine.close();
    }
  });

  it("parses the elements of an array", async () => {
    const engine = engineIn("America/Sao_Paulo");
    try {
      const rows = await engine
        .session()
        .raw<{ v: Date[] }>("SELECT ARRAY[timestamp '2026-01-15 12:00:00'] AS v")
        .all();
      expect(rows[0]?.v).toEqual([new Date("2026-01-15T15:00:00.000Z")]);
    } finally {
      await engine.close();
    }
  });

  it("leaves a parser of the application in charge", async () => {
    const engine = engineIn("UTC", {
      types: { raw: { to: 1114, from: [1114], parse: (text: string) => `raw ${text}` } },
    });
    try {
      const rows = await engine
        .session()
        .raw<{ v: string }>("SELECT timestamp '2026-01-15 12:00:00' AS v")
        .all();
      expect(rows[0]?.v).toBe("raw 2026-01-15 12:00:00");
    } finally {
      await engine.close();
    }
  });
});
