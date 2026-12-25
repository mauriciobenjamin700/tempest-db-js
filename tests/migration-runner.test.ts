/**
 * What the runner promises around a migration: all or nothing, once, and with a way
 * back that is the one the migration declared.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Model, NodeSqliteDriver, type SyncDriver, column, index } from "../src/index.js";
import {
  AsyncMigrationRunner,
  type Migration,
  MigrationFailed,
  MigrationRunner,
  type Op,
  type TableIR,
  reflectTable,
} from "../src/migrations/index.js";

const AT = "2026-01-01T00:00:00.000Z";

/** Build a migration that follows `parents`. */
function migration(
  revision: string,
  up: (op: Op) => void,
  extra: Partial<Migration> = {},
): Migration {
  return { revision, downRevision: [], up, down: () => undefined, ...extra };
}

/** Every value of the first column of a query. */
function values(driver: SyncDriver, sql: string): unknown[] {
  return driver.execute(sql, []).rows.map((row) => Object.values(row)[0]);
}

/** The names of the objects of a kind, internal ones left out. */
function objects(driver: SyncDriver, type: string): unknown[] {
  return values(
    driver,
    `SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  );
}

/** The error a call throws. */
function failureOf(call: () => unknown): MigrationFailed {
  try {
    call();
  } catch (error) {
    return error as MigrationFailed;
  }
  throw new Error("the call did not fail");
}

class Parent extends Model {
  static override tablename = "parents";
  id = column.integer().primaryKey();
  name = column.varchar(80).notNull();
}

class ParentWithText extends Model {
  static override tablename = "parents";
  id = column.integer().primaryKey();
  name = column.integer().notNull();
}

const before: TableIR = reflectTable(Parent);
const after: TableIR = reflectTable(ParentWithText);

const setup: Migration = migration("001", (op) => {
  op.createTable(before);
  op.execute(`
    CREATE TABLE children (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE
    );
    CREATE TABLE audit (note TEXT);
    INSERT INTO parents (id, name) VALUES (1, '10'), (2, '20');
    INSERT INTO children (id, parent_id) VALUES (1, 1), (2, 2);
  `);
});

/** Rebuilds `parents`, which SQLite cannot alter in place. */
const rebuild: Migration = migration("002", (op) => op.recreateTable(before, after), {
  downRevision: ["001"],
});

describe("MigrationRunner — one migration is one unit", () => {
  let driver: NodeSqliteDriver;
  let runner: MigrationRunner;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    runner = new MigrationRunner(driver, "sqlite");
  });
  afterEach(() => driver.close());

  it("rolls back a migration that fails half way, and keeps the ones before it", () => {
    const failing = migration(
      "002",
      (op) => {
        op.execute("CREATE TABLE half (id INTEGER)");
        op.execute("INSERT INTO missing VALUES (1)");
      },
      { downRevision: ["001"], label: "half" },
    );
    const error = failureOf(() => runner.upgrade([setup, failing], AT));
    expect(error).toBeInstanceOf(MigrationFailed);
    expect(error.revision).toBe("002");
    expect(error.state).toBe("rolled back");
    expect(error.completed).toEqual(["001"]);
    expect(error.sql).toBe("INSERT INTO missing VALUES (1)");
    expect(error.message).toMatch(/002 \(half\) failed to apply.*no such table: missing/);
    expect(objects(driver, "table")).not.toContain("half");
    expect([...runner.applied()]).toEqual(["001"]);
  });

  it("does not run a migration another process applied in the meantime", () => {
    const folder = mkdtempSync(join(tmpdir(), "tempest-runner-"));
    try {
      const file = join(folder, "app.db");
      const first = NodeSqliteDriver.open(file);
      const second = NodeSqliteDriver.open(file);
      first.execute("CREATE TABLE counters (n INTEGER)", []);
      first.execute("INSERT INTO counters VALUES (0)", []);
      const add = (op: Op): void => op.execute("UPDATE counters SET n = n + 1");
      let raced = false;
      const racing = migration("001", (op) => {
        if (!raced) {
          raced = true;
          new MigrationRunner(second, "sqlite").upgrade([migration("001", add)], AT);
        }
        add(op);
      });
      expect(new MigrationRunner(first, "sqlite").upgrade([racing], AT)).toEqual([]);
      expect(values(first, "SELECT n FROM counters")).toEqual([1]);
      first.close();
      second.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("rebuilds a table without losing its children, view, trigger or index", () => {
    runner.upgrade([setup], AT);
    for (const sql of [
      "CREATE VIEW names AS SELECT name FROM parents",
      "CREATE TRIGGER log_insert AFTER INSERT ON parents BEGIN INSERT INTO audit VALUES ('new'); END",
      "CREATE INDEX by_hand ON parents (name)",
    ]) {
      driver.execute(sql, []);
    }
    expect(runner.upgrade([setup, rebuild], AT)).toEqual(["002"]);
    expect(values(driver, "SELECT id FROM children")).toEqual([1, 2]);
    expect(values(driver, "SELECT name FROM names")).toEqual([10, 20]);
    expect(objects(driver, "index")).toEqual(["by_hand"]);
    driver.execute("INSERT INTO parents (id, name) VALUES (3, 30)", []);
    expect(values(driver, "SELECT note FROM audit")).toEqual(["new"]);
    expect(values(driver, "PRAGMA foreign_keys")).toEqual([1]);
    expect(values(driver, "PRAGMA legacy_alter_table")).toEqual([0]);
  });

  it("leaves foreign keys the way it found them, also after a failure", () => {
    runner.upgrade([setup], AT);
    const broken = migration(
      "002",
      (op) => {
        op.recreateTable(before, after);
        op.execute("INSERT INTO missing VALUES (1)");
      },
      { downRevision: ["001"] },
    );
    expect(() => runner.upgrade([setup, broken], AT)).toThrow(/no such table/);
    expect(values(driver, "PRAGMA foreign_keys")).toEqual([1]);
    expect(objects(driver, "table")).toContain("parents");
    driver.execute("PRAGMA foreign_keys=OFF", []);
    runner.upgrade([setup, rebuild], AT);
    expect(values(driver, "PRAGMA foreign_keys")).toEqual([0]);
  });

  it("replaces a leftover copy, and finishes a rebuild that lost its table", () => {
    runner.upgrade([setup], AT);
    driver.execute('CREATE TABLE "__new_parents" (id INTEGER)', []);
    runner.upgrade([setup, rebuild], AT);
    expect(values(driver, "SELECT name FROM parents")).toEqual([10, 20]);

    driver.execute("DELETE FROM tempest_db_js_migrations WHERE revision = '002'", []);
    driver.execute("PRAGMA foreign_keys=OFF", []);
    driver.execute("PRAGMA legacy_alter_table=ON", []);
    driver.execute('ALTER TABLE parents RENAME TO "__new_parents"', []);
    expect(runner.upgrade([setup, rebuild], AT)).toEqual(["002"]);
    expect(values(driver, "SELECT name FROM parents")).toEqual([10, 20]);
    expect(objects(driver, "table")).not.toContain("__new_parents");
  });

  it("refuses a rebuild that would delete a column nobody declared", () => {
    runner.upgrade([setup], AT);
    driver.execute("ALTER TABLE parents ADD COLUMN extra TEXT", []);
    expect(() => runner.upgrade([setup, rebuild], AT)).toThrow(
      /columns the migrations do not know \(extra\)/,
    );
    expect(values(driver, "SELECT count(extra) FROM parents")).toEqual([0]);
  });

  it("refuses new orphans and broken views, and ignores the ones already there", () => {
    runner.upgrade([setup], AT);
    driver.execute("PRAGMA foreign_keys=OFF", []);
    driver.execute("INSERT INTO children VALUES (9, 99)", []);
    driver.execute("CREATE VIEW stale AS SELECT * FROM gone", []);
    driver.execute("PRAGMA foreign_keys=ON", []);
    expect(runner.upgrade([setup, rebuild], AT)).toEqual(["002"]);

    const orphaning = migration("003", (op) => {
      op.recreateTable(after, before);
      op.execute("DELETE FROM parents WHERE id = 1");
    });
    expect(() => runner.upgrade([setup, rebuild, orphaning], AT)).toThrow(
      /whose parent does not exist: children → parents/,
    );
    driver.execute("CREATE VIEW names AS SELECT name FROM parents", []);
    const { name: _name, ...columns } = after.columns;
    const unnamed = migration("003", (op) =>
      op.recreateTable(after, { ...after, columns }),
    );
    expect(() => runner.upgrade([setup, rebuild, unnamed], AT)).toThrow(
      /breaks the views 'names'/,
    );
    expect(values(driver, "SELECT id FROM parents")).toEqual([1, 2]);
  });

  it("applies foreign_keys from the SQL before the transaction, where it counts", () => {
    runner.upgrade([setup], AT);
    const manual = migration(
      "002",
      (op) =>
        op.execute(`
          PRAGMA foreign_keys=off;
          CREATE TABLE p2 (id INTEGER PRIMARY KEY, name TEXT);
          INSERT INTO p2 SELECT id, name FROM parents;
          DROP TABLE parents;
          ALTER TABLE p2 RENAME TO parents;
          PRAGMA foreign_keys=on;
        `),
      { downRevision: ["001"] },
    );
    runner.upgrade([setup, manual], AT);
    expect(values(driver, "SELECT id FROM children")).toEqual([1, 2]);
    expect(values(driver, "PRAGMA foreign_keys")).toEqual([1]);
  });

  it("drops a parent table without deleting the rows that point at it", () => {
    const loose = migration("001", (op) => {
      op.createTable(before);
      op.execute(
        "CREATE TABLE children (parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE); INSERT INTO parents VALUES (1, 'a'); INSERT INTO children VALUES (1)",
      );
    });
    runner.upgrade([loose], AT);
    const drop = migration("002", (op) => op.dropTable(before));
    expect(() => runner.upgrade([loose, drop], AT)).toThrow(/parent does not exist/);
    expect(values(driver, "SELECT count(*) FROM children")).toEqual([1]);
  });

  it("changes a column recorded as alter_column by rebuilding the table", () => {
    runner.upgrade([setup], AT);
    const alter = migration("002", (op) => {
      op.alterColumn(
        "parents",
        "name",
        before.columns.name as never,
        after.columns.name as never,
      );
      op.addConstraint("parents", {
        type: "unique",
        constraint: { name: "uq_parents_name", columns: ["name"] },
      });
    });
    runner.upgrade([setup, alter], AT);
    expect(values(driver, "SELECT typeof(name) FROM parents")).toEqual([
      "integer",
      "integer",
    ]);
    expect(() =>
      driver.execute("INSERT INTO parents (id, name) VALUES (3, 10)", []),
    ).toThrow(/UNIQUE/);
    runner.downgrade([setup, alter]);
    expect(values(driver, "SELECT typeof(name) FROM parents")).toEqual(["text", "text"]);
  });

  it("waits for its own turn and says so when the connection is in a transaction", () => {
    driver.execute("BEGIN", []);
    expect(() => runner.upgrade([setup], AT)).toThrow(/already has a transaction open/);
    driver.execute("ROLLBACK", []);
  });

  it("does not create the version table to answer what is applied", () => {
    expect([...runner.applied()]).toEqual([]);
    expect(objects(driver, "table")).toEqual([]);
  });
});

describe("MigrationRunner — op.execute()", () => {
  let driver: NodeSqliteDriver;
  let runner: MigrationRunner;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    runner = new MigrationRunner(driver, "sqlite");
  });
  afterEach(() => driver.close());

  it("runs a statement that starts with a comment", () => {
    runner.upgrade(
      [migration("001", (op) => op.execute("-- the table\nCREATE TABLE t (id INTEGER)"))],
      AT,
    );
    expect(objects(driver, "table")).toContain("t");
  });

  it("runs every statement of a script, and none when it is only comments", () => {
    const script = `
      CREATE TABLE t (note TEXT); /* ; */
      CREATE TRIGGER no_empty BEFORE INSERT ON t BEGIN
        SELECT CASE WHEN NEW.note = ';' THEN RAISE(ABORT, 'no; way') END;
        SELECT 1;
      END;
      INSERT INTO t VALUES ('a; b'), ('it''s');
    `;
    runner.upgrade(
      [
        migration("001", (op) => {
          op.execute(script);
          op.execute("-- nothing here\n");
        }),
      ],
      AT,
    );
    expect(values(driver, "SELECT note FROM t")).toEqual(["a; b", "it's"]);
    expect(() => driver.execute("INSERT INTO t VALUES (';')", [])).toThrow(/no; way/);
  });

  it("refuses a BEGIN or COMMIT of its own before running anything", () => {
    const own = migration("001", (op) => {
      op.execute("CREATE TABLE t (id INTEGER)");
      op.execute("BEGIN; INSERT INTO t VALUES (1); COMMIT;");
    });
    const error = failureOf(() => runner.upgrade([own], AT));
    expect(error.message).toMatch(/Remove the BEGIN\/COMMIT.*transaction: false/);
    expect(error.state).toBe("untouched");
    expect(objects(driver, "table")).toEqual([]);

    expect(runner.upgrade([{ ...own, transaction: false }], AT)).toEqual(["001"]);
    expect(values(driver, "SELECT id FROM t")).toEqual([1]);
  });

  it("refuses to leave a transaction open behind it", () => {
    const open = migration("001", (op) => op.execute("BEGIN; SELECT 1"), {
      transaction: false,
    });
    expect(() => runner.upgrade([open], AT)).toThrow(/never commits it/);
  });

  it("points at the opt-out when a statement cannot run in a transaction", () => {
    const vacuum = migration("001", (op) => op.execute("VACUUM"));
    expect(() => runner.upgrade([vacuum], AT)).toThrow(/add `transaction: false`/);
    expect(runner.upgrade([{ ...vacuum, transaction: false }], AT)).toEqual(["001"]);
  });

  it.each([
    ["PRAGMA journal_mode = WAL", "journal_mode"],
    ["pragma main.journal_mode('wal')", "journal_mode"],
    ["PRAGMA synchronous=NORMAL", "synchronous"],
    ["PRAGMA auto_vacuum = FULL", "auto_vacuum"],
    ["PRAGMA page_size = 8192", "page_size"],
    ["PRAGMA wal_checkpoint", "wal_checkpoint"],
  ])("refuses %s in a transaction, where it does nothing", (sql, name) => {
    const own = migration("001", (op) => op.execute(sql));
    const error = failureOf(() => runner.upgrade([own], AT));
    expect(error.message).toContain(
      `PRAGMA ${name} has no effect inside a transaction, and the migration runs in one. Move it to a migration of its own and add \`transaction: false\` to that migration.`,
    );
    expect(error.state).toBe("untouched");
    expect([...runner.applied()]).toEqual([]);
    expect(runner.upgrade([{ ...own, transaction: false }], AT)).toEqual(["001"]);
  });

  it("changes the journal mode of a file outside a transaction", () => {
    const directory: string = mkdtempSync(join(tmpdir(), "tempest-db-js-"));
    const file = NodeSqliteDriver.open(join(directory, "app.db"));
    const wal = migration("001", (op) => op.execute("PRAGMA journal_mode = WAL"), {
      transaction: false,
    });
    new MigrationRunner(file, "sqlite").upgrade([wal], AT);
    expect(values(file, "PRAGMA journal_mode")).toEqual(["wal"]);
    file.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("lets a migration read a pragma and set one that works in a transaction", () => {
    runner.upgrade(
      [
        migration("001", (op) =>
          op.execute(
            "PRAGMA journal_mode; PRAGMA user_version = 7; PRAGMA cache_size(9)",
          ),
        ),
      ],
      AT,
    );
    expect(values(driver, "PRAGMA user_version")).toEqual([7]);
  });

  it("says what stays when a migration without a transaction fails", () => {
    const failing = migration(
      "001",
      (op) => op.execute("CREATE TABLE t (id INTEGER); INSERT INTO missing VALUES (1)"),
      { transaction: false },
    );
    const error = failureOf(() => runner.upgrade([failing], AT));
    expect(error.state).toBe("partly applied");
    expect(objects(driver, "table")).toContain("t");
    expect([...runner.applied()]).toEqual([]);
  });
});

describe("MigrationRunner — downgrade", () => {
  let driver: NodeSqliteDriver;
  let runner: MigrationRunner;

  beforeEach(() => {
    driver = NodeSqliteDriver.open(":memory:");
    runner = new MigrationRunner(driver, "sqlite");
  });
  afterEach(() => driver.close());

  /** A migration that creates one table and drops it on the way back. */
  const table = (revision: string, parents: string[] = []): Migration =>
    migration(revision, (op) => op.execute(`CREATE TABLE t_${revision} (id INTEGER)`), {
      downRevision: parents,
      down: (op) => op.execute(`DROP TABLE t_${revision}`),
    });

  it("only takes a whole number of revisions, at least one", async () => {
    const all = [table("1"), table("2", ["1"])];
    runner.upgrade(all, AT);
    for (const steps of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => runner.downgrade(all, steps)).toThrow(RangeError);
    }
    const wrapped = new AsyncMigrationRunner(driver, "sqlite");
    await expect(wrapped.downgrade(all, 0)).rejects.toThrow(RangeError);
    expect([...runner.applied()].sort()).toEqual(["1", "2"]);
  });

  it("stops when down() throws, instead of guessing the way back", () => {
    const oneWay = migration("001", (op) => op.createTable(before), {
      down: () => {
        throw new Error("the old values are gone");
      },
    });
    runner.upgrade([oneWay], AT);
    const error = failureOf(() => runner.downgrade([oneWay]));
    expect(error.message).toMatch(/failed to revert.*the old values are gone/);
    expect(error.state).toBe("untouched");
    expect(objects(driver, "table")).toContain("parents");
    expect([...runner.applied()]).toEqual(["001"]);
  });

  it("inverts up() when down() records nothing", () => {
    const silent = migration("001", (op) => op.createTable(before));
    runner.upgrade([silent], AT);
    expect(runner.downgrade([silent])).toEqual(["001"]);
    expect(objects(driver, "table")).not.toContain("parents");
  });

  it("reverts branches in the reverse order they were applied", () => {
    const root = table("root");
    const a = table("a", ["root"]);
    const b = table("b", ["root"]);
    const a2 = table("a2", ["a"]);
    runner.upgrade([root, b], "2026-01-01T00:00:00.000Z");
    runner.upgrade([root, a, b], "2026-01-02T00:00:00.000Z");
    expect(runner.downgrade([root, a, b])).toEqual(["a"]);
    runner.upgrade([root, a, a2, b], "2026-01-03T00:00:00.000Z");
    expect(runner.downgrade([root, a, a2, b], 3)).toEqual(["a2", "a", "b"]);
    expect([...runner.applied()]).toEqual(["root"]);
  });

  it("refuses to revert a revision without a file, or the one under it", () => {
    const root = table("root");
    const tip = table("tip", ["root"]);
    runner.upgrade([root, tip], AT);
    expect(() => runner.downgrade([root])).toThrow(
      /tip is applied, but no migration file/,
    );
    expect([...runner.applied()].sort()).toEqual(["root", "tip"]);
  });
});

describe("AsyncMigrationRunner", () => {
  it("takes a sync driver and pins an async one for the whole run", async () => {
    const driver = NodeSqliteDriver.open(":memory:");
    const used: string[] = [];
    const handle = (name: string) => ({
      execute: async (sql: string, params: readonly unknown[]) => {
        used.push(name);
        return driver.execute(sql, params);
      },
      close: async () => undefined,
    });
    let released = 0;
    const pool = {
      ...handle("pool"),
      reserve: async () => ({
        ...handle("pinned"),
        release: async () => {
          released += 1;
        },
      }),
    };
    const runner = new AsyncMigrationRunner(pool, "sqlite");
    expect(await runner.upgrade([setup, rebuild], AT)).toEqual(["001", "002"]);
    expect(new Set(used)).toEqual(new Set(["pinned"]));
    expect(released).toBe(1);
    expect(await new AsyncMigrationRunner(driver, "sqlite").applied()).toEqual(
      new Set(["001", "002"]),
    );
    driver.close();
  });
});

describe("an index declared by the model", () => {
  it("is created once by a rebuild", () => {
    class Indexed extends Model {
      static override tablename = "parents";
      static override tableArgs = () => [index(["name"])];
      id = column.integer().primaryKey();
      name = column.varchar(80).notNull();
    }
    const driver = NodeSqliteDriver.open(":memory:");
    const runner = new MigrationRunner(driver, "sqlite");
    const indexed = reflectTable(Indexed);
    const create = migration("001", (op) => op.createTable(indexed));
    const change = migration("002", (op) =>
      op.recreateTable(indexed, {
        ...indexed,
        columns: { ...indexed.columns, name: after.columns.name as never },
      }),
    );
    runner.upgrade([create, change], AT);
    expect(objects(driver, "index")).toEqual(["ix_parents_name"]);
    driver.close();
  });
});
