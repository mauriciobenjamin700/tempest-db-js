/** A PostgreSQL database of a suite's own, for what reads the whole schema. */
import postgres from "postgres";
import { type AsyncDriver, type AsyncEngine, createEngine } from "../../src/index.js";

/** The driver behind an engine. */
export const driverOf = (engine: AsyncEngine): AsyncDriver =>
  (engine as unknown as { driver: AsyncDriver }).driver;

/** Run one statement on the server's default database, then disconnect. */
async function onAdminConnection(url: string, statement: string): Promise<void> {
  const admin = createEngine(url);
  try {
    await driverOf(admin).execute(statement, []);
  } finally {
    await admin.close();
  }
}

/** One database, created for a suite and dropped after it. */
export class PostgresDatabase {
  private readonly engines: AsyncEngine[] = [];
  private readonly sessions: postgres.Sql[] = [];

  private constructor(
    private readonly url: string,
    private readonly name: string,
  ) {}

  /** Create it, over whatever a killed run left behind. */
  static async create(url: string, name: string): Promise<PostgresDatabase> {
    await onAdminConnection(url, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await onAdminConnection(url, `CREATE DATABASE ${name}`);
    return new PostgresDatabase(url, name);
  }

  /** Connect to it, with a `search_path` when one is given. */
  connect(searchPath?: string): AsyncDriver {
    const target = new URL(this.url);
    target.pathname = `/${this.name}`;
    const engine = createEngine(
      target.toString(),
      searchPath === undefined
        ? {}
        : { driverOptions: { connection: { search_path: searchPath } } },
    );
    this.engines.push(engine);
    return driverOf(engine);
  }

  /** A connection that keeps its session, for a script that brings its own `BEGIN`. */
  session(): (sql: string) => Promise<unknown> {
    const target = new URL(this.url);
    target.pathname = `/${this.name}`;
    const sql = postgres(target.toString(), { max: 1, onnotice: () => undefined });
    this.sessions.push(sql);
    return (statement) => sql.unsafe(statement).simple();
  }

  /** Disconnect everybody and drop it. */
  async drop(): Promise<void> {
    for (const session of this.sessions) await session.end();
    for (const engine of this.engines) await engine.close();
    await onAdminConnection(
      this.url,
      `DROP DATABASE IF EXISTS ${this.name} WITH (FORCE)`,
    );
  }
}

/** The first column of every row. */
export async function firstColumn(
  driver: AsyncDriver,
  query: string,
): Promise<unknown[]> {
  return (await driver.execute(query, [])).rows.map((row) => Object.values(row)[0]);
}
