/**
 * tempest-db-js — following the tables of a SQLite database through SQL nobody runs.
 *
 * A script is written against the database as it is now, and a rebuild in its third
 * migration finds what the first two left. The columns come from the history. The
 * triggers and indexes nobody declared do not, so they are read once and then followed
 * through the statements of the script, hand-written ones included.
 */

import { rebuildName } from "./ddl-sqlite.js";
import { type Steps, query } from "./effects.js";
import type { SchemaIR, TableIR } from "./ir.js";
import { hasRowid } from "./sqlite-definition.js";
import type { TableObject } from "./sqlite-source.js";
import { type Token, folded, tokenize, unquote } from "./sqlite-tokens.js";

/** An index or a trigger at the point the script has reached. */
export interface TrackedObject extends TableObject {
  /** Whether a rename made SQLite rewrite its text, which nobody has seen since. */
  readonly rewritten: boolean;
}

/** What is known of a table at the point the script has reached. */
export interface TrackedTable {
  /**
   * The history's version of it when the database was read, or `null` once the script
   * is what wrote it: then there is nothing in it nobody knows.
   */
  readonly read: TableIR | null;
  readonly objects: readonly TrackedObject[];
  /** Whether its rows have a rowid. */
  readonly rowid: boolean;
}

/** Skip words that may or may not be there. */
function skip(tokens: readonly Token[], at: number, ...words: string[]): number {
  return tokens[at]?.word === words[0] ? at + words.length : at;
}

/** The name at a position, without its schema, and the position after it. */
function nameAt(tokens: readonly Token[], at: number): [string, number] {
  const last: number = tokens[at + 1]?.text === "." ? at + 2 : at;
  return [folded(tokens[last]?.text ?? ""), last + 1];
}

/** Whether a statement names something. */
function mentions(sql: string, name: string): boolean {
  return tokenize(sql).some((token) => folded(token.text) === name);
}

/** The tables of a database, followed by name. */
export class SqliteTracker {
  private constructor(
    private readonly tables: Map<string, TrackedTable>,
    private readonly views: Map<string, string>,
    /** The tables the history has and the database does not. */
    private readonly missing: ReadonlySet<string>,
    /** The tables the database has before the script. */
    private readonly before: ReadonlySet<string>,
  ) {}

  /**
   * Read the database.
   *
   * @param history The schema its migrations gave it.
   */
  static *open(history: SchemaIR): Steps<SqliteTracker> {
    const rows = yield* query<{
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name");
    const versions: Map<string, TableIR> = new Map(
      Object.values(history.tables).map((table) => [table.name.toLowerCase(), table]),
    );
    const tables: Map<string, TrackedTable> = new Map();
    for (const row of rows) {
      if (row.type !== "table") continue;
      const name: string = row.name.toLowerCase();
      const objects: TrackedObject[] = rows.flatMap((other) =>
        (other.type === "index" || other.type === "trigger") &&
        other.sql !== null &&
        other.tbl_name.toLowerCase() === name
          ? [{ type: other.type, name: other.name, sql: other.sql, rewritten: false }]
          : [],
      );
      const read: TableIR | null = versions.get(name) ?? null;
      tables.set(name, { read, objects, rowid: hasRowid(row.sql ?? "") });
    }
    const views: Map<string, string> = new Map(
      rows
        .filter(({ type }) => type === "view")
        .map(({ name }) => [name.toLowerCase(), name]),
    );
    const missing = [...versions.keys()].filter((name) => !tables.has(name));
    return new SqliteTracker(tables, views, new Set(missing), new Set(tables.keys()));
  }

  /**
   * The table a rebuild finds.
   *
   * @param name Its name at this point of the script.
   * @returns The table, or `undefined` when a statement made it that was not understood.
   * @throws Error When the history has it and the database does not.
   */
  find(name: string): TrackedTable | undefined {
    const key: string = name.toLowerCase();
    if (this.missing.has(key)) {
      throw new Error(
        `table ${name} does not exist, so a script cannot rebuild it. \`upgrade\` can finish a rebuild that was interrupted.`,
      );
    }
    return this.tables.get(key);
  }

  /** Whether an interrupted rebuild of a table left its copy behind. */
  hasCopyOf(table: string): boolean {
    return this.before.has(rebuildName(table).toLowerCase());
  }

  /** The views there are at this point. */
  viewNames(): string[] {
    return [...this.views.values()];
  }

  /** The tables that have a trigger at this point. */
  withTriggers(): string[] {
    return [...this.tables]
      .filter(([, { objects }]) => objects.some(({ type }) => type === "trigger"))
      .map(([name]) => name);
  }

  /**
   * Take note of what a statement does to a table, its indexes and triggers, or a view.
   *
   * @param sql One statement.
   */
  follow(sql: string): void {
    const tokens: Token[] = tokenize(sql);
    const [verb, second] = [tokens[0]?.word, tokens[1]?.word];
    if (verb === "ALTER" && second === "TABLE") this.alter(tokens);
    else if (verb === "DROP") this.drop(tokens);
    else if (verb === "CREATE") this.create(sql, tokens);
  }

  /** `ALTER TABLE t RENAME TO u` and `ALTER TABLE t RENAME [COLUMN] a TO b`. */
  private alter(tokens: readonly Token[]): void {
    const [name, at] = nameAt(tokens, 2);
    const table: TrackedTable | undefined = this.tables.get(name);
    if (!table || tokens[at]?.word !== "RENAME") return;
    this.rewrite(name);
    if (tokens[at + 1]?.word !== "TO") return;
    const renamed = this.tables.get(name) as TrackedTable;
    this.tables.delete(name);
    this.tables.set(folded(tokens[at + 2]?.text ?? ""), renamed);
  }

  /** Mark every object that names a table as one SQLite wrote again. */
  private rewrite(name: string): void {
    for (const [owner, table] of this.tables) {
      const objects = table.objects.map((object) => ({
        ...object,
        rewritten: object.rewritten || owner === name || mentions(object.sql, name),
      }));
      this.tables.set(owner, { ...table, objects });
    }
  }

  /** `DROP TABLE t`, `DROP INDEX i`, `DROP TRIGGER t` and `DROP VIEW v`. */
  private drop(tokens: readonly Token[]): void {
    const kind: string | null | undefined = tokens[1]?.word;
    const [name] = nameAt(tokens, skip(tokens, 2, "IF", "EXISTS"));
    if (kind === "TABLE") {
      this.tables.delete(name);
      return;
    }
    if (kind === "VIEW") this.views.delete(name);
    if (kind !== "INDEX" && kind !== "TRIGGER") return;
    for (const [key, table] of this.tables) {
      const objects = table.objects.filter(
        (object) =>
          object.type !== kind.toLowerCase() || object.name.toLowerCase() !== name,
      );
      this.tables.set(key, { ...table, objects });
    }
  }

  /** `CREATE TABLE`, `CREATE VIEW`, `CREATE [UNIQUE] INDEX` and `CREATE TRIGGER`. */
  private create(sql: string, tokens: readonly Token[]): void {
    let at: number = skip(tokens, 1, "UNIQUE");
    if (tokens[at]?.word === "TEMP" || tokens[at]?.word === "TEMPORARY") return;
    const kind: string | null | undefined = tokens[at]?.word;
    at = skip(tokens, at + 1, "IF", "NOT", "EXISTS");
    const [name, after] = nameAt(tokens, at);
    if (kind === "TABLE") {
      if (!this.tables.has(name)) {
        this.tables.set(name, { read: null, objects: [], rowid: hasRowid(sql) });
      }
      return;
    }
    if (kind === "VIEW") this.views.set(name, unquote(tokens[after - 1]?.text ?? ""));
    if (kind !== "INDEX" && kind !== "TRIGGER") return;
    const on: number = tokens.findIndex(
      (token, index) => index >= after && token.word === "ON",
    );
    const [owner] = nameAt(tokens, on + 1);
    const table: TrackedTable | undefined = this.tables.get(owner);
    if (on < 0 || !table) return;
    const object: TrackedObject = {
      rewritten: false,
      type: kind === "INDEX" ? "index" : "trigger",
      name: unquote(tokens[after - 1]?.text ?? ""),
      sql,
    };
    this.tables.set(owner, { ...table, objects: [...table.objects, object] });
  }
}
