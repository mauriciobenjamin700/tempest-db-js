/**
 * A history of generated migrations and the models it is for, driven through the
 * commands a person types.
 */
import { stripTypeScriptTypes } from "node:module";
import type {
  AsyncDriver,
  Column,
  ModelClass,
  SyncDriver,
  TableConstraint,
} from "../../src/index.js";
import { Model } from "../../src/index.js";
import {
  type CliResult,
  type Migration,
  runMigrationCli,
} from "../../src/migrations/index.js";

// biome-ignore lint/suspicious/noExplicitAny: a column of any type.
export type Columns = Record<string, Column<any, any>>;

/** Build a model out of its parts. */
export function table(
  name: string,
  columns: () => Columns,
  args: () => TableConstraint[] = () => [],
): ModelClass {
  class Generated extends Model {
    static override tablename = name;
    static override tableArgs = args;
    constructor() {
      super();
      Object.assign(this, columns());
    }
  }
  return Generated as unknown as ModelClass;
}

/** Load a generated file the way an application does: from its source. */
export async function loadMigration(source: string): Promise<Migration> {
  const code: string = Buffer.from(stripTypeScriptTypes(source)).toString("base64");
  const module = (await import(
    /* @vite-ignore */ `data:text/javascript;base64,${code}`
  )) as { default: Migration };
  return module.default;
}

/** The migrations of one project. */
export class History {
  readonly migrations: Migration[] = [];
  models: ModelClass[] = [];

  constructor(
    readonly driver: SyncDriver | AsyncDriver,
    readonly dialect: "sqlite" | "postgresql",
  ) {}

  /** Run a command. */
  cli(...argv: string[]): Promise<CliResult> {
    const { driver, dialect, migrations, models } = this;
    return runMigrationCli(argv, { driver, dialect, migrations, models });
  }

  /** Generate a migration to these models and add it to the history. */
  async add(models: ModelClass[], ...options: string[]): Promise<CliResult> {
    this.models = models;
    const label = `step ${this.migrations.length}`;
    const result: CliResult = await this.cli(
      "revision",
      "-m",
      label,
      "--autogenerate",
      ...options,
    );
    if (result.code !== 0) throw new Error(result.lines.join("\n"));
    this.migrations.push(await loadMigration(result.lines.join("\n")));
    return result;
  }

  /** The same history over another connection. */
  on(driver: SyncDriver | AsyncDriver): History {
    const other = new History(driver, this.dialect);
    other.migrations.push(...this.migrations);
    other.models = this.models;
    return other;
  }
}
