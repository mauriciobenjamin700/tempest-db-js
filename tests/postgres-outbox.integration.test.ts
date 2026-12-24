/**
 * PostgreSQL integration for the outbox relay — the claim path, whose whole point
 * is behavior a single process cannot show: two relays running at once must take
 * **disjoint** batches.
 *
 * Gated on `TEST_DATABASE_URL`; uses its own table so it can run in parallel with
 * the other integration files.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  OutboxRepository,
  createEngine,
  del,
  outboxModel,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_DATABASE_URL;

class RelayEvent extends outboxModel("relay_outbox") {}

describe.skipIf(!url)("PostgreSQL — outbox relay", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let outbox: OutboxRepository<typeof RelayEvent>;

  beforeAll(async () => {
    engine = createEngine(url as string);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    await driver.execute("DROP TABLE IF EXISTS relay_outbox CASCADE", []);
    await driver.execute("DROP TYPE IF EXISTS relay_outbox_status CASCADE", []);
    for (const stmt of renderOperation(
      { kind: "create_table", table: reflectTable(RelayEvent) },
      "postgresql",
    )) {
      await driver.execute(stmt, []);
    }
    outbox = new OutboxRepository(RelayEvent, engine.session());
  });

  afterAll(async () => {
    await driver.execute("DROP TABLE IF EXISTS relay_outbox CASCADE", []);
    await driver.execute("DROP TYPE IF EXISTS relay_outbox_status CASCADE", []);
    await engine.close();
  });

  it("hands two concurrent relays disjoint batches", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    await outbox.publish(
      Array.from({ length: 10 }, (_, i) => ({ topic: "t", payload: { i } })),
    );

    /** One relay: claim a batch inside its own transaction. */
    const relay = async (): Promise<bigint[]> => {
      const own = createEngine(url as string);
      try {
        return await own
          .session()
          .transaction(async (tx) =>
            (await new OutboxRepository(RelayEvent, tx).claim(5)).map((e) => e.id),
          );
      } finally {
        await own.close();
      }
    };

    const [a, b] = await Promise.all([relay(), relay()]);
    expect(a).toHaveLength(5);
    expect(b).toHaveLength(5);
    expect(new Set([...a, ...b]).size).toBe(10);
  });

  it("increments attempts on claim and confirms with markSent", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    const [event] = await outbox.publish({ topic: "t", payload: {} });
    const claimed = await engine
      .session()
      .transaction(async (tx) => new OutboxRepository(RelayEvent, tx).claim(5));

    expect(claimed.map((e) => e.id)).toEqual([event?.id]);
    expect(claimed[0]?.attempts).toBe(1);
    expect(claimed[0]?.status).toBe("sending");

    await outbox.markSent(claimed.map((e) => e.id));
    expect((await outbox.getById(event?.id as bigint)).status).toBe("sent");
  });

  it("does not claim an event that is backing off", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    const [event] = await outbox.publish({ topic: "t", payload: {} });
    await outbox.markFailed(event?.id as bigint, new Error("broker down"), {
      retryInMs: 60_000,
    });
    const claimed = await engine
      .session()
      .transaction(async (tx) => new OutboxRepository(RelayEvent, tx).claim(5));
    expect(claimed).toEqual([]);
  });

  it("hands an event out again once the relay that claimed it is presumed dead", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    const [event] = await outbox.publish({ topic: "t", payload: {} });
    const now = Date.now();
    const [first] = await outbox.claim(5, { now, leaseMs: 60_000 });
    expect(first?.id).toBe(event?.id);
    expect(await outbox.claim(5, { now: now + 59_000 })).toEqual([]);
    const [second] = await outbox.claim(5, { now: now + 60_000 });
    expect(second?.id).toBe(event?.id);
    expect(second?.attempts).toBe(2);
  });

  it("gives a claim five minutes unless told otherwise", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    await outbox.publish({ topic: "t", payload: {} });
    const now = Date.now();
    await outbox.claim(5, { now });
    expect(await outbox.claim(5, { now: now + 299_000 })).toEqual([]);
    expect(await outbox.claim(5, { now: now + 300_000 })).toHaveLength(1);
  });

  it("does not let a relay that lost its lease undo what another one sent", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    await outbox.publish({ topic: "t", payload: {} });
    const now = Date.now();
    const [slow] = await outbox.claim(1, { now, leaseMs: 1_000 });
    const [quick] = await outbox.claim(1, { now: now + 1_000 });
    await outbox.markSent([quick?.id as bigint]);
    expect(await outbox.markFailed(slow?.id as bigint, "timeout")).toBe(0);
    expect((await outbox.getById(slow?.id as bigint)).status).toBe("sent");
  });

  it("returns the claimed events oldest first, whatever plan the update takes", async () => {
    await engine.session().execute(del(RelayEvent).unguarded()).rowsAffected();
    await outbox.publish(
      Array.from({ length: 5000 }, (_, i) => ({ topic: "t", payload: { i } })),
    );
    await driver.execute("ANALYZE relay_outbox", []);
    const ids = (await outbox.claim(10)).map((event) => event.id);
    expect(ids).toEqual([...ids].sort((a, b) => Number(a - b)));
    expect(ids).toHaveLength(10);
  });
});
