/**
 * PostgreSQL integration for `date` columns compared with a moment.
 *
 * postgres.js 3 sends a `Date` as a `timestamptz` and 4 as the type the server asks
 * for, so the zone of the session and the version of the driver both had a say.
 *
 * Gated on `TEST_DATABASE_URL`.
 */
import { describe, it } from "vitest";
import { createEngine } from "../src/index.js";
import { checkDayMoments } from "./support/day-moments.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("PostgreSQL — a date compared with a moment", () => {
  it.each(["UTC", "America/Sao_Paulo", "Pacific/Kiritimati"])(
    "answers the same with the session in %s",
    async (zone) => {
      const engine = createEngine(url as string, {
        driverOptions: { max: 1, connection: { TimeZone: zone } },
      });
      const session = engine.session();
      try {
        await session
          .raw("CREATE TEMPORARY TABLE day_moments (id integer PRIMARY KEY, day date)")
          .all();
        await checkDayMoments(session, "day_moments");
      } finally {
        await engine.close();
      }
    },
  );
});
