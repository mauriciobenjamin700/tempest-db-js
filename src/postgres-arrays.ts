/**
 * The text form of a PostgreSQL array: `{1,NULL,"a \"b\""}`.
 *
 * Only used with postgres.js 3, whose own reader does not know what `NULL` is and
 * hands it to the reader of the element: a text array gets the word `"NULL"`, a
 * numeric one `NaN`, a boolean one `false`.
 */

/** Turns the text of one element into its value. */
type ElementParser = (text: string) => unknown;

/** Turns one element into the text the server reads. */
type ElementSerializer = (value: unknown) => unknown;

/** One level of an array, and where it ends in the text. */
interface Level {
  readonly items: unknown[];
  readonly end: number;
}

/** Read a quoted element that starts at `start`, up to its closing quote. */
function readQuoted(text: string, start: number): { value: string; end: number } {
  let value = "";
  let at = start + 1;
  while (at < text.length && text[at] !== '"') {
    if (text[at] === "\\") at += 1;
    value += text[at] ?? "";
    at += 1;
  }
  return { value, end: at + 1 };
}

/** Read the level whose opening brace is at `start`. */
function readLevel(text: string, start: number, parse: ElementParser): Level {
  const items: unknown[] = [];
  let at = start + 1;
  while (at < text.length && text[at] !== "}") {
    if (text[at] === ",") {
      at += 1;
    } else if (text[at] === "{") {
      const inner = readLevel(text, at, parse);
      items.push(inner.items);
      at = inner.end;
    } else if (text[at] === '"') {
      const { value, end } = readQuoted(text, at);
      items.push(parse(value));
      at = end;
    } else {
      let end = at;
      while (end < text.length && text[end] !== "," && text[end] !== "}") end += 1;
      const value = text.slice(at, end);
      items.push(value === "NULL" ? null : parse(value));
      at = end;
    }
  }
  return { items, end: at + 1 };
}

/**
 * Parse what the server prints for an array.
 *
 * @param text The array, possibly after its bounds (`[0:1]={…}`).
 * @param parse Reads one element. An unquoted `NULL` is `null` without it.
 * @returns The elements, nested as deep as the array.
 */
export function parseArray(text: string, parse: ElementParser): unknown[] {
  return readLevel(text, text.indexOf("{"), parse).items;
}

/**
 * Print an array the way the server reads one.
 *
 * @param items The elements, nested as deep as the array.
 * @param serialize Prints one element.
 * @returns The text to bind.
 * @throws TypeError When an element is `undefined`, which is not a value.
 */
export function formatArray(
  items: readonly unknown[],
  serialize: ElementSerializer,
): string {
  const parts = items.map((item) => {
    if (item === null) return "NULL";
    if (item === undefined) {
      throw new TypeError("An array element cannot be undefined; use null.");
    }
    if (Array.isArray(item)) return formatArray(item, serialize);
    return `"${String(serialize(item)).replace(/[\\"]/g, "\\$&")}"`;
  });
  return `{${parts.join(",")}}`;
}
