/**
 * tempest-db-js — reading the SQL a migration carries, without parsing it.
 *
 * `op.execute()` takes text, and the runner needs three answers about it before
 * running anything: where one statement ends (SQLite prepares one at a time and
 * ignores the rest without an error), whether it opens or ends a transaction of
 * its own, and whether it toggles a setting SQLite ignores inside one.
 */

import type { Dialect } from "../url.js";

/** One statement of a script. */
export interface SqlStatement {
  /** The text, without the comments and blank space before it. */
  readonly text: string;
  /** Its first words outside quotes and comments, in upper case. */
  readonly words: readonly string[];
}

/** How many leading words are kept: enough to tell the statements apart. */
const LEADING_WORDS = 6;

const WORD_START = /[A-Za-z_]/;
const WORD_PART = /[\w$]/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_]\w*)?\$/;

/**
 * Where a quoted run, comment or dollar-quoted body starting at `index` ends.
 *
 * @param sql The script.
 * @param index The position to look at.
 * @param dialect The dialect, which decides which quoting exists.
 * @param previous The character before `index`, for PostgreSQL's `E'...'`.
 * @returns The position after it and whether it is a comment, or `null` when
 *   nothing of the kind starts here.
 */
export function skipOpaque(
  sql: string,
  index: number,
  dialect: Dialect,
  previous: string,
): { readonly end: number; readonly comment: boolean } | null {
  const char: string = sql[index] ?? "";
  const pair: string = sql.slice(index, index + 2);
  if (pair === "--" || (char === "#" && dialect === "mysql")) {
    const newline: number = sql.indexOf("\n", index);
    return { end: newline < 0 ? sql.length : newline + 1, comment: true };
  }
  if (pair === "/*") {
    let depth = 1;
    let at: number = index + 2;
    while (at < sql.length && depth > 0) {
      const next: string = sql.slice(at, at + 2);
      if (next === "*/") depth -= 1;
      else if (next === "/*" && dialect === "postgresql") depth += 1;
      at += next === "*/" || (next === "/*" && dialect === "postgresql") ? 2 : 1;
    }
    return { end: at, comment: true };
  }
  if (char === "$" && dialect === "postgresql" && !WORD_PART.test(previous)) {
    const tag: string | undefined = DOLLAR_TAG.exec(sql.slice(index))?.[0];
    if (tag === undefined) return null;
    const close: number = sql.indexOf(tag, index + tag.length);
    return { end: close < 0 ? sql.length : close + tag.length, comment: false };
  }
  const closing: string | undefined = closingQuote(char, dialect);
  if (closing === undefined) return null;
  const escapes: boolean =
    dialect === "mysql"
      ? char !== "`"
      : dialect === "postgresql" && char === "'" && /[eE]/.test(previous);
  let at: number = index + 1;
  while (at < sql.length) {
    if (escapes && sql[at] === "\\") {
      at += 2;
    } else if (sql[at] === closing) {
      if (sql[at + 1] !== closing || closing === "]")
        return { end: at + 1, comment: false };
      at += 2;
    } else {
      at += 1;
    }
  }
  return { end: sql.length, comment: false };
}

/** The character that closes a quote opened by `char`, if it opens one. */
function closingQuote(char: string, dialect: Dialect): string | undefined {
  if (char === "'" || char === '"') return char;
  if (char === "`" && dialect !== "postgresql") return char;
  if (char === "[" && dialect === "sqlite") return "]";
  return undefined;
}

/**
 * Whether `word` opens a body with semicolons of its own.
 *
 * A SQLite trigger and a PostgreSQL `BEGIN ATOMIC` function end at `END;`, not at
 * the first semicolon.
 */
function opensBody(
  word: string,
  words: readonly string[],
  previous: string | undefined,
  dialect: Dialect,
): boolean {
  if (words[0] !== "CREATE") return false;
  return dialect === "sqlite"
    ? word === "TRIGGER" && words.length <= 2
    : dialect === "postgresql" && word === "ATOMIC" && previous === "BEGIN";
}

/**
 * Split a script into its statements.
 *
 * Quotes, comments, dollar-quoted bodies and trigger bodies are respected. Text
 * made only of comments yields nothing.
 *
 * @param sql The script.
 * @param dialect The dialect it is written for.
 * @returns The statements, in order, without their closing semicolons.
 */
export function splitStatements(sql: string, dialect: Dialect): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let start = -1;
  let words: string[] = [];
  let sinceSemicolon: string[] = [];
  let body = false;
  let index = 0;
  const finish = (end: number): void => {
    if (start >= 0) {
      statements.push({
        text: sql.slice(start, end).trimEnd(),
        words,
      });
    }
    start = -1;
    words = [];
    sinceSemicolon = [];
    body = false;
  };
  while (index < sql.length) {
    const char: string = sql[index] as string;
    const opaque = skipOpaque(sql, index, dialect, sql[index - 1] ?? "");
    if (opaque) {
      if (!opaque.comment && start < 0) start = index;
      index = opaque.end;
      continue;
    }
    if (char === ";") {
      const closed: boolean = sinceSemicolon.length === 1 && sinceSemicolon[0] === "END";
      if (!body || closed) finish(index);
      sinceSemicolon = [];
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (start < 0) start = index;
    if (!WORD_START.test(char)) {
      index += 1;
      continue;
    }
    let end: number = index + 1;
    while (end < sql.length && WORD_PART.test(sql[end] as string)) end += 1;
    const word: string = sql.slice(index, end).toUpperCase();
    if (opensBody(word, words, sinceSemicolon.at(-1), dialect)) body = true;
    if (words.length < LEADING_WORDS) words.push(word);
    sinceSemicolon.push(word);
    index = end;
  }
  finish(sql.length);
  return statements;
}

/**
 * What a statement does to the transaction around it.
 *
 * A savepoint, and rolling back to one, stay inside the transaction and are not
 * reported.
 *
 * @param statement The statement.
 * @returns `"begin"`, `"end"`, or `null` when it does neither.
 */
export function transactionControl(statement: SqlStatement): "begin" | "end" | null {
  const [first, second, third] = statement.words;
  switch (first) {
    case "BEGIN":
      return "begin";
    case "START":
      return second === "TRANSACTION" ? "begin" : null;
    case "COMMIT":
    case "END":
    case "ABORT":
      return "end";
    case "PREPARE":
      return second === "TRANSACTION" ? "end" : null;
    case "ROLLBACK":
      return second === "TO" || third === "TO" ? null : "end";
    default:
      return null;
  }
}

/**
 * The pragmas a transaction makes useless.
 *
 * `synchronous` and `wal_checkpoint` are an error in one. The others look as if they
 * had worked, and `journal_mode` is an error or not depending on what the file has.
 */
const NEEDS_NO_TRANSACTION: ReadonlySet<string> = new Set([
  "journal_mode",
  "synchronous",
  "auto_vacuum",
  "page_size",
  "wal_checkpoint",
]);

/**
 * The SQLite pragma a statement sets, when it has no effect inside a transaction.
 *
 * @param statement The statement.
 * @returns Its name, or `null` for any other statement. `foreign_keys` is not one: the
 *   runner sets it before it opens the transaction.
 */
export function uselessPragma(statement: SqlStatement): string | null {
  const match: RegExpExecArray | null = /^pragma\s+(?:\w+\s*\.\s*)?(\w+)\s*([=(])?/i.exec(
    statement.text,
  );
  const name: string = match?.[1]?.toLowerCase() ?? "";
  const acts: boolean = match?.[2] !== undefined || name === "wal_checkpoint";
  return acts && NEEDS_NO_TRANSACTION.has(name) ? name : null;
}

/**
 * The value a statement gives SQLite's `foreign_keys`, if that is what it does.
 *
 * SQLite ignores the pragma inside a transaction without an error, so the runner
 * has to apply it before opening one.
 *
 * @param statement The statement.
 * @returns Whether it turns enforcement on, or `null` for any other statement.
 */
export function foreignKeysPragma(statement: SqlStatement): boolean | null {
  const match: RegExpExecArray | null =
    /^pragma\s+(?:\w+\s*\.\s*)?foreign_keys\s*(?:=\s*|\(\s*)['"]?(\w+)/i.exec(
      statement.text,
    );
  if (!match) return null;
  return /^(on|yes|true|[1-9]\d*)$/i.test(match[1] as string);
}
