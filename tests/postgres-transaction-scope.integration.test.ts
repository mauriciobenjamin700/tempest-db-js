/**
 * PostgreSQL integration for who takes part in a transaction.
 *
 * The block pins one connection of the pool, and the code inside of it mostly
 * holds the session the block was opened on, not the one the block receives. Every
 * pattern the documentation shows runs here against a real server, because on
 * SQLite, with its single connection, they all passed while PostgreSQL wrote
 * outside of the transaction.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own tables so it can run in parallel with
 * the other integration files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  OutboxRepository,
  QueryExecutionError,
  TransactionError,
  auditLogModel,
  clearSignals,
  column,
  createEngine,
  enableAudit,
  insert,
  onSignal,
  outboxModel,
  select,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

class Order extends Model {
  static override tablename = "scope_orders";
  id = column.integer().primaryKey();
  total = column.integer();
}

class Outbox extends outboxModel("scope_outbox") {}
class Audit extends auditLogModel("scope_audit") {}

const MODELS = [Order, Outbox, Audit];

/** Remove what the models create, the enum types included. */
async function drop(engine: AsyncEngine): Promise<void> {
  const session = engine.session();
  for (const model of MODELS) {
    await session.raw(`DROP TABLE IF EXISTS ${model.tablename} CASCADE`).all();
  }
  await session.raw("DROP TYPE IF EXISTS scope_outbox_status").all();
  await session.raw("DROP TYPE IF EXISTS scope_audit_action").all();
}

/** Let other callers run for a while. */
function pause(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!url)("PostgreSQL — who takes part in a transaction", () => {
  let engine: AsyncEngine;
  let session: AsyncSession;
  let orders: BaseRepository<typeof Order>;
  let statements: string[] = [];

  beforeAll(async () => {
    const setup = createEngine(url as string);
    await drop(setup);
    for (const model of MODELS) {
      const table = reflectTable(model);
      for (const ddl of renderOperation({ kind: "create_table", table }, "postgresql")) {
        await setup.session().raw(ddl).all();
      }
    }
    await setup.close();
  });

  beforeEach(async () => {
    engine = createEngine(url as string, {
      onQuery: ({ sql }) => statements.push(sql),
    });
    session = engine.session();
    orders = new BaseRepository(Order, session);
    for (const model of MODELS) await session.raw(`TRUNCATE ${model.tablename}`).all();
    statements = [];
  });

  afterEach(async () => {
    clearSignals();
    await engine.close();
  });

  afterAll(async () => {
    const teardown = createEngine(url as string);
    await drop(teardown);
    await teardown.close();
  });

  async function ids(from: AsyncEngine = engine): Promise<number[]> {
    const rows = await from.session().execute(select(Order).orderBy("id")).all();
    return rows.map((row) => row.id);
  }

  it("undoes what repositories on the outer session wrote", async () => {
    await expect(
      session.transaction(async () => {
        await orders.create({ id: 1 });
        await orders.createMany([{ id: 2 }, { id: 3 }]);
        await session.raw("INSERT INTO scope_orders (id) VALUES (4)").all();
        await session.execute(insert(Order).values({ id: 5 })).rowsAffected();
        expect(await orders.count()).toBe(5);
        const seen: number[] = [];
        for await (const row of session.stream(select(Order))) seen.push(row.id);
        expect(seen).toHaveLength(5);
        throw new Error("business rule failed");
      }),
    ).rejects.toThrow("business rule failed");
    expect(await ids()).toEqual([]);
  });

  it("commits the outbox event with the order, or neither", async () => {
    const outbox = new OutboxRepository(Outbox, session);
    const save = (id: number, fail: boolean): Promise<void> =>
      session.transaction(async () => {
        await orders.create({ id });
        await outbox.publish({ topic: "order.created", payload: { id } });
        if (fail) throw new Error("boom");
      });
    await save(1, false);
    await expect(save(2, true)).rejects.toThrow("boom");
    expect(await ids()).toEqual([1]);
    expect(await outbox.count()).toBe(1);
  });

  it("undoes the audit entry with the change it describes", async () => {
    enableAudit(Order, { log: Audit });
    const audit = new BaseRepository(Audit, session);
    await expect(
      session.transaction(async () => {
        await orders.create({ id: 1 });
        expect(await audit.count()).toBe(1);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await audit.count()).toBe(0);
    expect(await ids()).toEqual([]);
  });

  it("undoes what a signal handler wrote through the session it received", async () => {
    onSignal(Order, "postSave", async ({ session: current }) => {
      await new OutboxRepository(Outbox, current).publish({
        topic: "saved",
        payload: {},
      });
    });
    await expect(
      session.transaction(async () => {
        await orders.create({ id: 1 });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await new OutboxRepository(Outbox, session).count()).toBe(0);
  });

  it("joins a block a service opens again on the same session", async () => {
    await session.transaction(async () => {
      expect(session.inTransaction).toBe(true);
      await orders.create({ id: 1 });
      await session.transaction(async (inner) => {
        expect(inner.transactionDepth).toBe(2);
        await orders.create({ id: 2 });
      });
      await expect(
        session.beginNested(async () => {
          await orders.create({ id: 3 });
          throw new Error("only this");
        }),
      ).rejects.toThrow("only this");
    });
    expect(statements.filter((sql) => sql === "BEGIN")).toHaveLength(1);
    expect(session.inTransaction).toBe(false);
    expect(await ids()).toEqual([1, 2]);
  });

  it("does not wait for a second connection with a pool of one", async () => {
    const single = createEngine(url as string, { pool: { size: 1 } });
    const shared = single.session();
    const repository = new BaseRepository(Order, shared);
    await shared.transaction(async () => {
      await repository.create({ id: 1 });
      await shared.transaction(async () => repository.create({ id: 2 }));
      expect(await repository.count()).toBe(2);
    });
    expect(await ids(single)).toEqual([1, 2]);
    await single.close();
  });

  it("keeps two requests that share a session apart", async () => {
    const request = (id: number, wait: number, fail: boolean): Promise<void> =>
      session.transaction(async () => {
        await orders.create({ id });
        await pause(wait);
        await orders.create({ id: id + 1 });
        if (fail) throw new Error("boom");
      });
    const outside = pause(5).then(async () => {
      expect(session.inTransaction).toBe(false);
      await orders.create({ id: 100 });
    });
    const outcomes = await Promise.allSettled([
      request(1, 30, true),
      request(10, 15, false),
      outside,
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(await ids()).toEqual([10, 11, 100]);
  });

  it("refuses the handle of a block that ended, without touching the next one", async () => {
    const single = createEngine(url as string, { pool: { size: 1 } });
    let kept: AsyncSession | undefined;
    await single.transaction(async (tx) => {
      kept = tx;
    });
    const stale = kept as AsyncSession;
    await single.transaction(async (tx) => {
      await tx.execute(insert(Order).values({ id: 1 }));
      await expect(stale.execute(insert(Order).values({ id: 2 }))).rejects.toThrow(
        TransactionError,
      );
      await expect(stale.stream(select(Order)).next()).rejects.toThrow(/has ended/);
    });
    expect(await ids(single)).toEqual([1]);
    await single.close();
  });

  it("lets work the block left behind run on its own afterwards", async () => {
    let later: Promise<unknown> | undefined;
    await session.transaction(async () => {
      later = pause().then(() => orders.create({ id: 1 }));
    });
    await later;
    expect(await ids()).toEqual([1]);
  });

  it("rejects when the server answers COMMIT with a rollback", async () => {
    const committed = engine.transaction(async (tx) => {
      await tx.execute(insert(Order).values({ id: 1 }));
      await tx.execute(insert(Order).values({ id: 1 })).then(undefined, () => undefined);
      await tx.execute(insert(Order).values({ id: 2 })).then(undefined, () => undefined);
      return "saved";
    });
    const error = await committed.then(
      (value) => value,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(TransactionError);
    expect((error as Error).message).toMatch(/Nothing was committed/);
    const { cause } = error as { cause?: unknown };
    expect(cause).toBeInstanceOf(QueryExecutionError);
    expect((cause as Error).message).toMatch(/duplicate key/);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(await ids()).toEqual([]);
  });

  it("commits after a savepoint undid the statement that failed", async () => {
    await engine.transaction(async (tx) => {
      await tx.execute(insert(Order).values({ id: 1 }));
      await tx
        .beginNested(async (sp) => sp.execute(insert(Order).values({ id: 1 })))
        .catch(() => undefined);
      await tx.execute(insert(Order).values({ id: 2 }));
    });
    expect(await ids()).toEqual([1, 2]);
  });

  it("explains the statements of a transaction", async () => {
    const report = await engine.explain(async (current) => {
      await current.transaction(async (tx) => {
        await tx.execute(insert(Order).values({ id: 1 }));
        await tx.beginNested(async (sp) => sp.execute(select(Order)));
      });
    });
    expect(report.plans).toHaveLength(2);
    expect(report.plans[1]?.sql).toMatch(/^SELECT/);
  });

  it("refuses a savepoint outside of a transaction", async () => {
    const nested = session.beginNested(async () => orders.create({ id: 1 }));
    await expect(nested).rejects.toThrow(TransactionError);
    await expect(nested).rejects.toThrow(/open transaction/);
    expect(await ids()).toEqual([]);
  });
});
