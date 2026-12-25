/** Parallel savepoints on both SQLite drivers, and on the sync session. */
import { describe, expect, it } from "vitest";
import { TransactionError, createEngine, createSyncEngine } from "../src/index.js";
import { savepointScenarios } from "./support/savepoint-scenarios.js";

const DRIVERS = ["node:sqlite", "better-sqlite3"] as const;

describe.each(DRIVERS)("savepoints on SQLite (%s)", (driver) => {
  savepointScenarios({
    open: (onQuery) => createEngine("sqlite://:memory:", { driver, onQuery }),
    streamsBlock: driver === "better-sqlite3",
  });
});

describe.each(DRIVERS)("savepoints of a sync session (%s)", (driver) => {
  it("undo each level on its own", () => {
    using engine = createSyncEngine("sqlite://:memory:", { driver });
    const session = engine.session();
    session.raw("CREATE TABLE marks (id INTEGER PRIMARY KEY)");
    const add = (id: number): void => {
      session.raw("INSERT INTO marks (id) VALUES (?)", [id]);
    };
    const undone = (work: () => void): void => {
      expect(() =>
        session.beginNested(() => {
          work();
          throw new Error("undo");
        }),
      ).toThrow("undo");
    };
    session.transaction(() => {
      add(1);
      session.beginNested(() => {
        add(2);
        undone(() => {
          add(3);
          session.beginNested(() => add(4));
        });
        add(5);
      });
      undone(() => add(6));
    });
    const rows = session.raw<{ id: number }>("SELECT id FROM marks ORDER BY id").all();
    expect(rows.map((row) => row.id)).toEqual([1, 2, 5]);
  });

  it("keep the transaction from being committed when they cannot be undone", () => {
    using engine = createSyncEngine("sqlite://:memory:", { driver });
    const session = engine.session();
    session.raw("CREATE TABLE marks (id INTEGER PRIMARY KEY)");
    expect(() =>
      session.transaction((tx) => {
        tx.raw("INSERT INTO marks (id) VALUES (1)");
        try {
          tx.beginNested((sp) => {
            sp.raw("INSERT INTO marks (id) VALUES (2)");
            sp.raw("RELEASE SAVEPOINT qsp_1");
            throw new Error("boom");
          });
        } catch (error) {
          expect((error as Error).message).toBe("boom");
        }
        expect(() => tx.raw("INSERT INTO marks (id) VALUES (3)")).toThrow(
          TransactionError,
        );
      }),
    ).toThrow(/could not be undone/);
    expect(session.raw("SELECT id FROM marks").all()).toEqual([]);
  });

  it("end the streams opened in what they undo", () => {
    using engine = createSyncEngine("sqlite://:memory:", { driver });
    const session = engine.session();
    session.raw("CREATE TABLE marks (id INTEGER PRIMARY KEY)");
    session.raw("INSERT INTO marks (id) VALUES (1), (2), (3)");
    session.transaction((tx) => {
      const query = tx.raw<{ id: number }>("SELECT id FROM marks").all();
      expect(query).toHaveLength(3);
      expect(() =>
        tx.beginNested(() => {
          throw new Error("undo");
        }),
      ).toThrow("undo");
      tx.raw("INSERT INTO marks (id) VALUES (4)");
    });
    expect(session.raw("SELECT id FROM marks").all()).toHaveLength(4);
  });
});
