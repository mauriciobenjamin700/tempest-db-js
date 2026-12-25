/**
 * tempest-db-js — backup and restore, driven from the CLI.
 *
 * The step every runbook asks for before a migration, wrapped so it is the same
 * command against both databases in scope. It shells out to the canonical tooling
 * rather than reimplementing a dump format: `pg_dump`/`pg_restore`/`psql` on
 * PostgreSQL, and SQLite's own `VACUUM INTO` — which, unlike copying the file, is
 * consistent while the database is being written to, log included.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, realpath, rename, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { NodeSqliteDriver } from "./engine.js";
import {
  InvalidDatabaseUrl,
  type ParsedDatabaseUrl,
  hideSecrets,
  parseDatabaseUrl,
} from "./url.js";

const run = promisify(execFile);

/** Raised when the tool a dialect needs is not on the PATH. */
export class BackupToolMissing extends Error {
  constructor(tool: string) {
    super(`${tool} is not on the PATH; install the PostgreSQL client tools to back up.`);
    this.name = "BackupToolMissing";
  }
}

/** Raised for a dialect that has no backup path here. */
export class UnsupportedBackupBackend extends Error {
  constructor(dialect: string) {
    super(
      `Backups are implemented for PostgreSQL and SQLite; ${dialect} is not covered.`,
    );
    this.name = "UnsupportedBackupBackend";
  }
}

/** Options shared by backup and restore. */
export interface BackupOptions {
  /**
   * Replace what is already there (restore only).
   *
   * On SQLite the restore refuses an existing file without it. On PostgreSQL it drops
   * the objects of a `.dump` before creating them; a `.sql` file only does what is
   * written in it.
   */
  readonly force?: boolean;
  /** Extra arguments appended to the underlying tool's command line. */
  readonly extraArgs?: readonly string[];
}

/** What a backup or restore did. */
export interface BackupResult {
  /** The file written (backup) or read (restore). */
  readonly file: string;
  /** The dialect it was taken from. */
  readonly dialect: string;
  /** The tool used, or `"VACUUM INTO"` / `"copy"` for SQLite. */
  readonly via: string;
}

/**
 * The dump format implied by a file's extension.
 *
 * `.dump` is `pg_dump`'s custom format, which `pg_restore` reads selectively and
 * in parallel; `.sql` is plain text, restored by piping it through `psql`. The
 * extension decides so the two commands cannot disagree about the file.
 *
 * @param file The backup file's path.
 * @returns Which format it is.
 */
export function backupFormat(file: string): "custom" | "plain" {
  return file.endsWith(".sql") ? "plain" : "custom";
}

/**
 * The connection URL with the driver suffix removed.
 *
 * `postgresql+asyncpg://…` is a URL a Python service wrote; `pg_dump` does not
 * know that scheme. The password stays in it, so it is not for a command line.
 *
 * @param url The URL as configured.
 * @returns The URL a client tool accepts.
 */
export function toolUrl(url: string): string {
  return url.replace(/^([a-z0-9]+)\+[a-z0-9_-]+:/i, "$1:");
}

/** How a PostgreSQL tool is told which database to use. */
interface ToolConnection {
  /** The URL for `--dbname`, without a password. */
  readonly dbname: string;
  /** The environment to spawn with, which carries the password. */
  readonly env: NodeJS.ProcessEnv;
}

/** The secrets `libpq` takes nowhere but in the URL, and what to do without each. */
const URL_ONLY_SECRETS: ReadonlyMap<string, string> = new Map([
  ["sslpassword", "use a key without one"],
  ["oauth_client_secret", "use another way to authenticate"],
]);

/**
 * Split a URL into what may be in `argv` and what may not.
 *
 * Every process on the machine can read another's command line, and Node puts it in
 * the error of a command that fails, so the password goes in `PGPASSWORD`. The URL is
 * cut as text and not rebuilt by a parser, which would write the options back in an
 * encoding `libpq` does not read.
 *
 * @param url The URL as configured.
 * @param parsed The same URL, parsed.
 * @returns The connection for `pg_dump`, `pg_restore` or `psql`.
 * @throws InvalidDatabaseUrl When the password cannot be told apart, or is one that
 *   `libpq` only takes in the URL.
 */
function toolConnection(url: string, parsed: ParsedDatabaseUrl): ToolConnection {
  const [address = "", ...query] = url.split("?");
  const match = /^[^:]+:\/\/(?:([^:@/]*)(?::[^/]*)?@)?([^@/]*(?:\/.*)?)$/.exec(address);
  if (!match) {
    throw new InvalidDatabaseUrl(url, "expected postgresql://user:password@host/db");
  }
  for (const [option, instead] of URL_ONLY_SECRETS) {
    if (parsed.options[option] === undefined) continue;
    throw new InvalidDatabaseUrl(
      url,
      `${option} would be readable in the command line; ${instead}`,
    );
  }
  const [, user, location] = match;
  const kept: string = query
    .join("?")
    .split("&")
    .filter((option) => !new URLSearchParams(option).has("password"))
    .join("&");
  const password: string | null = parsed.options.password ?? parsed.password;
  return {
    dbname: `postgresql://${user === undefined ? "" : `${user}@`}${location}${kept && `?${kept}`}`,
    env: password ? { ...process.env, PGPASSWORD: password } : process.env,
  };
}

/**
 * Take the values of the options of a URL out of the error of a command.
 *
 * Node puts the whole command line in it, and it goes to a log.
 *
 * @param error What the command failed with, changed in place.
 * @param args The arguments of the command.
 */
function hideOptions(error: Error & { cmd?: string }, args: readonly string[]): void {
  for (const arg of args.filter((text) => text.startsWith("postgresql://"))) {
    const shown: string = hideSecrets(arg);
    error.message = error.message.replaceAll(arg, shown);
    if (error.stack) error.stack = error.stack.replaceAll(arg, shown);
    if (error.cmd) error.cmd = error.cmd.replaceAll(arg, shown);
  }
}

/**
 * Run a tool, turning "not found" into a named error.
 *
 * @param tool The executable.
 * @param args Its arguments.
 * @param env The environment.
 * @throws BackupToolMissing When the executable is not on the PATH.
 */
async function spawn(
  tool: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    await run(tool, [...args], { env, maxBuffer: 1024 * 1024 * 64 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new BackupToolMissing(tool);
    }
    hideOptions(error as Error, args);
    throw error;
  }
}

/** The files SQLite keeps next to a database, each part of its contents. */
const SQLITE_COMPANIONS: readonly string[] = ["-wal", "-shm", "-journal"];

/**
 * The file of a SQLite URL.
 *
 * @throws InvalidDatabaseUrl For an in-memory database: this process would open an
 *   empty one of its own, and report success.
 */
function sqliteFile(url: string, parsed: ParsedDatabaseUrl): string {
  if (!parsed.database || parsed.database === ":memory:") {
    throw new InvalidDatabaseUrl(url, "an in-memory database has no file to back up");
  }
  return parsed.database;
}

/** @throws Error When there is no such file; SQLite would create an empty one. */
function requireFile(file: string): void {
  if (!existsSync(file)) throw new Error(`${file} does not exist`);
}

/**
 * Copy a SQLite database with its write-ahead log merged in.
 *
 * Opening the copy merges the log, and fails if the file is not a database.
 *
 * @param file The database to copy.
 * @param copy The file to create.
 */
async function copySqlite(file: string, copy: string): Promise<void> {
  await copyFile(file, copy);
  if (existsSync(`${file}-wal`)) await copyFile(`${file}-wal`, `${copy}-wal`);
  const driver = NodeSqliteDriver.open(copy);
  try {
    driver.execute("SELECT count(*) FROM sqlite_schema", []);
  } finally {
    driver.close();
  }
  if ((await stat(copy)).size === 0) {
    throw new Error(`${file} is empty, so there is no database in it to restore`);
  }
}

/**
 * Move what only the log of a database has into its file.
 *
 * SQLite removes the log when the last connection closes. A database it cannot read is
 * left as it is: that one is being replaced for a reason.
 */
function mergeLog(database: string): void {
  try {
    const driver = NodeSqliteDriver.open(database);
    try {
      driver.execute("SELECT count(*) FROM sqlite_schema", []);
      driver.execute("PRAGMA wal_checkpoint(TRUNCATE)", []);
    } finally {
      driver.close();
    }
  } catch {
    return;
  }
}

/**
 * Put a SQLite backup in the place of a database.
 *
 * The copy is made next to the database and takes its name in one step, so a full
 * disk or a crash leaves the old one whole. The log of the old database cannot stay,
 * because SQLite would apply it to the new file. It is merged first; what is left of it,
 * when it cannot be merged, keeps another name until the new file is in place.
 *
 * @param file The backup.
 * @param database The file to create or replace.
 * @param force Whether to replace it.
 * @throws Error When there is no backup, it is empty, or a database is there without
 *   `force`.
 */
async function replaceSqlite(
  file: string,
  database: string,
  force: boolean,
): Promise<void> {
  requireFile(file);
  const exists: boolean = existsSync(database);
  if (exists && !force) {
    throw new Error(`${database} already exists; pass force (--force) to replace it`);
  }
  const target: string = exists ? await realpath(database) : database;
  const copy = `${target}.${randomUUID()}.tmp`;
  const aside: string[] = [];
  try {
    await copySqlite(file, copy);
    if (exists) await chmod(copy, (await stat(target)).mode);
    if (exists) mergeLog(target);
    for (const suffix of SQLITE_COMPANIONS) {
      if (!existsSync(target + suffix)) continue;
      await rename(target + suffix, `${copy}.old${suffix}`);
      aside.push(suffix);
    }
    await rename(copy, target);
    for (const suffix of aside.splice(0)) await rm(`${copy}.old${suffix}`);
  } catch (error) {
    for (const suffix of aside) await rename(`${copy}.old${suffix}`, target + suffix);
    throw error;
  } finally {
    for (const suffix of ["", ...SQLITE_COMPANIONS]) {
      await rm(copy + suffix, { force: true });
    }
  }
}

/**
 * Write a backup of the database to a file.
 *
 * @param url The database URL.
 * @param file Where to write. On PostgreSQL the extension picks the format
 *   (`.sql` plain, anything else custom).
 * @param options Extra arguments for the underlying tool.
 * @returns What was done.
 * @throws Error When the SQLite file does not exist.
 * @throws BackupToolMissing When PostgreSQL's client tools are absent.
 * @throws UnsupportedBackupBackend On a dialect without a backup path.
 */
export async function backupDatabase(
  url: string,
  file: string,
  options?: BackupOptions,
): Promise<BackupResult> {
  const parsed = parseDatabaseUrl(url);
  if (parsed.dialect === "sqlite") {
    const source: string = sqliteFile(url, parsed);
    requireFile(source);
    const driver = NodeSqliteDriver.open(source);
    try {
      driver.execute("VACUUM INTO ?", [file]);
    } finally {
      driver.close();
    }
    return { file, dialect: "sqlite", via: "VACUUM INTO" };
  }
  if (parsed.dialect !== "postgresql") {
    throw new UnsupportedBackupBackend(parsed.dialect);
  }
  const format = backupFormat(file);
  const { dbname, env } = toolConnection(url, parsed);
  await spawn(
    "pg_dump",
    [
      "--dbname",
      dbname,
      ...(format === "custom" ? ["--format=custom"] : []),
      "--file",
      file,
      ...(options?.extraArgs ?? []),
    ],
    env,
  );
  return { file, dialect: "postgresql", via: "pg_dump" };
}

/**
 * Restore a database from a backup file.
 *
 * Stop what uses a SQLite database first: a connection that is already open keeps
 * the old file. A `.sql` file runs in one transaction and stops at the first error,
 * so it restores everything or nothing.
 *
 * @param url The database URL to restore **into**.
 * @param file The backup file.
 * @param options `force` to overwrite an existing SQLite file; extra tool args.
 * @returns What was done.
 * @throws Error When restoring SQLite over an existing file without `force`, or when
 *   the tool reports an error.
 * @throws BackupToolMissing When PostgreSQL's client tools are absent.
 * @throws UnsupportedBackupBackend On a dialect without a restore path.
 */
export async function restoreDatabase(
  url: string,
  file: string,
  options?: BackupOptions,
): Promise<BackupResult> {
  const parsed = parseDatabaseUrl(url);
  if (parsed.dialect === "sqlite") {
    await replaceSqlite(file, sqliteFile(url, parsed), options?.force ?? false);
    return { file, dialect: "sqlite", via: "copy" };
  }
  if (parsed.dialect !== "postgresql") {
    throw new UnsupportedBackupBackend(parsed.dialect);
  }
  const { dbname, env } = toolConnection(url, parsed);
  if (backupFormat(file) === "plain") {
    await spawn(
      "psql",
      [
        "--dbname",
        dbname,
        "--no-psqlrc",
        "--variable=ON_ERROR_STOP=1",
        "--single-transaction",
        "--file",
        file,
        ...(options?.extraArgs ?? []),
      ],
      env,
    );
    return { file, dialect: "postgresql", via: "psql" };
  }
  await spawn(
    "pg_restore",
    [
      "--dbname",
      dbname,
      ...(options?.force ? ["--clean", "--if-exists"] : ["--no-data-for-failed-tables"]),
      file,
      ...(options?.extraArgs ?? []),
    ],
    env,
  );
  return { file, dialect: "postgresql", via: "pg_restore" };
}
