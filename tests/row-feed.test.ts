import { describe, expect, it } from "vitest";
import { type Batch, RowFeed, type RowSource } from "../src/row-feed.js";
import { collectGarbage } from "./support/garbage.js";

/** Rows numbered from 1, in batches, and what was asked of them. */
function numbered(batches: number, size: number): RowSource & { returned: number } {
  let sent = 0;
  return {
    returned: 0,
    async next(): Promise<IteratorResult<Batch, unknown>> {
      if (sent === batches) return { done: true, value: undefined };
      const first = sent * size;
      sent += 1;
      return {
        done: false,
        value: Array.from({ length: size }, (_, index) => ({ id: first + index + 1 })),
      };
    },
    async return(): Promise<void> {
      this.returned += 1;
      sent = batches;
    },
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("RowFeed", () => {
  it("hands out the rows of every batch, in order", async () => {
    const ids: unknown[] = [];
    for await (const row of new RowFeed(numbered(3, 2)).stream()) ids.push(row.id);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("answers pulls made together in order", async () => {
    const rows = new RowFeed(numbered(2, 2)).stream();
    const pulls = await Promise.all(Array.from({ length: 6 }, () => rows.next()));
    expect(pulls.map((pull) => pull.value?.id)).toEqual([
      1,
      2,
      3,
      4,
      undefined,
      undefined,
    ]);
    expect(pulls.map((pull) => pull.done)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it("gives the rows before an error first, and the error to every pull after", async () => {
    const source = numbered(1, 2);
    const plain = source.next.bind(source);
    let calls = 0;
    source.next = () => {
      calls += 1;
      return calls === 1 ? plain() : Promise.reject(new Error("lost"));
    };
    const rows = new RowFeed(source).stream();
    expect((await rows.next()).value).toEqual({ id: 1 });
    expect((await rows.next()).value).toEqual({ id: 2 });
    await expect(rows.next()).rejects.toThrow("lost");
    await expect(rows.next()).rejects.toThrow("lost");
  });

  it("tells a source that throws from now() through the next pull", async () => {
    const source = numbered(2, 1);
    source.now = () => {
      throw new Error("broken");
    };
    const rows = new RowFeed(source).stream();
    await expect(rows.next()).rejects.toThrow("broken");
    expect(source.returned).toBe(1);
  });

  it("is ended by a close that nobody lets finish", async () => {
    const source = numbered(3, 1);
    const feed = new RowFeed(source);
    const rows = feed.stream();
    await rows.next();
    const started = Date.now();
    await feed.settle(60);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(source.returned).toBe(1);
    await expect(rows.next()).rejects.toThrow(/without being asked for a row/);
    await expect(rows.next()).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
  });

  it("is ended at once when it was already quiet for that long", async () => {
    const feed = new RowFeed(numbered(3, 1));
    await feed.stream().next();
    await wait(60);
    const started = Date.now();
    await feed.settle(50);
    expect(Date.now() - started).toBeLessThan(40);
  });

  it("is waited for while its reader keeps coming back", async () => {
    const feed = new RowFeed(numbered(10, 1));
    const ids: unknown[] = [];
    const reading = (async () => {
      for await (const row of feed.stream()) {
        ids.push(row.id);
        await wait(20);
      }
    })();
    await wait(1);
    await feed.settle(80);
    await reading;
    expect(ids).toHaveLength(10);
  });

  it("is ended once its iterator is garbage", async () => {
    const source = numbered(3, 1);
    const feed = new RowFeed(source);
    await feed.stream().next();
    await collectGarbage(() => source.returned > 0);
    expect(source.returned).toBe(1);
    await feed.settle(60_000);
  });
});
