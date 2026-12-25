/**
 * A mark is the cheap form of a fingerprint: it has to tell apart exactly the values
 * the fingerprint does.
 */
import { describe, expect, it, vi } from "vitest";
import { fingerprint, markedColumns } from "../src/fingerprint.js";
import {
  BaseRepository,
  type Column,
  Model,
  clearSignals,
  column,
  columnsOf,
  createEngine,
  customType,
  onSignal,
  sql,
} from "../src/index.js";

const cents = customType<{ readonly cents: number }, number>({
  base: () => column.integer(),
  toDb: (money) => money.cents,
  fromDb: (stored) => ({ cents: stored }),
});

class Sample extends Model {
  static override tablename = "fingerprint_samples";
  id = column.integer().primaryKey();
  big = column.bigInteger();
  ratio = column.double();
  price = column.numeric(10, 2);
  title = column.text();
  open = column.boolean();
  at = column.datetime({ timezone: true });
  day = column.date();
  bytes = column.blob();
  meta = column.jsonb();
  total = cents();
}

const now = new Date("2026-05-01T10:00:00.000Z");

/** Values of each column, all of them different, but for the ones in one list. */
const values: Record<string, readonly (readonly unknown[])[]> = {
  id: [[1, 1n], [2], [null, undefined], [0, -0], [sql.raw("1")], [sql.raw("2")]],
  big: [[5n, 5], [2n ** 60n], [2n ** 60n + 1n], [null]],
  ratio: [
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [Number.NEGATIVE_INFINITY],
    [null],
    [0.1],
  ],
  price: [["1.50"], ["2"], [null], ["null"]],
  title: [["a"], ["null"], ["NaN"], ["1"], [1], ['"a"'], [null], [""], ["true"], [true]],
  open: [[true], [false], [null]],
  at: [[now, new Date(now)], [new Date(now.getTime() + 1)], [null], [sql.now()]],
  day: [[now, new Date(now)], [new Date("2026-05-02T10:00:00Z")], [null]],
  bytes: [[new Uint8Array([1, 2]), Buffer.from([1, 2])], [new Uint8Array([2])], [null]],
  meta: [
    [{ a: 1 }, { a: 1 }],
    ['{"a":1}'],
    [{ a: 1n }],
    [{ a: "x" }],
    [[1, 2]],
    ["a"],
    [1],
    ["1"],
    [null],
    ["null"],
  ],
  total: [[{ cents: 5 }, { cents: 5 }], [{ cents: 6 }], [null]],
};

describe("marks", () => {
  it.each(Object.keys(values))("tell the values of %s apart", (name) => {
    const { mark } = markedColumns(Sample).find((one) => one.name === name) as {
      mark: (value: unknown) => unknown;
    };
    const typed = columnsOf(Sample)[name] as Column<unknown>;
    const all = (values[name] as readonly (readonly unknown[])[]).flatMap((same, group) =>
      same.map((value) => ({ value, group })),
    );
    for (const a of all) {
      for (const b of all) {
        const equal: boolean = a.group === b.group;
        const pair = `${String(a.value)} and ${String(b.value)}`;
        expect(Object.is(mark(a.value), mark(b.value)), pair).toBe(equal);
        expect(fingerprint(typed, a.value) === fingerprint(typed, b.value), pair).toBe(
          equal,
        );
      }
    }
  });
});

describe("a write nobody listens to", () => {
  it("is compiled once", async () => {
    const engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session.raw("CREATE TABLE fingerprint_samples (id INTEGER, title TEXT)").all();
    const check = vi.spyOn(session, "assertRunnable");
    const samples = new BaseRepository(Sample, session);
    await samples.update({ id: 1 }, { title: "a" });
    await samples.delete({ id: 1 });
    expect(check).not.toHaveBeenCalled();
    onSignal(Sample, "preSave", () => {});
    await samples.update({ id: 1 }, { title: "a" });
    expect(check).toHaveBeenCalledTimes(1);
    clearSignals();
    await engine.close();
  });
});
