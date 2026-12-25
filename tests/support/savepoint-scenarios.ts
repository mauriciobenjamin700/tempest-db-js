/**
 * What parallel work inside one transaction may and may not do, on any database.
 *
 * Savepoints of one connection form a stack: undoing one undoes everything that ran
 * after it, whoever ran it. Every scenario here compares what the promises said with
 * what the table holds afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  QueryExecutionError,
  TransactionError,
  column,
  insert,
  select,
} from "../../src/index.js";

/** One row per thing that was written. */
class Mark extends Model {
  static override tablename = "savepoint_marks";
  id = column.integer().primaryKey();
}

/** What a set of scenarios runs against. */
export interface SavepointTarget {
  /** Open an engine that reports each statement to `onQuery`. */
  open(onQuery: (event: { readonly sql: string }) => void): AsyncEngine;
  /**
   * Whether the driver refuses savepoints while a stream is open, as `better-sqlite3`
   * does with everything that writes.
   */
  readonly streamsBlock?: boolean;
  /** Whether a stream reads every row at its first pull, as on MySQL. */
  readonly streamsBuffer?: boolean;
}

/** Let other callers run for a while. */
export function pause(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fail instead of hanging when a promise never settles. */
export async function within<T>(promise: PromiseLike<T>, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Write one row, and say how many the database reports. */
function add(session: AsyncSession, id: number): Promise<number> {
  return session.execute(insert(Mark).values({ id })).rowsAffected();
}

/** `fulfilled` or the message of the error, for each outcome. */
function told(outcomes: readonly PromiseSettledResult<unknown>[]): string[] {
  return outcomes.map((outcome) =>
    outcome.status === "fulfilled" ? "fulfilled" : (outcome.reason as Error).message,
  );
}

/**
 * Declare the scenarios.
 *
 * @param target The database they run on.
 */
export function savepointScenarios(target: SavepointTarget): void {
  let engine: AsyncEngine;
  let session: AsyncSession;
  const statements: string[] = [];

  beforeAll(async () => {
    engine = target.open(({ sql }) => statements.push(sql));
    session = engine.session();
    await session.raw("DROP TABLE IF EXISTS savepoint_marks").all();
    await session
      .raw("CREATE TABLE savepoint_marks (id INTEGER NOT NULL PRIMARY KEY)")
      .all();
  });

  beforeEach(async () => {
    await session.raw("DELETE FROM savepoint_marks").all();
    statements.length = 0;
  });

  afterAll(async () => {
    await session.raw("DROP TABLE IF EXISTS savepoint_marks").all();
    await engine.close();
  });

  async function ids(): Promise<number[]> {
    const rows = await engine.session().execute(select(Mark).orderBy("id")).all();
    return rows.map((row) => row.id);
  }

  describe("parallel savepoints", () => {
    it("undo only their own work when the first one ends first", async () => {
      const outcomes = await within(
        engine.transaction((tx) =>
          Promise.allSettled([
            tx.beginNested(async (sp) => {
              await add(sp, 1);
              await pause(10);
            }),
            tx.beginNested(async (sp) => {
              await add(sp, 2);
              await pause(30);
              throw new Error("B failed");
            }),
          ]),
        ),
      );
      expect(told(outcomes)).toEqual(["fulfilled", "B failed"]);
      expect(await ids()).toEqual([1]);
    });

    it("undo only their own work when the first one fails first", async () => {
      const outcomes = await within(
        engine.transaction((tx) =>
          Promise.allSettled([
            tx.beginNested(async (sp) => {
              await add(sp, 1);
              await pause(10);
              throw new Error("A failed");
            }),
            tx.beginNested(async (sp) => {
              await add(sp, 2);
              await pause(30);
              await add(sp, 3);
            }),
          ]),
        ),
      );
      expect(told(outcomes)).toEqual(["A failed", "fulfilled"]);
      expect(await ids()).toEqual([2, 3]);
    });

    it("run one after another, in the order they were asked for", async () => {
      const order: string[] = [];
      await within(
        engine.transaction((tx) =>
          Promise.all(
            [1, 2, 3].map((id) =>
              tx.beginNested(async (sp) => {
                order.push(`start ${id}`);
                await add(sp, id);
                await pause(5 - id);
                order.push(`end ${id}`);
              }),
            ),
          ),
        ),
      );
      expect(order).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
      expect(await ids()).toEqual([1, 2, 3]);
    });

    it("work through repositories that share the session of the caller", async () => {
      const marks = new BaseRepository(Mark, session);
      const outcomes = await within(
        session.transaction(async () => {
          await marks.create({ id: 1 });
          return Promise.allSettled(
            [10, 20, 30, 40].map((id) =>
              session.beginNested(async () => {
                await marks.create({ id });
                await pause(id === 10 ? 20 : 1);
                await Promise.all([
                  marks.create({ id: id + 1 }),
                  marks.create({ id: id + 2 }),
                ]);
                expect(await marks.count({ id: { gte: id, lt: id + 10 } })).toBe(3);
                if (id === 20 || id === 40) throw new Error(`${id} failed`);
              }),
            ),
          );
        }),
      );
      expect(told(outcomes)).toEqual([
        "fulfilled",
        "20 failed",
        "fulfilled",
        "40 failed",
      ]);
      expect(await ids()).toEqual([1, 10, 11, 12, 30, 31, 32]);
    });

    it("nest three levels deep, with siblings on each", async () => {
      const failAt = new Set([12, 21, 113, 222]);
      const level = async (parent: AsyncSession, base: number): Promise<void> => {
        await Promise.allSettled(
          [1, 2, 3].map((index) => {
            const id = base * 10 + index;
            return parent.beginNested(async (sp) => {
              await add(sp, id);
              if (id < 100) await level(sp, id);
              await pause(index);
              if (failAt.has(id)) throw new Error("undo");
            });
          }),
        );
      };
      await within(engine.transaction((tx) => level(tx, 0)));
      const expected: number[] = [];
      for (const a of [1, 2, 3]) {
        expected.push(a);
        for (const b of [1, 2, 3].map((index) => a * 10 + index)) {
          if (failAt.has(b)) continue;
          expected.push(b);
          for (const c of [1, 2, 3].map((index) => b * 10 + index)) {
            if (!failAt.has(c)) expected.push(c);
          }
        }
      }
      expect(await ids()).toEqual(expected.sort((x, y) => x - y));
      expect(new Set(statements.filter((sql) => sql.startsWith("SAVEPOINT")))).toEqual(
        new Set(["SAVEPOINT qsp_1", "SAVEPOINT qsp_2", "SAVEPOINT qsp_3"]),
      );
    });
  });

  describe("a statement outside of the open savepoint", () => {
    it("is not undone with it", async () => {
      const [, written] = await within(
        engine.transaction((tx) =>
          Promise.all([
            tx
              .beginNested(async (sp) => {
                await add(sp, 1);
                await pause(10);
                throw new Error("boom");
              })
              .catch(() => undefined),
            pause(2).then(() => add(tx, 2)),
          ]),
        ),
      );
      expect(written).toBe(1);
      expect(await ids()).toEqual([2]);
    });

    it("waits, while those inside of it go on through any session", async () => {
      const marks = new BaseRepository(Mark, session);
      const order: string[] = [];
      await within(
        session.transaction(async (tx) => {
          const outside = pause(2).then(async () => {
            await marks.create({ id: 100 });
            order.push("outside");
          });
          await tx.beginNested(async (sp) => {
            await pause(10);
            await add(sp, 1);
            await add(tx, 2);
            await marks.create({ id: 3 });
            await session.transaction(async (inner) => add(inner, 4));
            await engine.session().raw("SELECT 1").all();
            order.push("inside");
          });
          await outside;
        }),
      );
      expect(order).toEqual(["inside", "outside"]);
      expect(await ids()).toEqual([1, 2, 3, 4, 100]);
    });

    it("waits for the levels above it only", async () => {
      await within(
        engine.transaction(async (tx) => {
          await tx.beginNested(async (one) => {
            await Promise.allSettled([
              one.beginNested(async (two) => {
                await add(two, 1);
                await pause(10);
                throw new Error("undo");
              }),
              pause(2).then(() => add(one, 2)),
            ]);
          });
        }),
      );
      expect(await ids()).toEqual([2]);
    });
  });

  describe("the session of a savepoint", () => {
    it("works from code that does not run inside of its body", async () => {
      let run: (work: () => Promise<number>) => void = () => undefined;
      const elsewhere = new Promise<() => Promise<number>>((resolve) => {
        run = resolve;
      }).then((work) => work());
      await within(
        engine.transaction((tx) =>
          tx.beginNested(async (sp) => {
            run(() => add(sp, 1));
            expect(await elsewhere).toBe(1);
          }),
        ),
      );
      expect(await ids()).toEqual([1]);
    });

    it("stops working when the savepoint ends", async () => {
      await engine.transaction(async (tx) => {
        const kept = await tx.beginNested(async (sp) => ({ sp }));
        await expect(add(kept.sp, 1)).rejects.toThrow(TransactionError);
        await expect(kept.sp.stream(select(Mark)).next()).rejects.toThrow(
          /savepoint has ended/,
        );
        await expect(kept.sp.beginNested(async () => 1)).rejects.toThrow(
          /savepoint has ended/,
        );
        expect(kept.sp.inTransaction).toBe(false);
        await add(tx, 2);
      });
      expect(await ids()).toEqual([2]);
    });

    it("leaves what its body started without waiting to the transaction", async () => {
      await within(
        session.transaction(async () => {
          let late: Promise<number> | undefined;
          await session
            .beginNested(async () => {
              late = pause(10).then(() => add(session, 1));
              throw new Error("undo");
            })
            .catch(() => undefined);
          expect(await late).toBe(1);
        }),
      );
      expect(await ids()).toEqual([1]);
    });
  });

  describe("a savepoint nobody waited for", () => {
    it("fails the transaction instead of being committed in half", async () => {
      let nested: Promise<unknown> | undefined;
      const whole = engine.transaction(async (tx) => {
        await add(tx, 1);
        nested = tx.beginNested(async (sp) => {
          await add(sp, 2);
          await pause(20);
          await add(sp, 3);
        });
        nested.catch(() => undefined);
        await pause(5);
      });
      await expect(within(whole)).rejects.toThrow(/savepoint is still running/);
      await expect(within(nested as Promise<unknown>)).rejects.toThrow(TransactionError);
      expect(await ids()).toEqual([]);
      await engine.transaction((tx) => add(tx, 4));
      expect(await ids()).toEqual([4]);
    });

    it("fails the savepoint around it", async () => {
      let nested: Promise<unknown> | undefined;
      await within(
        engine.transaction(async (tx) => {
          await add(tx, 1);
          const around = tx.beginNested(async (sp) => {
            await add(sp, 2);
            nested = sp.beginNested(async (deep) => {
              await add(deep, 3);
              await pause(20);
              await add(deep, 4);
            });
            nested.catch(() => undefined);
            await pause(5);
          });
          await expect(around).rejects.toThrow(/savepoint is still running/);
          await expect(nested).rejects.toThrow(TransactionError);
          await add(tx, 5);
        }),
      );
      expect(await ids()).toEqual([1, 5]);
    });

    it("does not start after the transaction ended", async () => {
      let second: Promise<unknown> | undefined;
      const whole = engine.transaction(async (tx) => {
        const first = tx.beginNested(async (sp) => {
          await add(sp, 1);
          throw new Error("A failed");
        });
        second = tx.beginNested((sp) => add(sp, 2));
        second.catch(() => undefined);
        await Promise.all([first, second]);
      });
      await expect(within(whole)).rejects.toThrow("A failed");
      await expect(within(second as Promise<unknown>)).rejects.toThrow(/has ended/);
      expect(await ids()).toEqual([]);
    });
  });

  describe("a savepoint that cannot be undone", () => {
    it("keeps the transaction from being committed", async () => {
      const whole = engine.transaction(async (tx) => {
        await add(tx, 1);
        await tx
          .beginNested(async (sp) => {
            await add(sp, 2);
            await sp.raw("RELEASE SAVEPOINT qsp_1").all();
            throw new Error("boom");
          })
          .catch((error: unknown) => {
            expect((error as Error).message).toBe("boom");
          });
        await expect(add(tx, 3)).rejects.toThrow(TransactionError);
      });
      const error = await within(whole).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(TransactionError);
      expect((error as Error).message).toMatch(/could not be undone/);
      expect((error as Error).cause).toBeInstanceOf(QueryExecutionError);
      expect(statements.at(-1)).toBe("ROLLBACK");
      expect(await ids()).toEqual([]);
    });
  });

  describe("streams", () => {
    beforeEach(async () => {
      await session
        .execute(insert(Mark).values([1, 2, 3, 4, 5].map((id) => ({ id }))))
        .rowsAffected();
    });

    it.skipIf(target.streamsBlock)(
      "opened outside of a savepoint go on after it is undone",
      async () => {
        const seen: number[] = [];
        await within(
          engine.transaction(async (tx) => {
            const rows = tx.stream(select(Mark).orderBy("id"));
            for await (const row of rows) {
              seen.push(row.id);
              if (row.id !== 2) continue;
              const nested = tx.beginNested(async (sp) => {
                await sp.raw("SELECT 1").all();
                await pause(5);
                throw new Error("undo");
              });
              await expect(nested).rejects.toThrow("undo");
            }
          }),
        );
        expect(seen).toEqual([1, 2, 3, 4, 5]);
      },
    );

    it.skipIf(target.streamsBlock)(
      "opened inside of a savepoint go on after it is released",
      async () => {
        await within(
          engine.transaction(async (tx) => {
            const { rows } = await tx.beginNested(async (sp) => {
              const opened = tx.stream(select(Mark).orderBy("id"));
              expect((await opened.next()).value).toMatchObject({ id: 1 });
              expect(sp.inTransaction).toBe(true);
              return { rows: opened };
            });
            const rest: number[] = [];
            for await (const row of rows) rest.push(row.id);
            expect(rest).toEqual([2, 3, 4, 5]);
          }),
        );
      },
    );

    it.skipIf(target.streamsBuffer)(
      "opened inside of a savepoint end with a clear error once it is undone",
      async () => {
        await within(
          engine.transaction(async (tx) => {
            const opened: AsyncIterableIterator<Mark>[] = [];
            await expect(
              tx.beginNested(async (sp) => {
                const rows = sp.stream(select(Mark).orderBy("id"));
                await rows.next();
                opened.push(rows as unknown as AsyncIterableIterator<Mark>);
                throw new Error("undo");
              }),
            ).rejects.toThrow("undo");
            const [rows] = opened;
            await expect(rows?.next()).rejects.toThrow(/savepoint/);
            await rows?.return?.();
            await tx.execute(insert(Mark).values({ id: 6 })).rowsAffected();
          }),
        );
        expect(await ids()).toEqual([1, 2, 3, 4, 5, 6]);
      },
    );

    it.runIf(target.streamsBlock)(
      "left open in a savepoint undo it, and only it",
      async () => {
        await within(
          engine.transaction(async (tx) => {
            await add(tx, 6);
            const nested = tx.beginNested(async (sp) => {
              await add(sp, 7);
              await sp.stream(select(Mark)).next();
            });
            await expect(nested).rejects.toThrow(/busy executing a query/);
            await add(tx, 8);
          }),
        );
        expect(await ids()).toEqual([1, 2, 3, 4, 5, 6, 8]);
      },
    );

    it("read in parallel with a savepoint of the same transaction", async () => {
      const seen: number[] = [];
      const read = async (tx: AsyncSession): Promise<void> => {
        for await (const row of tx.stream(select(Mark).orderBy("id"))) {
          seen.push(row.id);
          await pause(1);
        }
      };
      await within(
        engine.transaction((tx) =>
          Promise.allSettled([
            read(tx),
            tx.beginNested(async (sp) => {
              await sp.raw("SELECT 1").all();
              await pause(3);
              throw new Error("undo");
            }),
          ]),
        ),
      );
      expect(seen).toEqual([1, 2, 3, 4, 5]);
    });

    it("left open do not keep the transaction from ending", async () => {
      await within(
        engine.transaction(async (tx) => {
          await tx.stream(select(Mark).orderBy("id")).next();
        }),
      );
      await within(engine.transaction((tx) => add(tx, 6)));
      expect(await ids()).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });
}
