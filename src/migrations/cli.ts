/**
 * tempest-db-js — migration CLI (programmatic core).
 *
 * `runMigrationCli(argv, config)` dispatches Alembic-style commands against a
 * driver + a set of migrations + (optionally) the models. It returns lines and
 * an exit code rather than touching `process`, so it is fully testable; a thin
 * `bin` wrapper just maps `process.argv`/`process.exit` onto it.
 */

import type { AsyncDriver, SyncDriver } from "../engine.js";
import type { ModelClass } from "../index.js";
import type { Dialect } from "../url.js";
import type { RunContext } from "./apply.js";
import { canonical } from "./canonical.js";
import { type ParsedArgs, UsageError, parseArgs } from "./cli-args.js";
import { generateMigration, makeRevisionId } from "./codegen.js";
import { runPinned, runStepsAsync } from "./effects.js";
import { heads as graphHeads, topoOrder } from "./graph.js";
import { type PostgresCatalog, readPostgresCatalog } from "./introspect-postgres.js";
import { checkDriftAsync } from "./introspect.js";
import { type SchemaIR, reflectSchema } from "./ir.js";
import type { Migration } from "./migration.js";
import type { Operation } from "./operations.js";
import { describeOperation, planMigration } from "./plan.js";
import { type RenameCandidate, detectSchemaRenames } from "./renames.js";
import { planRepairs } from "./repair.js";
import { replaySchema } from "./replay.js";
import { AsyncMigrationRunner } from "./runner.js";
import { upgradeScript } from "./script.js";
import { applyOperation } from "./state.js";
import { destructiveChanges, momentDefaults, narrowerTypes } from "./warnings.js";

/** Configuration the CLI operates against. */
export interface CliConfig {
  /**
   * The driver for the live database — sync (SQLite) or async (PostgreSQL,
   * MySQL). Both are accepted, so a Postgres migration runs through the same
   * commands as a SQLite one.
   *
   * `runMigrationCli` leaves it open: whoever opened it closes it. The `tempest-db`
   * executable loads the config to run one command, and closes it at the end.
   */
  readonly driver: SyncDriver | AsyncDriver;
  readonly dialect: Dialect;
  readonly migrations: readonly Migration[];
  readonly models?: readonly ModelClass[];
  /** Timestamp recorded with each applied revision. Defaults to the current time. */
  readonly appliedAt?: string;
}

/** The result of a CLI run. */
export interface CliResult {
  readonly code: number;
  readonly lines: string[];
  /**
   * What the user should read before going on, such as the data a generated migration
   * deletes. Apart from `lines`, because those are often redirected to a file.
   */
  readonly warnings?: readonly string[];
}

/**
 * Identity helper for authoring a typed migration config file. Gives editor
 * autocompletion and type-checking on the object the `tempest-db` bin loads.
 *
 * @example
 * ```ts
 * // tempest-db.config.mjs
 * import { defineMigrationConfig } from "tempest-db-js/migrations";
 * import { NodeSqliteDriver } from "tempest-db-js";
 * import { migrations } from "./migrations/index.js";
 * import { User } from "./models.js";
 *
 * export default defineMigrationConfig({
 *   driver: NodeSqliteDriver.open("app.db"),
 *   dialect: "sqlite",
 *   migrations,
 *   models: [User],
 * });
 * ```
 *
 * @param config The migration config to pass through unchanged.
 * @returns The same config, typed as `CliConfig`.
 */
export function defineMigrationConfig(config: CliConfig): CliConfig {
  return config;
}

/** The commands, as shown when one is not understood. */
const USAGE =
  "commands: current | history | heads | upgrade [--sql] | downgrade [N] | check | revision -m <msg> [--autogenerate [--autorename] [--rename-table <from>:<to>] [--rename-column <table>.<from>:<to>]] [--repair]";

/** What `check` adds when the database itself went wrong. */
const REPAIR_HINT =
  "the database is not what its own migrations describe; `revision -m <msg> --repair` generates the migration that puts it right";

/** A result, with the warnings only when there are any. */
function result(code: number, lines: string[], warnings: readonly string[]): CliResult {
  return warnings.length > 0 ? { code, lines, warnings } : { code, lines };
}

/** The result of a command that did its job. */
const ok = (lines: string[], warnings: readonly string[] = []): CliResult =>
  result(0, lines, warnings);

/** The result of a command that did not, or that found something wrong. */
const fail = (lines: string[], warnings: readonly string[] = []): CliResult =>
  result(1, lines, warnings);

/**
 * Read the renames spelled out on the command line.
 *
 * @param args The command's arguments.
 * @returns The renames, tables first.
 * @throws UsageError When one is not in the expected form.
 */
function parseRenames(args: ParsedArgs): RenameCandidate[] {
  const tables: RenameCandidate[] = args.list("--rename-table").map((spec) => {
    const [, from, to] = /^([^:]+):([^:]+)$/.exec(spec) ?? [];
    if (!from || !to) {
      throw new UsageError(`--rename-table takes <from>:<to>, got ${spec}`);
    }
    return { kind: "table", from, to };
  });
  const columns: RenameCandidate[] = args.list("--rename-column").map((spec) => {
    const [, table, from, to] = /^([^:]+)\.([^:.]+):([^:.]+)$/.exec(spec) ?? [];
    if (!table || !from || !to) {
      throw new UsageError(`--rename-column takes <table>.<from>:<to>, got ${spec}`);
    }
    return { kind: "column", table, from, to };
  });
  return [...tables, ...columns];
}

/** What `revision --autogenerate` plans, or the reason it cannot. */
function autogenerate(
  args: ParsedArgs,
  config: CliConfig,
  models: readonly ModelClass[],
): Operation[] {
  const current: SchemaIR = replaySchema(config.migrations);
  const target: SchemaIR = reflectSchema(models);
  const { dialect } = config;
  const explicit: RenameCandidate[] = parseRenames(args);
  if (!args.has("--autorename")) {
    return planMigration(current, target, { dialect, renames: explicit });
  }
  const renamed: SchemaIR = planMigration(current, target, { renames: explicit })
    .filter((op) => op.kind === "rename_table" || op.kind === "rename_column")
    .reduce(applyOperation, current);
  const renames: RenameCandidate[] = [
    ...explicit,
    ...detectSchemaRenames(renamed, target),
  ];
  return planMigration(current, target, { dialect, renames });
}

/** The moment a command runs at. */
const clock = (config: CliConfig): string => config.appliedAt ?? new Date().toISOString();

/** An id no migration has yet. */
function freeRevisionId(
  label: string,
  parents: readonly string[],
  content: string,
  migrations: readonly Migration[],
): string {
  const taken: Set<string> = new Set(migrations.map((m) => m.revision));
  let id: string = makeRevisionId(label, parents, content);
  for (let salt = 1; taken.has(id); salt += 1) {
    id = makeRevisionId(label, parents, `${content}|${salt}`);
  }
  return id;
}

/** What the files and the version table do not agree on. */
interface HistoryGap {
  /** The migrations the database does not have yet, in the order they run. */
  readonly pending: readonly Migration[];
  /** The revisions the database has and no file does. */
  readonly unknown: readonly string[];
}

/** Compare the files with what the database says it has. */
async function historyGap(config: CliConfig): Promise<HistoryGap> {
  const runner = new AsyncMigrationRunner(config.driver, config.dialect);
  const applied: Set<string> = await runner.applied();
  const files: Set<string> = new Set(config.migrations.map((m) => m.revision));
  return {
    pending: topoOrder(config.migrations).filter((m) => !applied.has(m.revision)),
    unknown: [...applied].filter((id) => !files.has(id)).sort(),
  };
}

/** A migration, as the commands show it. */
const described = ({ revision, label }: Migration): string =>
  label ? `${revision} — ${label}` : revision;

/** Compare a PostgreSQL database with its own history. */
async function repairs(config: CliConfig): Promise<Operation[]> {
  const catalog: PostgresCatalog = await runStepsAsync(
    readPostgresCatalog(),
    config.driver,
  );
  return planRepairs(catalog, replaySchema(config.migrations));
}

/**
 * What `revision --repair` plans.
 *
 * The database is compared with the history, so all of the history has to be in it:
 * with a migration pending, what that one would do looks like damage.
 *
 * @throws UsageError When the database cannot be repaired this way.
 */
async function repair(config: CliConfig): Promise<Operation[]> {
  const { driver, dialect, migrations } = config;
  if (dialect !== "postgresql") {
    throw new UsageError(
      "--repair is for PostgreSQL; on SQLite a table is rebuilt whole",
    );
  }
  const { pending } = await historyGap(config);
  if (pending.length > 0) {
    throw new UsageError(
      `--repair compares the database with its history; run upgrade first (pending: ${pending.map((m) => m.revision).join(", ")})`,
    );
  }
  const catalog: PostgresCatalog = await runStepsAsync(readPostgresCatalog(), driver);
  return planRepairs(catalog, replaySchema(migrations));
}

/** Generate a migration file. */
async function revision(rest: readonly string[], config: CliConfig): Promise<CliResult> {
  const args: ParsedArgs = parseArgs(rest, {
    flags: ["--autogenerate", "--autorename", "--repair"],
    values: ["-m"],
    lists: ["--rename-table", "--rename-column"],
  });
  const auto: boolean = args.has("--autogenerate");
  for (const option of ["--autorename", "--rename-table", "--rename-column"]) {
    if (!auto && args.has(option)) {
      throw new UsageError(`${option} only makes sense with --autogenerate`);
    }
  }
  if (auto && !config.models) {
    return fail(["revision --autogenerate requires models in the config"]);
  }
  const operations: Operation[] = args.has("--repair") ? await repair(config) : [];
  if (auto && config.models) {
    try {
      operations.push(...autogenerate(args, config, config.models));
    } catch (error) {
      if (error instanceof UsageError) throw error;
      return fail([(error as Error).message]);
    }
  }
  const label: string = args.value("-m") ?? "revision";
  const parents: string[] = graphHeads(config.migrations);
  const content = `${clock(config)}|${canonical(operations)}`;
  const source: string = generateMigration({
    revision: freeRevisionId(label, parents, content, config.migrations),
    downRevision: parents,
    label,
    operations,
  });
  return ok(source.split("\n"), [
    ...(operations.length === 0 && (auto || args.has("--repair"))
      ? ["there is nothing to change; the generated migration is empty"]
      : []),
    ...destructiveChanges(operations),
    ...narrowerTypes(operations, config.dialect),
    ...momentDefaults(operations),
  ]);
}

/** What the migrations do not have of the models yet, or why they cannot have it. */
function uncaptured(
  config: CliConfig,
  models: readonly ModelClass[],
): Pick<CliResult, "lines" | "warnings"> {
  const current: SchemaIR = replaySchema(config.migrations);
  const target: SchemaIR = reflectSchema(models);
  try {
    const operations = planMigration(current, target, { dialect: config.dialect });
    return {
      lines: operations.map(describeOperation),
      warnings: momentDefaults(operations),
    };
  } catch (error) {
    return { lines: [(error as Error).message] };
  }
}

/**
 * Compare the database, the migrations and the models.
 *
 * A migration that only changes data leaves no other trace when it is missing, and
 * neither does a file that was lost after it ran, so the version table is compared too.
 */
async function check(config: CliConfig): Promise<CliResult> {
  if (!config.models) return fail(["check requires models in the config"]);
  const { driver, dialect, models } = config;
  const { pending, unknown } = await historyGap(config);
  const drift: string[] = await checkDriftAsync(driver, dialect, models);
  const { lines, warnings = [] } = uncaptured(config, models);
  const issues: string[] = [
    ...pending.map((migration) => `pending: ${described(migration)}; run upgrade`),
    ...unknown.map(
      (id) => `unknown: the database has the revision ${id}, and no migration file does`,
    ),
    ...drift.map((issue) => `drift: ${issue}`),
    ...lines.map((issue) => `uncaptured: ${issue}`),
  ];
  if (issues.length === 0) return ok(["no drift; models match migrations"]);
  const repairable: boolean =
    dialect === "postgresql" &&
    drift.length > 0 &&
    pending.length === 0 &&
    (await repairs(config)).length > 0;
  return fail(issues, [...warnings, ...(repairable ? [REPAIR_HINT] : [])]);
}

/** Revert the number of revisions asked for. */
async function downgrade(
  rest: readonly string[],
  config: CliConfig,
  runner: AsyncMigrationRunner,
): Promise<CliResult> {
  const [steps = "1"] = parseArgs(rest, { positionals: 1 }).positionals;
  if (!/^[1-9]\d*$/.test(steps)) {
    throw new UsageError(
      `the number of revisions to revert is a whole number from 1 up; got ${JSON.stringify(steps)}`,
    );
  }
  const reverted: string[] = await runner.downgrade(config.migrations, Number(steps));
  return ok(
    reverted.length > 0
      ? reverted.map((id) => `reverted ${id}`)
      : ["nothing to downgrade"],
  );
}

/** Run a command whose arguments may turn out to be wrong. */
async function dispatch(argv: readonly string[], config: CliConfig): Promise<CliResult> {
  const [command, ...rest] = argv;
  const { driver, dialect, migrations } = config;
  const runner = new AsyncMigrationRunner(driver, dialect);
  const appliedAt: string = clock(config);

  switch (command) {
    case "current": {
      parseArgs(rest, {});
      const applied: string[] = [...(await runner.applied())].sort();
      return ok(applied.length > 0 ? applied : ["(no migrations applied)"]);
    }
    case "heads":
      parseArgs(rest, {});
      return ok(graphHeads(migrations));
    case "history": {
      parseArgs(rest, {});
      const done: Set<string> = await runner.applied();
      return ok(
        topoOrder(migrations).map(
          (m) => `${done.has(m.revision) ? "✓" : "·"} ${described(m)}`,
        ),
      );
    }
    case "upgrade": {
      if (parseArgs(rest, { flags: ["--sql"] }).has("--sql")) {
        const context: RunContext = { migrations, dialect, appliedAt };
        const script: string[] = await runPinned(upgradeScript(context), driver);
        return ok(script.length > 0 ? script : ["-- nothing to upgrade"]);
      }
      const ran: string[] = await runner.upgrade(migrations, appliedAt);
      return ok(
        ran.length > 0 ? ran.map((id) => `applied ${id}`) : ["nothing to upgrade"],
      );
    }
    case "downgrade":
      return downgrade(rest, config, runner);
    case "check":
      parseArgs(rest, {});
      return check(config);
    case "revision":
      return revision(rest, config);
    default:
      return fail([
        command === undefined
          ? "no command given"
          : `unknown command ${JSON.stringify(command)}`,
        USAGE,
      ]);
  }
}

/**
 * Run one CLI command.
 *
 * Commands: `current`, `history`, `heads`, `upgrade [--sql]`, `downgrade [N]`,
 * `check`, `revision -m <msg> [--autogenerate] [--repair]`.
 *
 * Async for every dialect: the runner takes either kind of driver, so SQLite and
 * PostgreSQL take the same path and the CLI is not silently SQLite-only.
 *
 * @param argv The command and its arguments (without the program name).
 * @param config The driver, migrations, and models to operate on. The driver is left
 *   open.
 * @returns Output lines and an exit code. An argument the command does not take is
 *   exit code 1, and nothing runs.
 * @throws MigrationFailed When a migration fails, so a caller that only looks at the
 *   lines cannot take it for a success.
 */
export async function runMigrationCli(
  argv: readonly string[],
  config: CliConfig,
): Promise<CliResult> {
  try {
    return await dispatch(argv, config);
  } catch (error) {
    if (error instanceof UsageError) {
      return fail([`${argv[0]}: ${error.message}`, USAGE]);
    }
    throw error;
  }
}
