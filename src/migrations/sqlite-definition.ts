/**
 * tempest-db-js — what a SQLite `CREATE TABLE` says that the schema has no word for.
 *
 * A rebuild writes the table again from the migrations, so whatever they do not know
 * about it is gone: `AUTOINCREMENT`, a collation, a `CHECK` somebody wrote by hand.
 * SQLite keeps the text of the statement, and this reads it far enough to name each of
 * those things. The same reading of the statement a migration would write tells which
 * ones it already has.
 */

import { renderCreateIndex } from "./ddl-common.js";
import { createSqliteTable } from "./ddl-sqlite.js";
import type { TableIR } from "./ir.js";
import { uniqueId } from "./keys.js";
import { skipOpaque } from "./sql-text.js";

/** One word, name, string or sign of a statement. */
interface Token {
  /** The text as it was written. */
  readonly text: string;
  /** The word in upper case, or `null` for a quoted name, a string or a sign. */
  readonly word: string | null;
  /** How many parentheses are open around it. */
  readonly depth: number;
  readonly start: number;
  readonly end: number;
}

/** One thing a table has. */
interface Trait {
  /** What makes it the same thing in another statement; any of them is enough. */
  readonly keys: readonly string[];
  /** How it is called in a message, and in the list of what a migration may lose. */
  readonly label: string;
}

/** The words that start a constraint of the table, and not a column. */
const TABLE_CONSTRAINTS: ReadonlySet<string> = new Set([
  "CONSTRAINT",
  "PRIMARY",
  "UNIQUE",
  "CHECK",
  "FOREIGN",
]);

/** What may follow a column inside the parenthesis of a key. */
const KEY_LIST_WORDS: ReadonlySet<string> = new Set(["AUTOINCREMENT", "COLLATE"]);

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;

/** Break a statement into tokens, leaving out comments and blank space. */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let index = 0;
  const push = (end: number, word: string | null = null): void => {
    tokens.push({ text: sql.slice(index, end), word, depth, start: index, end });
  };
  while (index < sql.length) {
    const opaque = skipOpaque(sql, index, "sqlite", "");
    if (opaque) {
      if (!opaque.comment) push(opaque.end);
      index = opaque.end;
      continue;
    }
    WORD.lastIndex = index;
    const word: string | undefined = WORD.exec(sql)?.[0];
    if (word !== undefined) {
      push(index + word.length, word.toUpperCase());
      index += word.length;
      continue;
    }
    const char: string = sql[index] as string;
    if (char === ")") depth -= 1;
    if (!/\s/.test(char)) push(index + 1);
    if (char === "(") depth += 1;
    index += 1;
  }
  return tokens;
}

/** Take the quotes off a name. */
function unquote(text: string): string {
  const quote: string = text[0] ?? "";
  if (quote === "[") return text.slice(1, -1);
  if (quote !== '"' && quote !== "`" && quote !== "'") return text;
  return text.slice(1, -1).replaceAll(quote + quote, quote);
}

/** A name as SQLite compares it. */
const folded = (text: string): string => unquote(text).toLowerCase();

/** The part of a statement some tokens come from, on one line. */
function source(sql: string, tokens: readonly Token[]): string {
  const [first, last] = [tokens[0], tokens.at(-1)];
  return first && last ? sql.slice(first.start, last.end).replace(/\s+/g, " ") : "";
}

/** Text that is equal for two spellings of one expression. */
function expressionKey(tokens: readonly Token[]): string {
  return tokens
    .map(({ text, word }) =>
      word === null && !/^["`[]/.test(text) ? text : folded(text),
    )
    .join(" ")
    .replace(/^(?:\( )+|(?: \))+$/g, "");
}

/** The tokens of the parenthesis that opens at a position, both signs included. */
function group(tokens: readonly Token[], open: number): Token[] {
  const depth: number = tokens[open]?.depth ?? 0;
  const close: number = tokens.findIndex(
    (token, at) => at > open && token.depth === depth && token.text === ")",
  );
  return tokens.slice(open, close < 0 ? undefined : close + 1);
}

/** The names inside a parenthesis, separated by commas. */
function namesIn(parenthesis: readonly Token[]): string[] {
  const depth: number = (parenthesis[0]?.depth ?? 0) + 1;
  return parenthesis
    .filter(
      (token, at) =>
        token.depth === depth &&
        (parenthesis[at - 1]?.text === "(" || parenthesis[at - 1]?.text === ","),
    )
    .map((token) => unquote(token.text));
}

/** A trait of a key over some columns. */
const uniqueTrait = (columns: readonly string[]): Trait => ({
  keys: [`unique ${uniqueId(columns.map((name) => name.toLowerCase()))}`],
  label: `UNIQUE (${columns.join(", ")})`,
});

/**
 * Read one column or one constraint of the table.
 *
 * @param sql The statement.
 * @param tokens The definition, without the comma after it.
 * @param key The columns of the primary key, which are not null by themselves.
 */
function traitsOfDefinition(
  sql: string,
  tokens: readonly Token[],
  key: ReadonlySet<string>,
): Trait[] {
  const [first] = tokens;
  if (!first) return [];
  const ofTable: boolean = first.word !== null && TABLE_CONSTRAINTS.has(first.word);
  const listAt: number = tokens.findIndex((token) => token.text === "(");
  const columns: string[] = ofTable
    ? namesIn(group(tokens, listAt))
    : [unquote(first.text)];
  const place: string = columns.join(", ");
  const top: number = first.depth;
  const traits: Trait[] = [];
  const isKey: boolean =
    ofTable && !tokens.some((token) => token.depth === top && token.word === "CHECK");
  const add = (label: string): void => {
    traits.push({ keys: [label.toLowerCase()], label });
  };
  tokens.forEach((token, at) => {
    if (at === 0 && !ofTable) return;
    const next: Token | undefined = tokens[at + 1];
    const text: string = next ? unquote(next.text).toUpperCase() : "";
    const inKeyList: boolean = isKey && token.depth === top + 1;
    if (token.depth !== top && !(inKeyList && KEY_LIST_WORDS.has(token.word ?? ""))) {
      return;
    }
    switch (token.word) {
      case "AUTOINCREMENT":
        add("AUTOINCREMENT");
        break;
      case "COLLATE":
        if (text !== "BINARY") add(`COLLATE ${text} on ${place}`);
        break;
      case "CONFLICT":
        add(`ON CONFLICT ${text} on ${place}`);
        break;
      case "DEFERRABLE":
        if (tokens[at - 1]?.word !== "NOT") add(`DEFERRABLE on ${place}`);
        break;
      case "AS": {
        const expression: string = source(sql, group(tokens, at + 1));
        add(`GENERATED ALWAYS AS ${expression} on ${place}`);
        break;
      }
      case "CHECK": {
        const expression: Token[] = group(tokens, at + 1);
        const name: string | undefined = tokens[at - 1]?.text;
        const named: boolean = tokens[at - 2]?.word === "CONSTRAINT";
        traits.push({
          keys: [
            `check ${expressionKey(expression)}`,
            ...(named && name ? [`check named ${folded(name)}`] : []),
          ],
          label: `CHECK ${source(sql, expression)}`,
        });
        break;
      }
      case "UNIQUE":
        traits.push(uniqueTrait(columns));
        break;
      case "REFERENCES":
        add(`REFERENCES ${unquote(next?.text ?? "")} on ${place}`);
        break;
      case "NULL":
        if (tokens[at - 1]?.word === "NOT" && !key.has(folded(place))) {
          add(`NOT NULL on ${place}`);
        }
        break;
      case "DEFAULT":
        if (tokens[at - 1]?.word !== "SET") add(`DEFAULT on ${place}`);
        break;
    }
  });
  return traits;
}

/** The columns a `CREATE TABLE` gives its primary key. */
function primaryKeyOf(definitions: readonly (readonly Token[])[]): Set<string> {
  for (const tokens of definitions) {
    const at: number = tokens.findIndex(
      (token, index) =>
        token.word === "PRIMARY" &&
        tokens[index + 1]?.word === "KEY" &&
        token.depth === tokens[0]?.depth,
    );
    if (at < 0) continue;
    const first: Token = tokens[0] as Token;
    const ofTable: boolean = first.word !== null && TABLE_CONSTRAINTS.has(first.word);
    const names: string[] = ofTable
      ? namesIn(group(tokens, at + 2))
      : [unquote(first.text)];
    return new Set(names.map((name) => name.toLowerCase()));
  }
  return new Set();
}

/** Everything a `CREATE TABLE` declares beyond the names and types of its columns. */
function traitsOfTable(sql: string): Trait[] {
  const tokens: Token[] = tokenize(sql);
  const open: number = tokens.findIndex((token) => token.text === "(");
  if (open < 0) return [];
  const body: Token[] = group(tokens, open);
  const definitions: Token[][] = [[]];
  for (const token of body.slice(1, -1)) {
    if (token.text === "," && token.depth === 1) definitions.push([]);
    else definitions.at(-1)?.push(token);
  }
  const options: string = source(sql, tokens.slice(open + body.length)).toUpperCase();
  const key: Set<string> = primaryKeyOf(definitions);
  return [
    ...["STRICT", "WITHOUT ROWID"]
      .filter((option) => options.includes(option))
      .map((option) => ({ keys: [option.toLowerCase()], label: option })),
    ...definitions.flatMap((definition) => traitsOfDefinition(sql, definition, key)),
  ];
}

/** What a `CREATE INDEX` declares beyond its columns. */
function traitsOfIndex(name: string, sql: string): Trait[] {
  const tokens: Token[] = tokenize(sql);
  return tokens.flatMap((token, at) => {
    const unique: boolean = at === 1 && token.word === "UNIQUE";
    const next: string = unquote(tokens[at + 1]?.text ?? "").toUpperCase();
    const label: string | null =
      token.word === "COLLATE" && token.depth === 1 && next !== "BINARY"
        ? `COLLATE ${next} on index ${name}`
        : token.word === "DESC" && token.depth === 1
          ? `DESC on index ${name}`
          : token.word === "WHERE" && token.depth === 0
            ? `WHERE on index ${name}`
            : unique
              ? `UNIQUE on index ${name}`
              : null;
    return label === null ? [] : [{ keys: [label.toLowerCase()], label }];
  });
}

/** A live table: its statement, and those of the indexes a migration declares again. */
export interface LiveDefinition {
  readonly sql: string;
  readonly indexes: readonly { readonly name: string; readonly sql: string }[];
}

/**
 * What a rebuild would take from a table without anyone having asked for it.
 *
 * Something the old version declares and the new one does not was dropped on purpose.
 *
 * @param live The table that is there.
 * @param from The table as the history knows it.
 * @param to The table as it should be.
 * @returns A name for each thing.
 */
export function undeclaredTraits(
  live: LiveDefinition,
  from: TableIR,
  to: TableIR,
): string[] {
  const declared: Trait[] = [from, to].flatMap((table) => [
    ...traitsOfTable(createSqliteTable(table)),
    uniqueTrait(table.primaryKey),
    ...table.indexes.flatMap((index) => [
      ...(index.unique ? [uniqueTrait(index.columns)] : []),
      ...traitsOfIndex(index.name, renderCreateIndex(table.name, index, "sqlite")),
    ]),
  ]);
  const known: Set<string> = new Set(declared.flatMap(({ keys }) => keys));
  const traits: Trait[] = [
    ...traitsOfTable(live.sql),
    ...live.indexes.flatMap(({ name, sql }) => traitsOfIndex(name, sql)),
  ];
  return [
    ...new Set(
      traits
        .filter(({ keys }) => !keys.some((key) => known.has(key)))
        .map(({ label }) => label),
    ),
  ];
}

/** Whether the rows of a table have a rowid. */
export function hasRowid(sql: string): boolean {
  return !traitsOfTable(sql).some(({ label }) => label === "WITHOUT ROWID");
}
