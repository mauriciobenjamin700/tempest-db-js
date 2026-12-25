/**
 * tempest-db-js — the migration files of a project.
 *
 * A list of migrations written by hand has to be told about every new file, and one that
 * was forgotten looks like "nothing to upgrade". Read from the directory, a file that is
 * there is a migration, and one that is not is an error.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultExport, importFile } from "./import-file.js";
import type { Migration } from "./migration.js";

/** A file that Node or `tsx` can run; its name in the first group. */
const SCRIPT = /^(.+?)\.([cm]?[jt]s)$/;

/** Files that live next to migrations and are not one. */
const NOT_A_MIGRATION = /^[._]|^index\.|\.d\.[cm]?ts$|\.(?:test|spec)\.[cm]?[jt]s$/;

/** A path as a person would type it. */
const shown = (path: string): string => relative(process.cwd(), path) || ".";

/** The path of a directory given by path or by URL. */
export const directoryPath = (directory: string | URL): string =>
  directory instanceof URL ? fileURLToPath(directory) : resolve(directory);

/**
 * The migration files of a directory, by name.
 *
 * A file that was compiled next to its source is there twice, and the compiled one is
 * the one that runs everywhere.
 */
async function migrationFiles(directory: string): Promise<string[]> {
  const byStem: Map<string, string> = new Map();
  const entries = await readdir(directory, { withFileTypes: true });
  const names: string[] = entries.filter((e) => !e.isDirectory()).map((e) => e.name);
  for (const name of names.sort()) {
    const [, stem, extension] = SCRIPT.exec(name) ?? [];
    if (!stem || !extension || NOT_A_MIGRATION.test(name)) continue;
    if (byStem.has(stem) && extension.endsWith("ts")) continue;
    byStem.set(stem, name);
  }
  return [...byStem.values()];
}

/** Whether a value has what the runner needs of a migration. */
function isMigration(value: unknown): value is Migration {
  const { revision, downRevision, up, down } = (value ?? {}) as Partial<Migration>;
  return (
    typeof revision === "string" &&
    Array.isArray(downRevision) &&
    typeof up === "function" &&
    typeof down === "function"
  );
}

/** Import one migration. */
async function loadMigration(path: string): Promise<Migration> {
  if ((await stat(path)).size === 0) {
    throw new Error(
      `${shown(path)} is empty. A shell creates the file of \`>\` before the command runs; \`tempest-db revision -m <msg> --out ${shown(dirname(path))}\` writes one that is complete.`,
    );
  }
  const exports = await importFile(path);
  const migration: unknown = [defaultExport(exports), exports].find(isMigration);
  if (!migration) {
    throw new Error(
      `${shown(path)} is not a migration: it has to export revision, downRevision, up() and down(). A file that is something else goes in another directory, or starts with "_".`,
    );
  }
  return migration as Migration;
}

/**
 * Load every migration of a directory.
 *
 * Every script in it is one, whatever its name: the order comes from `downRevision`.
 * Subdirectories, declaration files, tests, `index.*` and names that start with `_` or
 * `.` are left out.
 *
 * @param directory The directory. A relative path starts at the current one, so prefer
 *   `new URL("./migrations", import.meta.url)`.
 * @returns The migrations, by file name.
 * @throws Error When the directory does not exist, a file is not a migration, or two
 *   have the same revision.
 *
 * @example
 * ```ts
 * const migrations = await loadMigrations(new URL("./migrations", import.meta.url));
 * await new AsyncMigrationRunner(engine.driver, engine.dialect).upgrade(migrations);
 * ```
 */
export async function loadMigrations(directory: string | URL): Promise<Migration[]> {
  const path: string = directoryPath(directory);
  if (!existsSync(path)) {
    throw new Error(
      `the migrations directory ${shown(path)} does not exist. \`tempest-db revision -m <msg> --autogenerate --out ${shown(path)}\` creates it with the first migration.`,
    );
  }
  const files: Map<string, string> = new Map();
  const migrations: Migration[] = [];
  for (const name of await migrationFiles(path)) {
    const migration: Migration = await loadMigration(join(path, name));
    const earlier: string | undefined = files.get(migration.revision);
    if (earlier) {
      throw new Error(
        `${earlier} and ${name} have the same revision, ${migration.revision}. Generate one of them again.`,
      );
    }
    files.set(migration.revision, name);
    migrations.push(migration);
  }
  return migrations;
}

/** What says that a project is written in TypeScript. */
const TYPESCRIPT_MARKS: readonly string[] = [
  "tsconfig.json",
  "tempest-db.config.ts",
  "tempest-db.config.mts",
];

/** Whether the package a directory belongs to is written in TypeScript. */
function usesTypeScript(directory: string): boolean {
  if (TYPESCRIPT_MARKS.some((name) => existsSync(join(directory, name)))) return true;
  const parent: string = dirname(directory);
  return (
    parent !== directory &&
    !existsSync(join(directory, "package.json")) &&
    usesTypeScript(parent)
  );
}

/** Turn the message of a migration into part of a file name. */
function slugOf(label: string): string {
  const slug: string = label
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
  return slug || "migration";
}

/** The source of a migration, in either language. */
export interface MigrationSource {
  readonly label: string;
  readonly typescript: string;
  readonly javascript: string;
}

/**
 * Write a migration file, complete or not at all.
 *
 * It is numbered after the ones that are there, and written in the language they are
 * in. The first one of a project is TypeScript when the project is.
 *
 * @param directory Where. It is created when it does not exist.
 * @param source The migration.
 * @returns The path, as a person would type it.
 */
export async function writeMigration(
  directory: string,
  source: MigrationSource,
): Promise<string> {
  const path: string = directoryPath(directory);
  await mkdir(path, { recursive: true });
  const names: string[] = await migrationFiles(path);
  const last: string | undefined = names.at(-1);
  const typescript: boolean = last ? /ts$/.test(last) : usesTypeScript(path);
  const extension: string = typescript
    ? last && /\.[cm]ts$/.test(last)
      ? "mts"
      : "ts"
    : "mjs";
  const numbers: string[] = names.flatMap((name) => /^\d{1,6}(?=\D)/.exec(name) ?? []);
  const width: number = Math.max(4, ...numbers.map((digits) => digits.length));
  const next: number = Math.max(0, ...numbers.map(Number)) + 1;
  const name = `${String(next).padStart(width, "0")}_${slugOf(source.label)}.${extension}`;
  const file: string = join(path, name);
  await writeFile(file, typescript ? source.typescript : source.javascript, {
    flag: "wx",
  });
  return shown(file);
}
