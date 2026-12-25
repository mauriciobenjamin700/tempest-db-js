/**
 * MySQL integration for `date` columns compared with a moment.
 *
 * mysql2 writes a `Date` in the zone of the process, so that is what changes here.
 *
 * Gated on `TEST_MYSQL_URL`.
 */
import { afterEach, beforeEach, describe, it } from "vitest";
import { createEngine } from "../src/index.js";
import { checkDayMoments } from "./support/day-moments.js";

const url = process.env.TEST_MYSQL_URL;

describe.skipIf(!url)("MySQL — a date compared with a moment", () => {
  let zone: string | undefined;

  beforeEach(() => {
    zone = process.env.TZ;
  });

  afterEach(() => {
    if (zone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = zone;
  });

  it.each(["UTC", "America/Sao_Paulo", "Pacific/Kiritimati"])(
    "answers the same with the process in %s",
    async (name) => {
      process.env.TZ = name;
      const engine = createEngine(url as string);
      const session = engine.session();
      const table = `day_moments_${process.pid}_${name.replace(/\W/g, "_").toLowerCase()}`;
      try {
        await session
          .raw(`CREATE TABLE ${table} (id integer PRIMARY KEY, day date)`)
          .all();
        await checkDayMoments(session, table);
      } finally {
        await session.raw(`DROP TABLE IF EXISTS ${table}`).all();
        await engine.close();
      }
    },
  );
});
