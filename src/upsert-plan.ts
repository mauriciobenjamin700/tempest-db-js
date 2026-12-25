/**
 * tempest-db-js — splitting a batch of upserts into statements that leave the
 * database as writing the rows one by one, in the order given, would.
 *
 * One statement has one column list and one `DO UPDATE`, so rows that carry other
 * columns need another statement. And one statement writes a key only once: PostgreSQL
 * refuses a second time.
 */

import { ALONE, type KeyReader, OPEN } from "./conflict-keys.js";
import { fingerprint } from "./fingerprint.js";
import { type ModelClass, columnsOf, sql } from "./index.js";

/** Rows one statement can write, and where each one was in the batch. */
export interface UpsertPart<T> {
  /** The columns every row of the part carries, in the order of its first row. */
  readonly columns: readonly string[];
  readonly rows: readonly T[];
  readonly places: readonly number[];
}

/** A part that still takes rows. */
interface OpenPart<T> extends UpsertPart<T> {
  readonly rows: T[];
  readonly places: number[];
}

/** A batch, split. */
export interface UpsertPlan<T> {
  /** The parts, in the order they have to be written. */
  readonly parts: readonly UpsertPart<T>[];
  /** Whether some key comes more than once. */
  readonly repeats: boolean;
  /** Whether a part writes a row before another one that was given earlier. */
  readonly reordered: boolean;
}

/** Whether two lists of columns are the same one, in the same order. */
function sameColumns(columns: readonly string[], others: readonly string[]): boolean {
  if (columns.length !== others.length) return false;
  for (let index = 0; index < columns.length; index += 1) {
    if (columns[index] !== others[index]) return false;
  }
  return true;
}

/** Collects the parts of a batch, row by row. */
class UpsertPlanner<T extends object> implements UpsertPlan<T> {
  readonly parts: OpenPart<T>[] = [];
  repeats = false;
  reordered = false;
  private last: OpenPart<T> | undefined;
  /** The parts rows can still join, by the columns they carry. */
  private readonly open = new Map<string, OpenPart<T>>();
  /** The keys in those parts. */
  private readonly seen = new Set<unknown>();

  /**
   * Start a plan.
   *
   * @param inOrder Whether a row may only join the part of the row before it.
   */
  constructor(private readonly inOrder: boolean) {}

  /** Take the next row, whose key is `key`. */
  add(row: T, key: unknown, place: number): void {
    if (key !== ALONE) {
      if (this.seen.has(key)) {
        this.repeats = true;
        this.seen.clear();
        this.open.clear();
        this.last = undefined;
      }
      this.seen.add(key);
    }
    const columns: string[] = Object.keys(row);
    if (!this.last || !sameColumns(columns, this.last.columns)) {
      this.last = this.partOf(columns);
    }
    this.last.rows.push(row);
    this.last.places.push(place);
  }

  /** The part for rows with these columns, made when there is none to join. */
  private partOf(columns: readonly string[]): OpenPart<T> {
    const id: string = JSON.stringify([...columns].sort());
    const known = this.open.get(id);
    if (known) {
      if (known !== this.last) this.reordered = true;
      return known;
    }
    if (this.inOrder) this.open.clear();
    const part: OpenPart<T> = { columns, rows: [], places: [] };
    this.parts.push(part);
    this.open.set(id, part);
    return part;
  }
}

/**
 * Split a batch of upserts into parts, one statement each.
 *
 * Rows that carry the same columns share a part, whatever is between them: what one
 * row leaves in the database does not depend on a row with another key. When a key
 * comes again, everything before it is written first.
 *
 * It does depend on it through **another** constraint: a unique value that an earlier
 * row gives up, a foreign key to a row of the same batch. Nothing here can see that,
 * so a write that such a constraint refuses is planned again with `inOrder`.
 *
 * @param rows The rows, without properties set to `undefined`.
 * @param keys Reads the key of each one.
 * @param inOrder Whether to keep the order of the rows across parts too, at the cost
 *   of a statement each time the columns change.
 * @returns The plan.
 */
export function planUpsert<T extends object>(
  rows: readonly T[],
  keys: KeyReader,
  inOrder = false,
): UpsertPlan<T> {
  const plan = new UpsertPlanner<T>(inOrder);
  let place = 0;
  for (const row of rows) {
    const key = keys.of(row);
    if (key === OPEN) {
      keys.ignoreOpen(row);
      return planUpsert(rows, keys, inOrder);
    }
    plan.add(row, key, place);
    place += 1;
  }
  return plan;
}

/**
 * What a conflicting row takes over from the incoming one.
 *
 * @param columns The columns the rows of this statement carry.
 * @param carried The columns any row of the whole batch carries.
 * @param target The conflict target.
 * @param update The columns the caller named, if any.
 * @returns The patch. With nothing to overwrite it assigns the conflict column to
 *   itself: `DO UPDATE` needs an assignment, and `DO NOTHING` returns no row.
 */
export function conflictPatch(
  columns: readonly string[],
  carried: ReadonlySet<string>,
  target: readonly string[],
  update: readonly string[] | undefined,
): Record<string, unknown> {
  const names: readonly string[] = update
    ? update.filter((name) => columns.includes(name) || !carried.has(name))
    : columns.filter((name) => !target.includes(name));
  const patch: Record<string, unknown> = {};
  for (const name of names.length > 0 ? names : target.slice(0, 1)) {
    patch[name] = sql.excluded(name);
  }
  return patch;
}

/** Puts the stored rows of a split batch back in the order of the rows given. */
export class UpsertResult<Row extends object> {
  private readonly stored: (Row | undefined)[];
  /** Rows that pair with nothing given; they go last rather than get lost. */
  private readonly unpaired: Row[] = [];

  /**
   * Start with nothing written.
   *
   * @param count How many rows were given.
   * @param keys What the plan was made with.
   */
  constructor(
    count: number,
    private readonly keys: KeyReader,
  ) {
    this.stored = new Array<Row | undefined>(count).fill(undefined);
  }

  /**
   * Take what one statement returned.
   *
   * A database returns the rows of an insert in the order they were given. It leaves
   * out the ones a scope kept it from overwriting, and then the keys tell which.
   *
   * @param part What the statement wrote.
   * @param images The rows it returned.
   */
  take(part: UpsertPart<object>, images: readonly Row[]): void {
    const complete: boolean = images.length === part.rows.length;
    let next = 0;
    part.rows.forEach((row, index) => {
      const image = images[next];
      if (!image || !(complete || this.pairs(row, image))) return;
      this.stored[part.places[index] as number] = image;
      next += 1;
    });
    for (const image of images.slice(next)) this.unpaired.push(image);
  }

  /** Whether a stored row is what became of a given one. */
  private pairs(row: object, image: Row): boolean {
    const key = this.keys.of(row);
    return key === ALONE || Object.is(key, this.keys.of(image));
  }

  /**
   * The stored rows, in the order given.
   *
   * @param model The model class.
   * @param repeated The conflict target, when keys repeat in the batch: each row then
   *   comes back as the last one with its key left it.
   * @returns The rows. One that was not written is left out.
   */
  rows(model: ModelClass, repeated: readonly string[] | null): Row[] {
    const written = this.stored.filter((row): row is Row => row !== undefined);
    const rows: Row[] = repeated ? lastImages(model, repeated, written) : written;
    return rows.concat(this.unpaired);
  }
}

/** Replace each stored row by the last image of its key. */
function lastImages<Row extends object>(
  model: ModelClass,
  target: readonly string[],
  written: readonly Row[],
): Row[] {
  const columns = Object.entries(columnsOf(model)).filter(([name]) =>
    target.includes(name),
  );
  const texts: (string | null)[] = written.map((row) => {
    const values = row as Record<string, unknown>;
    if (columns.some(([name]) => values[name] === null)) return null;
    return columns.map(([name, column]) => fingerprint(column, values[name])).join("&");
  });
  const last = new Map<string | null, Row>();
  written.forEach((row, index) => {
    last.set(texts[index] as string | null, row);
  });
  return written.map((row, index) => {
    const text = texts[index] as string | null;
    const image = text === null ? row : (last.get(text) as Row);
    return image === row ? row : { ...image };
  });
}
