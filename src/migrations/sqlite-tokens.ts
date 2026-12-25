/**
 * tempest-db-js — the words of a SQLite statement, without its grammar.
 *
 * Enough to find a clause and the names around it: which text is a word and which is
 * inside quotes, and how deep in parentheses it is.
 */

import { skipOpaque } from "./sql-text.js";

/** One word, name, string or sign of a statement. */
export interface Token {
  /** The text as it was written. */
  readonly text: string;
  /** The word in upper case, or `null` for a quoted name, a string or a sign. */
  readonly word: string | null;
  /** How many parentheses are open around it. */
  readonly depth: number;
  readonly start: number;
  readonly end: number;
}

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;

/** Break a statement into tokens, leaving out comments and blank space. */
export function tokenize(sql: string): Token[] {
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
export function unquote(text: string): string {
  const quote: string = text[0] ?? "";
  if (quote === "[") return text.slice(1, -1);
  if (quote !== '"' && quote !== "`" && quote !== "'") return text;
  return text.slice(1, -1).replaceAll(quote + quote, quote);
}

/** A name as SQLite compares it. */
export const folded = (text: string): string => unquote(text).toLowerCase();

/** The part of a statement some tokens come from, on one line. */
export function source(sql: string, tokens: readonly Token[]): string {
  const [first, last] = [tokens[0], tokens.at(-1)];
  return first && last ? sql.slice(first.start, last.end).replace(/\s+/g, " ") : "";
}

/** The tokens of the parenthesis that opens at a position, both signs included. */
export function group(tokens: readonly Token[], open: number): Token[] {
  const depth: number = tokens[open]?.depth ?? 0;
  const close: number = tokens.findIndex(
    (token, at) => at > open && token.depth === depth && token.text === ")",
  );
  return tokens.slice(open, close < 0 ? undefined : close + 1);
}

/** The names inside a parenthesis, separated by commas. */
export function namesIn(parenthesis: readonly Token[]): string[] {
  const depth: number = (parenthesis[0]?.depth ?? 0) + 1;
  return parenthesis
    .filter(
      (token, at) =>
        token.depth === depth &&
        (parenthesis[at - 1]?.text === "(" || parenthesis[at - 1]?.text === ","),
    )
    .map((token) => unquote(token.text));
}

/** The columns a `CREATE INDEX` is over; an expression is named by its first word. */
export function indexedColumns(sql: string): string[] {
  const tokens: Token[] = tokenize(sql);
  return namesIn(
    group(
      tokens,
      tokens.findIndex((token) => token.text === "("),
    ),
  );
}
