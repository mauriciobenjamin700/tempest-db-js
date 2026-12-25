/**
 * Parallel savepoints on PostgreSQL. Gated on `TEST_DATABASE_URL`; uses a table of
 * its own.
 */
import { describe } from "vitest";
import { createEngine } from "../src/index.js";
import { savepointScenarios } from "./support/savepoint-scenarios.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("savepoints on PostgreSQL", () => {
  savepointScenarios({
    open: (onQuery) => createEngine(url as string, { pool: { size: 2 }, onQuery }),
  });
});
