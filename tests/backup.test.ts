import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import { delimiter, join } from "node:path";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BaseRepository,
  InvalidDatabaseUrl,
  Model,
  UnsupportedBackupBackend,
  backupDatabase,
  backupFormat,
  column,
  createEngine,
  createSyncEngine,
  restoreDatabase,
  toolUrl,
} from "../src/index.js";

class Note extends Model {
  static override tablename = "notes";
  id = column.integer().primaryKey();
  title = column.varchar(40).notNull();
}

const DDL = "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)";
const dir = mkdtempSync(join(tmpdir(), "tdbjs-backup-"));

/** Whether a tool is on the PATH, so a test can skip instead of failing. */
function hasTool(tool: string): boolean {
  try {
    execFileSync("which", [tool], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("backup helpers", () => {
  it("picks the format from the extension", () => {
    expect(backupFormat("db.sql")).toBe("plain");
    expect(backupFormat("db.dump")).toBe("custom");
    expect(backupFormat("db")).toBe("custom");
  });

  it("strips the driver suffix a client tool would not understand", () => {
    expect(toolUrl("postgresql+asyncpg://u:p@h/db")).toBe("postgresql://u:p@h/db");
    expect(toolUrl("sqlite+better-sqlite3:///app.db")).toBe("sqlite:///app.db");
    expect(toolUrl("postgresql://u@h/db")).toBe("postgresql://u@h/db");
  });

  it("refuses a dialect it does not cover", async () => {
    await expect(backupDatabase("mysql://root@localhost/app", "x.sql")).rejects.toThrow(
      UnsupportedBackupBackend,
    );
  });
});

describe("SQLite backup and restore", () => {
  it("round-trips the rows through VACUUM INTO", async () => {
    const source = join(dir, "source.db");
    const dump = join(dir, "snapshot.db");
    const target = join(dir, "restored.db");

    {
      await using engine = createEngine(`sqlite:///${source}`, {
        sqlite: { journalMode: "wal" },
      });
      // biome-ignore lint/suspicious/noExplicitAny: driver access for DDL in tests.
      await (engine as any).driver.execute(DDL, []);
      await new BaseRepository(Note, engine.session()).createMany([
        { id: 1, title: "um" },
        { id: 2, title: "dois" },
      ]);
    }

    const result = await backupDatabase(`sqlite:///${source}`, dump);
    expect(result.via).toBe("VACUUM INTO");
    expect(existsSync(dump)).toBe(true);

    await restoreDatabase(`sqlite:///${target}`, dump);
    const restored = createEngine(`sqlite:///${target}`);
    const rows = await new BaseRepository(Note, restored.session()).list();
    expect(rows.map((r) => r.title)).toEqual(["um", "dois"]);
    await restored.close();
  });

  it("takes a consistent snapshot of a WAL database", async () => {
    const source = join(dir, "wal.db");
    const dump = join(dir, "wal-snapshot.db");
    const engine = createEngine(`sqlite:///${source}`, {
      sqlite: { journalMode: "wal" },
    });
    // biome-ignore lint/suspicious/noExplicitAny: driver access for DDL in tests.
    await (engine as any).driver.execute(DDL, []);
    const repo = new BaseRepository(Note, engine.session());
    await repo.create({ id: 1, title: "antes do backup" });

    // The connection stays open — a plain file copy would miss the WAL contents.
    await backupDatabase(`sqlite:///${source}`, dump);
    await engine.close();

    const restored = createEngine(`sqlite:///${dump}`);
    expect(await new BaseRepository(Note, restored.session()).count()).toBe(1);
    await restored.close();
  });
});

describe("SQLite restore over what is already there", () => {
  let at: string;
  let live: string;
  let backup: string;

  /** Create a database with one note, closed, and return its path. */
  function database(name: string, title: string): string {
    const path = join(at, name);
    using engine = createSyncEngine(`sqlite:///${path}`);
    engine.session().raw(DDL);
    engine.session().raw("INSERT INTO notes VALUES (1, ?)", [title]);
    return path;
  }

  /** The titles in a database. */
  function titles(path: string): unknown[] {
    using engine = createSyncEngine(`sqlite:///${path}`);
    const rows = engine.session().raw("SELECT title FROM notes ORDER BY id").all();
    return rows.map((row) => (row as { title: unknown }).title);
  }

  beforeEach(() => {
    at = mkdtempSync(join(dir, "restore-"));
    live = database("live.db", "live");
    backup = database("backup.db", "backup");
  });

  it("refuses without force and touches nothing", async () => {
    writeFileSync(`${live}-wal`, "log");
    await expect(restoreDatabase(`sqlite:///${live}`, backup)).rejects.toThrow(
      /already exists.*--force/,
    );
    expect(readFileSync(`${live}-wal`, "utf8")).toBe("log");
    rmSync(`${live}-wal`);
    expect(titles(live)).toEqual(["live"]);
  });

  it("drops the log of the replaced database, which would undo the restore", async () => {
    const crashed = join(at, "crashed.db");
    {
      using engine = createSyncEngine(`sqlite:///${live}`, {
        sqlite: { journalMode: "wal" },
      });
      engine.session().raw("INSERT INTO notes VALUES (2, 'only in the log')");
      for (const suffix of ["", "-wal", "-shm"]) {
        writeFileSync(crashed + suffix, readFileSync(live + suffix));
      }
    }
    await restoreDatabase(`sqlite:///${crashed}`, backup, { force: true });
    expect(titles(crashed)).toEqual(["backup"]);
    expect(readdirSync(at).sort()).toEqual(["backup.db", "crashed.db", "live.db"]);
  });

  it("restores the log of the backup too", async () => {
    using engine = createSyncEngine(`sqlite:///${backup}`, {
      sqlite: { journalMode: "wal" },
    });
    engine.session().raw("INSERT INTO notes VALUES (2, 'only in the log')");
    await restoreDatabase(`sqlite:///${live}`, backup, { force: true });
    expect(titles(live)).toEqual(["backup", "only in the log"]);
  });

  it.each([
    ["is missing", undefined, /does not exist/],
    ["is empty", "", /is empty/],
    ["is not a database", "PGDMP not a SQLite file, whatever its name", /not a database/],
  ])("keeps the database when the backup %s", async (_what, contents, message) => {
    const wrong = join(at, "wrong.db");
    if (contents !== undefined) writeFileSync(wrong, contents);
    await expect(
      restoreDatabase(`sqlite:///${live}`, wrong, { force: true }),
    ).rejects.toThrow(message);
    expect(titles(live)).toEqual(["live"]);
    expect(readdirSync(at).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("keeps the permissions and the link of the replaced file", async () => {
    chmodSync(live, 0o600);
    const link = join(at, "link.db");
    symlinkSync(live, link);
    await restoreDatabase(`sqlite:///${link}`, backup, { force: true });
    expect(titles(live)).toEqual(["backup"]);
    expect(statSync(live).mode & 0o777).toBe(0o600);
  });

  it("refuses a database that is not there to back up", async () => {
    const missing = join(at, "missing.db");
    await expect(
      backupDatabase(`sqlite:///${missing}`, join(at, "x.db")),
    ).rejects.toThrow(/does not exist/);
    expect(existsSync(missing)).toBe(false);
    await expect(backupDatabase("sqlite://:memory:", join(at, "x.db"))).rejects.toThrow(
      /in-memory/,
    );
    await expect(restoreDatabase("sqlite://:memory:", backup)).rejects.toThrow(
      /in-memory/,
    );
  });
});

describe("the command line of the PostgreSQL tools", () => {
  const bin = join(dir, "bin");
  const log = join(dir, "call.json");
  const script = `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), password: process.env.PGPASSWORD }));
process.exit(process.argv.includes("fail.dump") ? 1 : 0);
`;

  /** What the last tool was called with. */
  function lastCall(): { argv: string[]; password?: string } {
    return JSON.parse(readFileSync(log, "utf8"));
  }

  beforeEach(() => {
    mkdirSync(bin, { recursive: true });
    for (const tool of ["pg_dump", "pg_restore", "psql"]) {
      writeFileSync(join(bin, tool), script, { mode: 0o755 });
    }
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    vi.stubEnv("PGPASSWORD", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["postgresql://app:S3cret%21@db:5433/app", "postgresql://app@db:5433/app"],
    ["postgresql+asyncpg://app:S3cret%21@db/app", "postgresql://app@db/app"],
    ["postgresql://app:S3@cret!@db/a@b", "postgresql://app@db/a@b", "S3@cret!"],
    ["pg://app:S3cret!@db/app", "postgresql://app@db/app"],
    [
      "postgres://app@db/app?sslmode=require&password=S3cret%21&options=-c%20a%3Db",
      "postgresql://app@db/app?sslmode=require&options=-c%20a%3Db",
    ],
    ["postgresql://db/app?password=S3cret%21", "postgresql://db/app"],
  ])("does not show the password of %s", async (url, dbname, secret = "S3cret!") => {
    for (const call of [
      () => backupDatabase(url, "x.dump"),
      () => restoreDatabase(url, "x.dump"),
      () => restoreDatabase(url, "x.sql"),
    ]) {
      await call();
      const { argv, password } = lastCall();
      expect(argv.slice(0, 2)).toEqual(["--dbname", dbname]);
      expect(argv.join(" ")).not.toContain("cret");
      expect(password).toBe(secret);
    }
  });

  it("does not show it in the error of a tool that fails", async () => {
    const url = "postgresql://app:S3cret@db/app?sslmode=require&options=-c%20S3cret";
    const error = await backupDatabase(url, "fail.dump").catch((thrown) => thrown);
    expect(error).toBeInstanceOf(Error);
    const text = inspect(error, { showHidden: true, depth: 5 });
    expect(text).not.toContain("S3cret");
    expect(text).toContain("postgresql://app@db/app?sslmode=***&options=***");
  });

  it.each([
    "postgresql:app:S3cret@db/app",
    "postgresql://app@db/app?sslpassword=S3cret",
    "postgresql://app@db/app?oauth_client_secret=S3cret",
  ])("refuses %s, whose password it cannot keep out", async (url) => {
    rmSync(log, { force: true });
    const error = await backupDatabase(url, "x.dump").catch((thrown) => thrown);
    expect(error).toBeInstanceOf(InvalidDatabaseUrl);
    expect(String(error)).not.toContain("S3cret");
    expect(existsSync(log)).toBe(false);
  });

  it("stops a .sql file at the first error, in one transaction", async () => {
    await restoreDatabase("postgresql://db/app", "x.sql", { extraArgs: ["--quiet"] });
    expect(lastCall().argv.slice(2)).toEqual([
      "--no-psqlrc",
      "--variable=ON_ERROR_STOP=1",
      "--single-transaction",
      "--file",
      "x.sql",
      "--quiet",
    ]);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL || !hasTool("pg_dump"))(
  "PostgreSQL backup",
  () => {
    it("writes a custom-format dump a restore can read", async () => {
      const url = process.env.TEST_DATABASE_URL as string;
      const dump = join(dir, "pg.dump");
      const result = await backupDatabase(url, dump);
      expect(result.via).toBe("pg_dump");
      expect(existsSync(dump)).toBe(true);
    });

    it("restores all of a .sql file or none of it", async () => {
      const url = process.env.TEST_DATABASE_URL as string;
      const file = join(dir, "broken.sql");
      writeFileSync(
        file,
        "CREATE TABLE backup_broken (id INTEGER);\nINSERT INTO nope VALUES (1);\n",
      );
      await expect(restoreDatabase(url, file)).rejects.toThrow(/"nope" does not exist/);
      await using engine = createEngine(url);
      const [row] = await engine
        .session()
        .raw("SELECT to_regclass('backup_broken') AS found")
        .all();
      expect(row).toEqual({ found: null });
    });

    it("needs force to replace what a .dump finds there", async () => {
      const url = process.env.TEST_DATABASE_URL as string;
      const dump = join(dir, "notes.dump");
      await using engine = createEngine(url);
      const session = engine.session();
      await session.raw("DROP TABLE IF EXISTS backup_notes");
      await session.raw("CREATE TABLE backup_notes (title TEXT)");
      await session.raw("INSERT INTO backup_notes VALUES ('saved')");
      await backupDatabase(url, dump, { extraArgs: ["--table=backup_notes"] });
      await session.raw("INSERT INTO backup_notes VALUES ('later')");

      await expect(restoreDatabase(url, dump)).rejects.toThrow(/already exists/);
      expect(await session.raw("SELECT title FROM backup_notes").all()).toHaveLength(2);
      await restoreDatabase(url, dump, { force: true });
      expect(await session.raw("SELECT title FROM backup_notes").all()).toEqual([
        { title: "saved" },
      ]);
      await session.raw("DROP TABLE backup_notes");
    });
  },
);
