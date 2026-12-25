/**
 * Parallel savepoints on MySQL. Gated on `TEST_MYSQL_URL`; uses a table of its own.
 */
import { describe } from "vitest";
import { createEngine } from "../src/index.js";
import { savepointScenarios } from "./support/savepoint-scenarios.js";

const url = process.env.TEST_MYSQL_URL;

describe.skipIf(!url)("savepoints on MySQL", () => {
  savepointScenarios({
    open: (onQuery) => createEngine(url as string, { pool: { size: 2 }, onQuery }),
    streamsBuffer: true,
  });
});
