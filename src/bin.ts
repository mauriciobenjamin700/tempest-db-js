#!/usr/bin/env node
/**
 * tempest-db-js — `tempest-db` executable.
 *
 * A thin wrapper around {@link runMigrationCli}: it discovers a config module,
 * loads it, dispatches the command, prints the output lines, closes the driver the
 * config opened and maps the result code onto `process.exitCode`. All the migration
 * logic lives in the (fully testable) programmatic core — this file only touches
 * `process` and the filesystem.
 *
 * @example
 * ```bash
 * tempest-db upgrade
 * tempest-db revision -m "add users" --autogenerate
 * tempest-db --config db/tempest.config.mjs current
 * ```
 */

import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
// Everything comes from the package root on purpose: the CLI must share the very
// same `Column` class and caches as the models a user's config module imports,
// and a second bundled copy would reflect every model as having no columns.
import {
  type CliConfig,
  type CliResult,
  type MigrationConfig,
  MigrationFailed,
  type RenameCandidate,
  backupDatabase,
  detectSchemaRenames,
  loadMigrations,
  reflectSchema,
  replaySchema,
  restoreDatabase,
  runMigrationCli,
} from "./index.js";
import { type ParsedArgs, UsageError, parseArgs } from "./migrations/cli-args.js";
import { USAGE } from "./migrations/cli.js";
import { defaultExport, importFile } from "./migrations/import-file.js";

/** Config file names looked up in the current directory, in order. */
const DEFAULT_CONFIG_NAMES: readonly string[] = [
  "tempest-db.config.ts",
  "tempest-db.config.mts",
  "tempest-db.config.mjs",
  "tempest-db.config.js",
  "tempest-db.config.cjs",
];

/** What `--help` prints. */
const HELP = `usage: tempest-db [--config <path>] <command>

${USAGE.replace("commands: ", "commands:\n  ").replaceAll(" | ", "\n  ")}
  backup <file> [--url <database-url>] [--force]
  restore <file> [--url <database-url>] [--force]

options:
  -c, --config <path>  the config, instead of tempest-db.config.* of this directory
  -h, --help           print this and exit
  --version            print the version and exit`;

/**
 * Answer what is about the program and not about a database, so it needs no config.
 *
 * @param argv The command and its arguments.
 * @returns What to print, or `null` when a command was asked for.
 * @throws UsageError When nothing was asked for.
 */
function describeProgram(argv: readonly string[]): string | null {
  if (argv.includes("--help") || argv.includes("-h")) return HELP;
  if (argv[0] === "--version") {
    const load = createRequire(import.meta.url ?? __filename);
    return (load("../package.json") as { version: string }).version;
  }
  if (argv.length === 0) throw new UsageError(`no command given\n${HELP}`);
  return null;
}

/**
 * Pull the `--config <path>` flag out of the argv, returning the path (if any)
 * and the remaining arguments for the CLI command itself.
 *
 * @param argv The process arguments (without node + script).
 * @returns The explicit config path (or `null`) and the leftover argv.
 * @throws UsageError When the flag has no path, which would otherwise run the command
 *   against whatever config the current directory has.
 */
function extractConfigFlag(argv: readonly string[]): {
  configPath: string | null;
  rest: string[];
} {
  const rest: string[] = [];
  let configPath: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const separate: boolean = arg === "--config" || arg === "-c";
    if (!separate && !arg.startsWith("--config=")) {
      rest.push(arg);
      continue;
    }
    if (separate) i += 1;
    const path: string | undefined = separate ? argv[i] : arg.slice("--config=".length);
    if (!path || (separate && path.startsWith("-"))) {
      throw new UsageError("--config needs a path");
    }
    if (configPath !== null) throw new UsageError("--config was given more than once");
    configPath = path;
  }
  return { configPath, rest };
}

/**
 * Resolve the config file path: the explicit `--config` value, or the first of
 * the default names that exists in the current directory.
 *
 * @param explicit The `--config` value, or `null` to search defaults.
 * @returns The absolute config path, or `null` if none was found.
 */
function resolveConfigPath(explicit: string | null): string | null {
  if (explicit) return resolve(process.cwd(), explicit);
  for (const name of DEFAULT_CONFIG_NAMES) {
    const candidate = resolve(process.cwd(), name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Dynamically import a config module and extract the `CliConfig` from its
 * `default` export (or a named `config` export as a fallback).
 *
 * @param path The absolute path to the config module.
 * @returns The loaded migration config.
 * @throws If the module has neither a default nor a `config` export, or the config
 *   has no driver.
 */
async function loadConfig(path: string): Promise<MigrationConfig> {
  if (!existsSync(path)) throw new Error(`the config ${path} does not exist`);
  const exports = await importFile(path);
  const config = (defaultExport(exports) ?? exports.config) as
    | MigrationConfig
    | undefined;
  if (!config) {
    throw new Error(
      `config at ${path} must default-export (or export \`config\`) a CliConfig`,
    );
  }
  if (!config.driver) throw new Error(`the config at ${path} has no driver`);
  return config;
}

/**
 * Read the migrations of a config that says where they are.
 *
 * @param config The config.
 * @param path The path of its file, which is where a relative directory starts.
 * @param command The command to run. `revision` is what creates the directory, so it is
 *   the one that can do without it.
 * @returns The config with the migrations themselves.
 */
async function withMigrations(
  config: MigrationConfig,
  path: string,
  command: string | undefined,
): Promise<CliConfig> {
  const { migrations } = config;
  if (typeof migrations !== "string" && !(migrations instanceof URL)) {
    return { ...config, migrations: migrations ?? [] };
  }
  const directory: string | URL =
    typeof migrations === "string" ? resolve(dirname(path), migrations) : migrations;
  const isFirst: boolean = command === "revision" && !existsSync(directory);
  return { ...config, migrations: isFirst ? [] : await loadMigrations(directory) };
}

/** Turn a confirmed candidate into the `--rename-*` flag args the CLI parses. */
function renameToFlags(r: RenameCandidate): string[] {
  return r.kind === "table"
    ? ["--rename-table", `${r.from}:${r.to}`]
    : ["--rename-column", `${r.table}.${r.from}:${r.to}`];
}

/**
 * When running `revision --autogenerate` at an interactive TTY, detect rename
 * candidates and ask the user to confirm each; return the `--rename-*` flags for
 * the accepted ones. No-op when not autogenerating, when `--autorename` or
 * explicit `--rename-*` flags are already present, when there are no models, or
 * when stdin is not a TTY (CI, pipes).
 *
 * The questions go to stderr, because stdout is the migration file.
 *
 * @param config The loaded migration config.
 * @param rest The CLI command arguments.
 * @returns Extra `--rename-*` args to append before dispatching.
 */
async function promptRenames(
  config: CliConfig,
  rest: readonly string[],
): Promise<string[]> {
  const decided =
    rest.includes("--autorename") || rest.some((arg) => arg.startsWith("--rename-"));
  if (
    rest[0] !== "revision" ||
    !rest.includes("--autogenerate") ||
    decided ||
    !config.models ||
    !process.stdin.isTTY
  ) {
    return [];
  }

  const candidates: RenameCandidate[] = detectSchemaRenames(
    replaySchema(config.migrations),
    reflectSchema(config.models),
  );
  if (candidates.length === 0) return [];

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const flags: string[] = [];
  try {
    for (const c of candidates) {
      const what =
        c.kind === "table"
          ? `table "${c.from}" → "${c.to}"`
          : `column "${c.table}.${c.from}" → "${c.table}.${c.to}"`;
      const answer = (await rl.question(`Rename ${what}? [y/N] `)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") flags.push(...renameToFlags(c));
    }
  } finally {
    rl.close();
  }
  return flags;
}

/**
 * Handle `backup` / `restore`, which need only a URL — not the migration config.
 *
 * Kept ahead of the config lookup on purpose: a database that cannot be migrated
 * (no config yet, or a config that fails to load) is exactly the one somebody
 * needs a dump of.
 *
 * @param argv The command and its arguments.
 * @returns True when the command was handled here.
 * @throws UsageError For an argument the command does not take: a mistyped `--force`
 *   or `--url` must not end up writing over another file or database.
 */
async function runBackupCommand(argv: readonly string[]): Promise<boolean> {
  const [command, ...rest] = argv;
  if (command !== "backup" && command !== "restore") return false;
  const args: ParsedArgs = parseArgs(rest, {
    flags: ["--force"],
    values: ["--url"],
    positionals: 1,
  });
  const [file] = args.positionals;
  const url: string | undefined = args.value("--url") ?? process.env.DATABASE_URL;
  if (!file || !url) {
    throw new UsageError(
      `usage: tempest-db ${command} <file> --url <database-url>\n  (or set DATABASE_URL)`,
    );
  }
  const options = { force: args.has("--force") };
  const result =
    command === "backup"
      ? await backupDatabase(url, file, options)
      : await restoreDatabase(url, file, options);
  process.stdout.write(
    `${command === "backup" ? "backed up" : "restored"} ${result.dialect} via ${result.via}: ${result.file}\n`,
  );
  return true;
}

/** Print an error the way the command reports everything else, and fail. */
function reportFailure(error: unknown): void {
  const message: string = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tempest-db: ${message}\n`);
  if (error instanceof MigrationFailed && error.completed.length > 0) {
    const done: string = error.direction === "up" ? "applied" : "reverted";
    process.stderr.write(
      `tempest-db: ${done} before it, and kept: ${error.completed.join(", ")}\n`,
    );
  }
  process.exitCode = 1;
}

/**
 * Close the driver of a config.
 *
 * The command is over by then, and its exit code is what a deploy looks at, so a
 * driver that fails to close is reported and does not change it.
 */
async function closeDriver(config: MigrationConfig): Promise<void> {
  try {
    await config.driver.close();
  } catch (error) {
    process.stderr.write(
      `tempest-db: warning: the driver did not close: ${(error as Error).message}\n`,
    );
  }
}

/** Run one migration command with a loaded config, and print what it says. */
async function runWithConfig(config: CliConfig, rest: readonly string[]): Promise<void> {
  const renameFlags: string[] = await promptRenames(config, rest);
  const result: CliResult = await runMigrationCli([...rest, ...renameFlags], config);
  const sink = result.code === 0 ? process.stdout : process.stderr;
  for (const line of result.lines) sink.write(`${line}\n`);
  for (const warning of result.warnings ?? []) {
    process.stderr.write(`tempest-db: warning: ${warning}\n`);
  }
  process.exitCode = result.code;
}

/**
 * Run the `tempest-db` CLI end to end: discover + load the config, dispatch the
 * command, print output, and set the CLI's status code.
 *
 * The driver of the config is closed at the end, whatever happened. An open
 * PostgreSQL pool keeps the process alive, and a deploy would wait for a command that
 * has already done its work.
 *
 * @param argv The process arguments (without node + script).
 * @returns A promise resolving once the command has printed and exit is set. It never
 *   rejects.
 */
export async function main(argv: readonly string[]): Promise<void> {
  try {
    const { configPath, rest } = extractConfigFlag(argv);
    const answer: string | null = describeProgram(rest);
    if (answer !== null) {
      process.stdout.write(`${answer}\n`);
      return;
    }
    if (await runBackupCommand(rest)) return;
    const resolved: string | null = resolveConfigPath(configPath);
    if (!resolved) {
      throw new UsageError(
        `no config found. Create one of ${DEFAULT_CONFIG_NAMES.join(", ")} or pass --config <path>.`,
      );
    }
    const config: MigrationConfig = await loadConfig(resolved);
    try {
      await runWithConfig(await withMigrations(config, resolved, rest[0]), rest);
    } finally {
      await closeDriver(config);
    }
  } catch (error) {
    reportFailure(error);
  }
}

/**
 * Whether a script path given to Node is this module.
 *
 * `npm`, `npx` and `pnpm` start the command through a symlink in `node_modules/.bin`,
 * and Node reports that path as the script while the module knows itself by its real
 * one. The path may also lack its extension.
 *
 * @param moduleUrl The module's `import.meta.url`; `undefined` in a CommonJS build.
 * @param script What Node was asked to run, `process.argv[1]`.
 * @returns True when the module is the program, and not something imported by it.
 */
export function isEntryPoint(
  moduleUrl: string | undefined,
  script: string | undefined,
): boolean {
  if (!moduleUrl || !script) return false;
  try {
    const real: string = realpathSync(createRequire(moduleUrl).resolve(resolve(script)));
    return real === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2));
}
