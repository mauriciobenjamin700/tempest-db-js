/**
 * Parallel savepoints on MySQL. Gated on `TEST_MYSQL_URL`; uses a table of its own.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  TransactionError,
  createEngine,
} from "../src/index.js";
import { savepointScenarios } from "./support/savepoint-scenarios.js";

const url = process.env.TEST_MYSQL_URL;

describe.skipIf(!url)("savepoints on MySQL", () => {
  savepointScenarios({
    open: (onQuery) => createEngine(url as string, { pool: { size: 2 }, onQuery }),
    streamsBuffer: true,
  });
});

describe.skipIf(!url)("a transaction MySQL ended by itself", () => {
  let engine: AsyncEngine;

  beforeAll(async () => {
    engine = createEngine(url as string);
    const session = engine.session();
    await session.raw("DROP TABLE IF EXISTS deadlock_marks").all();
    await session.raw("CREATE TABLE deadlock_marks (id INT PRIMARY KEY, v INT)").all();
    await session.raw("INSERT INTO deadlock_marks VALUES (1, 0), (2, 0)").all();
  });

  afterAll(async () => {
    await engine.session().raw("DROP TABLE IF EXISTS deadlock_marks").all();
    await engine.close();
  });

  const touch = (session: AsyncSession, id: number): Promise<unknown> =>
    session.raw("UPDATE deadlock_marks SET v = v + 1 WHERE id = ?", [id]).all();

  it("saves nothing that runs after a deadlock", async () => {
    let arrived = 0;
    let meet: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      meet = resolve;
    });
    const outcome = async (mine: number, theirs: number): Promise<unknown> => {
      try {
        await engine.transaction(async (tx) => {
          await touch(tx, mine);
          arrived += 1;
          if (arrived === 2) meet();
          await both;
          await Promise.allSettled([
            touch(tx, theirs),
            tx.raw("INSERT INTO deadlock_marks VALUES (?, 9)", [mine + 10]).all(),
          ]);
          await tx.raw("INSERT INTO deadlock_marks VALUES (?, 9)", [mine + 20]).all();
        });
        return mine;
      } catch (error) {
        return error;
      }
    };
    const outcomes = await Promise.all([outcome(1, 2), outcome(2, 1)]);
    const saved = outcomes.filter((value) => typeof value === "number");
    const [refused] = outcomes.filter((value) => value instanceof Error);
    expect(saved).toHaveLength(1);
    expect(refused).toBeInstanceOf(TransactionError);
    expect((refused as Error).message).toMatch(/already ended this transaction/);
    expect((refused as Error & { cause: Error }).cause.message).toMatch(/Deadlock/);
    const rows = await engine
      .session()
      .raw<{ id: number }>("SELECT id FROM deadlock_marks WHERE id > 10 ORDER BY id")
      .all();
    expect(rows.map((row) => row.id)).toEqual([
      (saved[0] as number) + 10,
      (saved[0] as number) + 20,
    ]);
  });
});
