/**
 * The core must exist **once** across the published entry points.
 *
 * `tempest-db-js` and `tempest-db-js/migrations` are separate bundles, and if
 * each carries its own `Column` class, a model built through one reflects as
 * having **no columns** in the other: `instanceof Column` compares two different
 * classes, and nothing throws — the CREATE TABLE just comes out empty and the
 * drift check sees nothing.
 *
 * This asserts on the **built** files, because the source is a single module
 * graph where the bug cannot appear.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const built = join(root, "dist", "index.cjs");

/** When the newest file under a folder was written. */
function newest(folder: string): number {
  return Math.max(
    ...readdirSync(folder, { recursive: true, encoding: "utf8" }).map(
      (name) => statSync(join(folder, name)).mtimeMs,
    ),
  );
}

/**
 * Build when there is no build, or one older than the source.
 *
 * An old `dist` would pass or fail for the code of another day.
 */
function ensureBuilt(): void {
  if (existsSync(built) && statSync(built).mtimeMs > newest(join(root, "src"))) return;
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
}

describe("packaging", () => {
  beforeAll(ensureBuilt, 180_000);

  it("keeps the core in the root bundle only", () => {
    const rootBundle = readFileSync(built, "utf8");
    expect(rootBundle).toContain("columnsCache");

    for (const satellite of ["dist/migrations/index.cjs", "dist/bin.cjs"]) {
      const code = readFileSync(join(root, satellite), "utf8");
      expect(code, `${satellite} must not carry its own core`).not.toContain(
        "columnsCache",
      );
      expect(code, `${satellite} must load the core from the package`).toContain(
        "tempest-db-js",
      );
    }
  });

  it("reflects a model built through the root, from the migrations entry", () => {
    const script = `
      const t = require(${JSON.stringify(built)});
      const m = require(${JSON.stringify(join(root, "dist/migrations/index.cjs"))});
      class N extends t.Model {
        static tablename = "n";
        id = t.column.integer().primaryKey();
        total = t.column.integer().notNull();
      }
      process.stdout.write(Object.keys(m.reflectTable(N).columns).join(","));
    `;
    const columns = execFileSync("node", ["-e", script], { encoding: "utf8" });
    expect(columns).toBe("id,total");
  });

  it("reads the same schema from a CommonJS config as from an ES module", () => {
    const project = mkdtempSync(join(tmpdir(), "tempest-commonjs-"));
    try {
      mkdirSync(join(project, "node_modules"));
      symlinkSync(root, join(project, "node_modules", "tempest-db-js"), "dir");
      const body = `
        class User extends t.Model {
          static tablename = "users";
          static tableArgs = () => [
            t.check(t.col("born").gte(new Date("1900-01-02T12:00:00Z")), { name: "ck_born" }),
            t.check(t.fn.lower("name").eq(t.val("ana")), { name: "ck_name" }),
            t.check({ settings: { a: 1 } }, { name: "ck_settings" }),
            t.index(["name"], { where: { born: { gt: new Date("1950-01-01") } } }),
          ];
          id = t.column.integer().primaryKey();
          name = t.column.text().notNull().default("ana");
          born = t.column.date().default(new Date("2000-01-02T05:00:00Z"));
          settings = t.column.json().default({ a: [1, "b"] });
          list = t.column.json().default("text");
          created = t.column.timestamp().notNull().default(t.sql.now());
        }
        const config = {
          driver: t.NodeSqliteDriver.open(FILE),
          dialect: "sqlite",
          appliedAt: "2026-01-01T00:00:00.000Z",
          migrations: MODE === "empty" ? [] : [
            { revision: "a", downRevision: [], up: (op) => op.createTable(m.reflectTable(User)), down() {} },
          ],
          models: [User],
        };`;
      const bodyFor = (kind: string, mode: string): string =>
        body
          .replace("FILE", JSON.stringify(`${kind}-${mode}.db`))
          .replace("MODE", JSON.stringify(mode));
      for (const mode of ["empty", "full"]) {
        writeFileSync(
          join(project, `${mode}.cjs`),
          `const t = require("tempest-db-js"); const m = require("tempest-db-js/migrations");${bodyFor("cjs", mode)} module.exports = config;`,
        );
        writeFileSync(
          join(project, `${mode}.mjs`),
          `import * as t from "tempest-db-js"; import * as m from "tempest-db-js/migrations";${bodyFor("mjs", mode)} export default config;`,
        );
      }
      const run = (config: string, ...argv: string[]) => {
        const command = [join(root, "dist", "bin.js"), ...argv, "--config", config];
        const { status, stdout, stderr } = spawnSync(process.execPath, command, {
          cwd: project,
          encoding: "utf8",
          timeout: 20_000,
        });
        return { status, stdout: stdout.replace(/"[0-9a-f]{8}"/g, "ID"), stderr };
      };
      const draft = run("empty.mjs", "revision", "-m", "x", "--autogenerate");
      expect(draft).toMatchObject({ status: 0, stdout: expect.stringContaining("born") });
      expect(run("empty.cjs", "revision", "-m", "x", "--autogenerate")).toEqual(draft);
      expect(run("full.mjs", "upgrade", "--sql").stdout).toContain("ck_born");
      expect(run("full.cjs", "upgrade", "--sql")).toEqual(
        run("full.mjs", "upgrade", "--sql"),
      );
      expect(run("full.cjs", "upgrade")).toMatchObject({ status: 0, stderr: "" });
      expect(run("full.cjs", "check")).toMatchObject({ status: 0, stderr: "" });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("goes from a TypeScript project to a migrated database, with no list to keep", () => {
    const project = mkdtempSync(join(tmpdir(), "tempest-steps-"));
    try {
      mkdirSync(join(project, "node_modules"));
      symlinkSync(root, join(project, "node_modules", "tempest-db-js"), "dir");
      writeFileSync(join(project, "package.json"), '{ "type": "module" }');
      writeFileSync(
        join(project, "models.ts"),
        `import { Model, column, sql } from "tempest-db-js";
export class User extends Model {
  static tablename: string = "users";
  id = column.integer().primaryKey();
  at = column.timestamp().default(sql.now());
}`,
      );
      writeFileSync(
        join(project, "tempest-db.config.ts"),
        `import { createEngine } from "tempest-db-js";
import { defineMigrationConfig } from "tempest-db-js/migrations";
import { User } from "./models.ts";
const engine = createEngine("sqlite:///app.db");
export default defineMigrationConfig({
  driver: engine.driver,
  dialect: engine.dialect,
  migrations: "./migrations",
  models: [User],
});`,
      );
      const command = join(root, "dist", "bin.js");
      const run = (cwd: string, ...argv: string[]) =>
        spawnSync(process.execPath, [command, ...argv], {
          cwd,
          encoding: "utf8",
          timeout: 20_000,
        });
      expect(run(project, "upgrade")).toMatchObject({
        status: 1,
        stderr: expect.stringContaining("migrations does not exist"),
      });
      writeFileSync(join(project, "package.json"), '{ "type": "commonjs" }');
      expect(run(project, "current")).toMatchObject({
        status: 1,
        stderr: expect.stringContaining("npm pkg set type=module"),
      });
      writeFileSync(join(project, "package.json"), '{ "type": "module" }');
      const created = run(
        project,
        ...["revision", "-m", "add users", "--autogenerate", "--out", "migrations"],
      );
      expect(created).toMatchObject({
        status: 0,
        stdout: `created ${join("migrations", "0001_add_users.ts")}\n`,
      });
      expect(run(project, "upgrade").stdout).toMatch(/^applied \w+\n$/);
      expect(run(project, "check")).toMatchObject({ status: 0 });
      expect(
        run(join(project, "migrations"), "heads", "--config", "../tempest-db.config.ts"),
      ).toMatchObject({ status: 0 });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("runs through the symlink a package manager makes, and ends by itself", () => {
    const project = mkdtempSync(join(tmpdir(), "tempest-project-"));
    try {
      const modules = join(project, "node_modules");
      mkdirSync(join(modules, ".bin"), { recursive: true });
      symlinkSync(root, join(modules, "tempest-db-js"), "dir");
      const command = join(modules, ".bin", "tempest-db");
      symlinkSync("../tempest-db-js/dist/bin.js", command);
      writeFileSync(
        join(project, "tempest-db.config.mjs"),
        `import { NodeSqliteDriver } from "tempest-db-js";
const driver = NodeSqliteDriver.open("app.db");
const open = setInterval(() => {}, 1000);
const close = driver.close.bind(driver);
driver.close = () => { clearInterval(open); close(); };
const sql = "CREATE TABLE users (id INTEGER PRIMARY KEY)";
export default {
  driver,
  dialect: "sqlite",
  migrations: [
    { revision: "0001", downRevision: [], up: (op) => op.execute(sql), down: () => {} },
  ],
};
`,
      );
      const run = (...argv: string[]) =>
        spawnSync(process.execPath, [command, ...argv], {
          cwd: project,
          encoding: "utf8",
          timeout: 20_000,
        });
      expect(run("upgrade")).toMatchObject({ status: 0, stdout: "applied 0001\n" });
      expect(run("current")).toMatchObject({ status: 0, stdout: "0001\n" });
      expect(run("downgrade", "base")).toMatchObject({ status: 1, stdout: "" });
      expect(run("current")).toMatchObject({ status: 0, stdout: "0001\n" });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);
});
