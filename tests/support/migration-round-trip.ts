/**
 * The promise every migration makes, checked on one random pair of schemas.
 *
 * Going from A to B leaves the database exactly as creating B does, keeps the rows,
 * leaves nothing for a second autogenerate or for `check`, and going back leaves it
 * exactly as it was.
 */
import { stripTypeScriptTypes } from "node:module";
import type { AsyncDriver, SyncDriver } from "../../src/index.js";
import { canonical } from "../../src/migrations/canonical.js";
import {
  type Migration,
  generateMigration,
  planMigration,
  reflectSchema,
  replaySchema,
  runMigrationCli,
} from "../../src/migrations/index.js";
import type { Operation, RenameCandidate, SchemaIR } from "../../src/migrations/index.js";
import { invertAll } from "../../src/migrations/operations.js";
import { orderOperations } from "../../src/migrations/order.js";
import {
  Random,
  SchemaGenerator,
  type SchemaSpec,
  modelsOf,
  rowsFit,
  rowsOf,
  sharedColumns,
} from "./schema-fuzz.js";
import { runStrictly } from "./script-client.js";

/** A database the promise is checked on. */
export interface Playground {
  readonly dialect: "sqlite" | "postgresql";
  /** Start over with an empty database. */
  empty(): Promise<SyncDriver | AsyncDriver>;
  /** Run statements without the foreign keys being checked. */
  load(statements: readonly string[]): Promise<void>;
  /** Run one statement of a script, always on the same connection. */
  send(sql: string): unknown;
  /** Everything the catalog knows, one line each, in no particular order. */
  catalog(): Promise<string[]>;
}

/** What came out of one pair. */
export interface RoundTrip {
  readonly problems: readonly string[];
  /** Whether there were rows on the way up, and on the way down. */
  readonly rows: readonly [boolean, boolean];
  readonly log: readonly string[];
}

const AT = "2026-01-01T00:00:00.000Z";

/** Load a generated file the way an application does: from its source. */
async function load(source: string): Promise<Migration> {
  const code: string = stripTypeScriptTypes(source);
  const module = (await import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  )) as { default: Migration };
  return module.default;
}

/** Write a migration and load it back. */
function build(
  revision: string,
  parents: string[],
  operations: readonly Operation[],
): Promise<Migration> {
  return load(
    generateMigration({ revision, downRevision: parents, label: revision, operations }),
  );
}

/** What two catalogs do not have in common. */
function compare(label: string, expected: string[], actual: string[]): string[] {
  const lines: string[] = [
    ...expected.filter((line) => !actual.includes(line)).map((line) => `- ${line}`),
    ...actual.filter((line) => !expected.includes(line)).map((line) => `+ ${line}`),
  ];
  return lines.length > 0 ? [`${label}: ${lines.join("\n    ")}`] : [];
}

/** Quote a name. */
const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Look a renamed table or column up under its old name. */
function originalNames(renames: readonly RenameCandidate[]): {
  table(name: string): string;
  column(table: string, name: string): string;
} {
  const backwards: RenameCandidate[] = [...renames].reverse();
  const table = (name: string): string =>
    backwards.reduce(
      (current, rename) =>
        rename.kind === "table" && rename.to === current ? rename.from : current,
      name,
    );
  const column = (owner: string, name: string): string => {
    let currentTable: string = owner;
    let current: string = name;
    for (const rename of backwards) {
      if (rename.kind === "table" && rename.to === currentTable) {
        currentTable = rename.from;
      } else if (
        rename.kind === "column" &&
        rename.table === currentTable &&
        rename.to === current
      ) {
        current = rename.from;
      }
    }
    return current;
  };
  return { table, column };
}

/**
 * Check one pair of schemas.
 *
 * Every other pair goes up through the script of `upgrade --sql`, which has to leave
 * what the command leaves.
 *
 * @param seed What the pair is made from.
 * @param playground The database.
 * @returns What went wrong; empty problems when the promise holds.
 */
export async function roundTrip(
  seed: number,
  playground: Playground,
): Promise<RoundTrip> {
  const { dialect } = playground;
  const generator = new SchemaGenerator(new Random(seed), dialect);
  const before: SchemaSpec = generator.schema();
  const { schema: after, renames, log } = generator.mutate(before);
  const [oldModels, newModels] = [modelsOf(before), modelsOf(after)];
  const problems: string[] = [];
  let stage = "fresh";
  let rows: [boolean, boolean] = [false, false];
  try {
    let driver: SyncDriver | AsyncDriver = await playground.empty();
    const run = async (
      argv: string[],
      migrations: Migration[],
      models = newModels,
    ): Promise<string[]> => {
      const config = { driver, dialect, migrations, models, appliedAt: AT };
      if (seed % 2 === 0 && argv[0] === "upgrade") {
        const { lines } = await runMigrationCli([...argv, "--sql"], config);
        await runStrictly(lines, playground.send);
        return [];
      }
      const result = await runMigrationCli(argv, config);
      return result.code === 0 ? [] : result.lines;
    };
    const values = async (columns: [string, string][]): Promise<string[]> => {
      const found: string[] = [];
      for (const [table, column] of columns) {
        const { rows: read } = await driver.execute(
          `SELECT CAST(${quote(column)} AS text) AS v FROM ${quote(table)} ORDER BY 1`,
          [],
        );
        found.push(JSON.stringify(read.map((row) => (row as { v: unknown }).v)));
      }
      return found;
    };

    const direct = [
      await build(
        "b",
        [],
        planMigration({ tables: {} }, reflectSchema(newModels), { dialect }),
      ),
    ];
    await run(["upgrade"], direct);
    const wanted: string[] = await playground.catalog();
    problems.push(
      ...(await run(["check"], direct)).map((line) => `check fresh: ${line}`),
    );

    stage = "first";
    driver = await playground.empty();
    const first: Migration = await build(
      "a",
      [],
      planMigration({ tables: {} }, reflectSchema(oldModels), { dialect }),
    );
    await run(["upgrade"], [first], oldModels);
    const original: string[] = await playground.catalog();

    stage = "plan";
    const operations: Operation[] = planMigration(
      replaySchema([first]),
      reflectSchema(newModels),
      { dialect, renames },
    );
    const history: Migration[] = [first, await build("b", ["a"], operations)];
    const start: SchemaIR = replaySchema([first]);
    const ways: [string, readonly Operation[], SchemaIR][] = [
      ["up", operations, start],
      ["down", invertAll(operations), replaySchema(history)],
    ];
    for (const [way, written, schema] of ways) {
      if (canonical(orderOperations(written, schema)) !== canonical(written)) {
        problems.push(`the generated order of the way ${way} was changed`);
      }
    }

    stage = "up";
    const names = originalNames(renames);
    const forward = rowsFit(before, after, names.table, names.column);
    if (forward) await playground.load(rowsOf(before, dialect));
    const kept = sharedColumns(before, after, names.table, names.column);
    const stored: string[] = await values(kept.map(({ from }) => from));
    await run(["upgrade"], history);
    problems.push(...compare("up", wanted, await playground.catalog()));
    problems.push(
      ...compare("rows up", stored, await values(kept.map(({ to }) => to))),
      ...(await run(["check"], history)).map((line) => `check: ${line}`),
    );
    const again: Operation[] = planMigration(
      replaySchema(history),
      reflectSchema(newModels),
      { dialect },
    );
    if (again.length > 0) {
      problems.push(`second autogenerate: ${again.map((op) => op.kind).join(", ")}`);
    }

    stage = "down";
    const newTable = (name: string): string =>
      Object.keys(after).find((candidate) => names.table(candidate) === name) ?? "";
    const newColumn = (table: string, column: string): string =>
      Object.keys(after[newTable(table)]?.columns ?? {}).find(
        (candidate) => names.column(newTable(table), candidate) === column,
      ) ?? "";
    const backward: boolean = forward && rowsFit(after, before, newTable, newColumn);
    if (!backward) {
      await playground.load(
        Object.keys(after).map((table) => `DELETE FROM ${quote(table)}`),
      );
    }
    rows = [forward, backward];
    await run(["downgrade", "1"], history, oldModels);
    problems.push(...compare("down", original, await playground.catalog()));
    if (backward) {
      problems.push(
        ...compare("rows down", stored, await values(kept.map(({ from }) => from))),
      );
    }
  } catch (error) {
    problems.push(`${stage}: ${(error as Error).message}`);
  }
  return { problems, rows, log };
}

/** What a series of pairs came to. */
export interface Series {
  /** One entry for each pair that broke the promise, with the seed to run it again. */
  readonly failures: readonly string[];
  readonly withRowsUp: number;
  readonly withRowsDown: number;
}

/**
 * Check a series of pairs.
 *
 * @param playground The database.
 * @param first The first seed.
 * @param count How many pairs.
 */
export async function series(
  playground: Playground,
  first: number,
  count: number,
): Promise<Series> {
  const failures: string[] = [];
  let [withRowsUp, withRowsDown] = [0, 0];
  for (let seed = first; seed < first + count; seed += 1) {
    const { problems, rows, log } = await roundTrip(seed, playground);
    withRowsUp += Number(rows[0]);
    withRowsDown += Number(rows[1]);
    if (problems.length > 0) {
      failures.push(`seed ${seed} (${log.join("; ")})\n  ${problems.join("\n  ")}`);
    }
  }
  return { failures, withRowsUp, withRowsDown };
}
