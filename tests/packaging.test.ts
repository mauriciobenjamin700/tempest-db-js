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
