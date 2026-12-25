/** Migration files on disk: written by `revision --out`, read from their directory. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ModelClass, NodeSqliteDriver, column } from "../src/index.js";
import { loadMigrations, runMigrationCli } from "../src/migrations/index.js";
import { table } from "./support/migration-history.js";

const users = table("users", () => ({ id: column.integer().primaryKey() }));
const posts = table("posts", () => ({ id: column.integer().primaryKey() }));

describe("migration files", () => {
  let project: string;
  let folder: string;
  let driver: NodeSqliteDriver;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "tempest-files-"));
    writeFileSync(join(project, "package.json"), "{}");
    folder = join(project, "db", "migrations");
    driver = NodeSqliteDriver.open(":memory:");
  });
  afterEach(() => {
    driver.close();
    rmSync(project, { recursive: true, force: true });
  });

  /** Run a command with the migrations of the directory. */
  const cli = async (models: ModelClass[], ...argv: string[]) =>
    runMigrationCli(argv, {
      driver,
      dialect: "sqlite",
      models,
      migrations: existsSync(folder) ? await loadMigrations(folder) : [],
    });

  /** Generate a migration into the directory. */
  const generate = (label: string, ...models: ModelClass[]) =>
    cli(models, "revision", "-m", label, "--autogenerate", "--out", folder);

  /** Write a file by hand. */
  const write = (name: string, revision: string, parents: string[] = []): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, name),
      `export default { revision: "${revision}", downRevision: ${JSON.stringify(parents)}, up() {}, down() {} };`,
    );
  };

  it.each([
    ["tsconfig.json", "ts"],
    ["tempest-db.config.ts", "ts"],
    [null, "mjs"],
  ])("are created, numbered and applied (with %s)", async (mark, extension) => {
    if (mark) writeFileSync(join(project, mark), "{}");
    const first = await generate("Add users!", users);
    expect(first).toMatchObject({
      code: 0,
      lines: [expect.stringMatching(/^created .*0001_add_users/)],
    });
    await generate("São Paulo", users, posts);
    expect(readdirSync(folder)).toEqual([
      `0001_add_users.${extension}`,
      `0002_sao_paulo.${extension}`,
    ]);
    expect((await cli([users, posts], "upgrade")).lines).toHaveLength(2);
    expect(await cli([users, posts], "check")).toMatchObject({ code: 0 });
    expect((await cli([], "downgrade", "2")).code).toBe(0);
  });

  it("are not written when there is nothing to change", async () => {
    await generate("users", users);
    expect(await generate("again", users)).toEqual({
      code: 0,
      lines: ["nothing to change; no file was written"],
    });
    expect(readdirSync(folder)).toHaveLength(1);
  });

  it("are valid JavaScript with types in comments", async () => {
    await generate("users", users);
    const source = readFileSync(join(folder, "0001_users.mjs"), "utf8");
    expect(source).toContain('@import { Migration, Op, Operation } from "tempest-db-js');
    expect(source).not.toMatch(/^import|satisfies/m);
  });

  it("are read by any name, and what is no migration is left out", async () => {
    write("b.mjs", "b", ["a"]);
    write("a.js", "a");
    for (const name of ["index.js", "_help.js", ".x.js", "a.d.ts", "a.test.ts"]) {
      writeFileSync(join(folder, name), "throw new Error('loaded')");
    }
    writeFileSync(join(folder, "a.ts"), "throw new Error('source loaded')");
    mkdirSync(join(folder, "old.js"));
    const ids = async (from: string | URL): Promise<string[]> =>
      (await loadMigrations(from)).map(({ revision }) => revision);
    expect(await ids(folder)).toEqual(["a", "b"]);
    expect(await ids(pathToFileURL(folder))).toEqual(["a", "b"]);
  });

  it("say what is wrong instead of being skipped", async () => {
    await expect(loadMigrations(folder)).rejects.toThrow(/does not exist.*--out/);
    write("a.mjs", "a");
    writeFileSync(join(folder, "b.mjs"), "");
    await expect(loadMigrations(folder)).rejects.toThrow(/b\.mjs is empty/);
    writeFileSync(join(folder, "b.mjs"), "export const revision = 'b';");
    await expect(loadMigrations(folder)).rejects.toThrow(/b\.mjs is not a migration/);
    write("b.mjs", "a");
    rmSync(join(folder, "b.mjs"));
    write("c.mjs", "a");
    await expect(loadMigrations(folder)).rejects.toThrow(
      "a.mjs and c.mjs have the same revision, a",
    );
  });
});
