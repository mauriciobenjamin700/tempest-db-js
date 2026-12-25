/**
 * The generated file is TypeScript somebody compiles, reads and runs, and the script
 * `upgrade --sql` prints is one somebody else runs instead of the command.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import {
  Model,
  type ModelClass,
  NodeSqliteDriver,
  column,
  index,
  sql,
} from "../src/index.js";
import {
  type CliResult,
  DuplicateRevision,
  type Migration,
  type Operation,
  generateMigration,
  makeRevisionId,
  planMigration,
  reflectSchema,
  replaySchema,
  runMigrationCli,
  topoOrder,
} from "../src/migrations/index.js";
import { recordOperations } from "../src/migrations/migration.js";

const root = join(import.meta.dirname, "..");
const folder = mkdtempSync(join(root, "node_modules", ".tempest-codegen-"));
afterAll(() => rmSync(folder, { recursive: true }));

/** What the strictest settings a project may have say about a file. */
function compile(source: string): string[] {
  const file = join(folder, `m${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, source);
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    verbatimModuleSyntax: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [join(root, "node_modules/@types")],
    paths: { "tempest-db-js/migrations": [join(root, "src/migrations/index.ts")] },
  });
  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file?.fileName === file)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

/** Load a generated file. */
async function load(source: string): Promise<Migration> {
  const code = Buffer.from(stripTypeScriptTypes(source)).toString("base64");
  const url = `data:text/javascript;base64,${code}`;
  return ((await import(/* @vite-ignore */ url)) as { default: Migration }).default;
}

class Everything extends Model {
  static override tablename = "everything";
  static override tableArgs = () => [
    index(["big"], { where: { big: { gt: 9_007_199_254_740_993n } } }),
  ];
  id = column.integer().primaryKey();
  big = column.bigInteger().default(9_007_199_254_740_993n);
  at = column.datetime().default(new Date("2026-01-02T03:04:05.006Z"));
  bytes = column.blob().default(new Uint8Array([0, 255]));
  ratio = column.double().default(Number.POSITIVE_INFINITY);
  data = column.json().default({ quote: "it's", list: [1, null] });
  made = column.timestamp().default(sql.now());
  kind = column.enum("a", "b").notNull().default("a");
}
const models = [Everything as unknown as ModelClass];
const plan = (): Operation[] => planMigration({ tables: {} }, reflectSchema(models));
const draft = (operations: Operation[], revision = "r1"): string =>
  generateMigration({ revision, downRevision: [], label: "it's", operations });

describe("a generated migration", () => {
  it("compiles under a strict configuration", () => {
    expect(compile(draft(plan()))).toEqual([]);
    expect(compile(draft([]))).toEqual([]);
    expect(compile(draft([{ kind: "execute", up: "SELECT 1", down: null }]))).toEqual([]);
  }, 60_000);

  it("holds every value a default can have", async () => {
    const migration = await load(draft(plan()));
    expect(recordOperations(migration, "up")).toEqual(plan());
    expect(
      planMigration(replaySchema([migration]), reflectSchema(models), {
        dialect: "sqlite",
      }),
    ).toEqual([]);
  });

  it("loads when it has no way back, and says so when asked for it", async () => {
    const migration = await load(
      draft([{ kind: "execute", up: "DELETE FROM a", down: null }]),
    );
    expect(replaySchema([migration])).toEqual({ tables: {} });
    expect(() => recordOperations(migration, "down")).toThrow(/irreversible migration/);
  });
});

describe("revision ids", () => {
  const generate = async (
    migrations: Migration[],
    appliedAt = "2026-01-01T00:00:00.000Z",
  ): Promise<string> => {
    const driver = NodeSqliteDriver.open(":memory:");
    const { lines } = await runMigrationCli(["revision", "-m", "add users"], {
      driver,
      dialect: "sqlite",
      migrations,
      appliedAt,
    });
    driver.close();
    return /revision = "(.*)"/.exec(lines.join("\n"))?.[1] ?? "";
  };
  const empty = (revision: string): Migration => ({
    revision,
    downRevision: [],
    label: `label of ${revision}`,
    up: () => undefined,
    down: () => undefined,
  });

  it("differ for two people who say the same thing at different times", async () => {
    expect(await generate([], "2026-01-01T00:00:00.000Z")).not.toBe(
      await generate([], "2026-01-01T00:00:01.000Z"),
    );
  });

  it("are never one the history already has", async () => {
    const taken = await generate([empty("head")]);
    const history = [empty(taken), { ...empty("head"), downRevision: [taken] }];
    expect(await generate(history)).not.toBe(taken);
  });

  it("stay the same for the same arguments", () => {
    expect(makeRevisionId("add users", ["b", "a"])).toBe(
      makeRevisionId("add users", ["a", "b"]),
    );
  });

  it("that are repeated stop everything, by name", () => {
    expect(() => topoOrder([empty("same"), empty("same")])).toThrow(DuplicateRevision);
    expect(() => topoOrder([empty("same"), empty("same")])).toThrow(/label of same/);
  });
});

describe("upgrade --sql", () => {
  const migrations: Migration[] = [
    {
      revision: "a",
      downRevision: [],
      label: "it's\nfirst",
      up: (op) => {
        op.execute("CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT) -- parents");
        op.execute("INSERT INTO p VALUES (1, 'a;b'); INSERT INTO p VALUES (2, 'c')");
      },
      down: (op) => op.execute("DROP TABLE p"),
    },
    {
      revision: "b",
      downRevision: ["a"],
      transaction: false,
      up: (op) => op.execute("CREATE INDEX ip ON p (v)"),
      down: (op) => op.execute("DROP INDEX ip"),
    },
  ];
  const run = (driver: NodeSqliteDriver, ...argv: string[]): Promise<CliResult> =>
    runMigrationCli(argv, { driver, dialect: "sqlite", migrations });

  it("prints a script that leaves the database as the command does", async () => {
    const file = join(folder, "by-hand.db");
    const byHand = NodeSqliteDriver.open(file);
    const { lines } = await run(byHand, "upgrade", "--sql");
    const shell = new DatabaseSync(file);
    shell.exec(lines.filter((line) => !line.startsWith(".")).join("\n"));
    shell.close();
    expect((await run(byHand, "current")).lines).toEqual(["a", "b"]);
    expect((await run(byHand, "upgrade")).lines).toEqual(["nothing to upgrade"]);
    expect((await run(byHand, "upgrade", "--sql")).lines).toEqual([
      "-- nothing to upgrade",
    ]);

    const byCommand = NodeSqliteDriver.open(":memory:");
    await run(byCommand, "upgrade");
    const objects = (driver: NodeSqliteDriver): unknown[] => [
      ...driver.execute("SELECT name, sql FROM sqlite_master ORDER BY name", []).rows,
      ...driver.execute("SELECT * FROM p ORDER BY id", []).rows,
    ];
    expect(objects(byHand)).toEqual(objects(byCommand));
    byHand.close();
    byCommand.close();
  });

  it("puts each migration in the transaction it would have", async () => {
    const driver = NodeSqliteDriver.open(":memory:");
    const { lines } = await run(driver, "upgrade", "--sql");
    driver.close();
    const own = lines.slice(lines.indexOf("-- a (it's first)"));
    expect(own.filter((line) => /^(BEGIN|COMMIT|--)/.test(line))).toEqual([
      "-- a (it's first)",
      "BEGIN IMMEDIATE;",
      "COMMIT;",
      "-- b",
    ]);
  });
});

describe("warnings", () => {
  it("name the data a generated migration deletes", async () => {
    const driver = NodeSqliteDriver.open(":memory:");
    const old = await load(draft(plan()));
    const { code, warnings } = await runMigrationCli(
      ["revision", "-m", "clean", "--autogenerate"],
      { driver, dialect: "sqlite", migrations: [old], models: [] },
    );
    driver.close();
    expect(code).toBe(0);
    expect(warnings).toEqual([
      "drops the table everything and its data; if it was renamed, generate again with --rename-table everything:<new name>",
    ]);
  });
});
