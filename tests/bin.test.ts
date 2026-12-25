import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isEntryPoint, main } from "../src/bin.js";
import fixture, { closing } from "./fixtures/tempest-db.config.js";

const CONFIG = fileURLToPath(new URL("./fixtures/tempest-db.config.ts", import.meta.url));

/** Capture everything written to stdout/stderr during `fn`. */
async function captureIo(
  fn: () => Promise<void>,
): Promise<{ out: string; err: string; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    });
  const prev = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    return { out: out.join(""), err: err.join(""), code: process.exitCode };
  } finally {
    process.exitCode = prev;
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("tempest-db bin — main()", () => {
  const originalCwd = process.cwd();

  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("dispatches a command against an explicit --config", async () => {
    const { out, code } = await captureIo(() => main(["--config", CONFIG, "heads"]));
    expect(out.trim()).toBe("0001_init");
    expect(code ?? 0).toBe(0);
  });

  it("supports --config=<path> form", async () => {
    const { out } = await captureIo(() => main([`--config=${CONFIG}`, "current"]));
    expect(out).toContain("(no migrations applied)");
  });

  it("runs an upgrade through the loaded driver", async () => {
    // Proves the loaded config's live driver is actually executed end to end.
    const { out, code } = await captureIo(() => main(["--config", CONFIG, "upgrade"]));
    expect(out).toContain("applied 0001_init");
    expect(code ?? 0).toBe(0);
  });

  it("exits non-zero on an unknown command", async () => {
    const { err, code } = await captureIo(() => main(["--config", CONFIG, "bogus"]));
    expect(err).toContain("unknown command");
    expect(code).toBe(1);
  });

  it("exits non-zero when no config is found", async () => {
    process.chdir(fileURLToPath(new URL("./fixtures/empty/", import.meta.url)));
    const { err, code } = await captureIo(() => main(["current"]));
    expect(err).toContain("no config found");
    expect(code).toBe(1);
  });

  it("exits non-zero when the config path does not exist", async () => {
    const { err, code } = await captureIo(() =>
      main(["--config", "./does-not-exist.mjs", "heads"]),
    );
    expect(err.toLowerCase()).toContain("tempest-db:");
    expect(code).toBe(1);
  });

  it("closes the driver of the config, whatever came out of the command", async () => {
    for (const argv of [["current"], ["bogus"], ["downgrade", "base"]]) {
      const before = closing.times;
      await captureIo(() => main(["--config", CONFIG, ...argv]));
      expect(closing.times, argv.join(" ")).toBe(before + 1);
    }
  });

  it("keeps the exit code when the driver does not close", async () => {
    const { close } = fixture.driver;
    fixture.driver.close = () => {
      throw new Error("still busy");
    };
    try {
      const { err, code } = await captureIo(() => main(["--config", CONFIG, "heads"]));
      expect(err).toContain("the driver did not close: still busy");
      expect(code).toBe(0);
    } finally {
      fixture.driver.close = close;
    }
  });

  it("refuses --config without a path instead of using the default config", async () => {
    for (const argv of [
      ["upgrade", "--config"],
      ["--config", "--sql", "upgrade"],
    ]) {
      const { err, code } = await captureIo(() => main(argv));
      expect(err).toContain("--config needs a path");
      expect(code).toBe(1);
    }
  });

  it.each([
    [["backup", "dump.db", "--url", "sqlite:///x.db", "--forec"], "unknown option"],
    [["backup", "dump.db", "other.db", "--url", "sqlite:///x.db"], "unexpected argument"],
    [["restore", "dump.db", "--url"], "--url needs a value"],
  ])("refuses %j", async (argv, message) => {
    const { err, code } = await captureIo(() => main(argv));
    expect(err).toContain(message);
    expect(code).toBe(1);
  });

  it("reports a failed migration, and what stays from the same run", async () => {
    const failing = {
      revision: "0003_broken",
      downRevision: ["0002_ok"],
      up: (op: { execute(sql: string): void }) =>
        op.execute("INSERT INTO nowhere VALUES (1)"),
      down: () => undefined,
    };
    const fine = {
      revision: "0002_ok",
      downRevision: ["0001_init"],
      up: (op: { execute(sql: string): void }) => op.execute("CREATE TABLE kept (id)"),
      down: () => undefined,
    };
    const migrations = fixture.migrations as unknown[];
    migrations.push(fine, failing);
    try {
      const { err, code } = await captureIo(() => main(["--config", CONFIG, "upgrade"]));
      expect(err).toContain(
        "migration 0003_broken failed to apply, and it was rolled back",
      );
      expect(err).toMatch(/applied before it, and kept: .*0002_ok/);
      expect(err).not.toContain("    at ");
      expect(code).toBe(1);
    } finally {
      migrations.splice(1);
    }
  });
});

describe("tempest-db bin — isEntryPoint()", () => {
  const directory = mkdtempSync(join(tmpdir(), "tempest-bin-"));
  const program = join(directory, "bin.js");
  writeFileSync(program, "");
  const moduleUrl = pathToFileURL(program).href;
  afterAll(() => rmSync(directory, { recursive: true }));

  it("recognises the module by its path, without its extension, and by a symlink", () => {
    const link = join(directory, "tempest-db");
    symlinkSync(program, link);
    expect(isEntryPoint(moduleUrl, program)).toBe(true);
    expect(isEntryPoint(moduleUrl, join(directory, "bin"))).toBe(true);
    expect(isEntryPoint(moduleUrl, link)).toBe(true);
  });

  it("does not run when another program imports it", () => {
    const other = join(directory, "other.js");
    writeFileSync(other, "");
    expect(isEntryPoint(moduleUrl, other)).toBe(false);
    expect(isEntryPoint(moduleUrl, join(directory, "missing.js"))).toBe(false);
    expect(isEntryPoint(moduleUrl, undefined)).toBe(false);
    expect(isEntryPoint(undefined, program)).toBe(false);
  });
});
