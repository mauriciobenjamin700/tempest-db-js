/**
 * tempest-db-js — Phase 7: typed repository + pagination.
 *
 * `BaseRepository<Model>` mirrors the `tempest-fastapi-sdk` repository: a thin,
 * fully-typed CRUD + pagination layer over a model and an async session. The
 * 404-convention is honored — `getById` throws when absent, collection methods
 * return `[]` (never a "not found" error for an empty list).
 */

import type { AsyncSession } from "./engine.js";
import {
  type Column,
  type Dialect,
  type Expression,
  type InferInsert,
  type InferModel,
  type ModelClass,
  type WhereArg,
  type WhereInput,
  and,
  cast,
  columnsOf,
  count as countRows,
  decodeColumnValue,
  del,
  encodeColumnValue,
  insert,
  not,
  or,
  primaryKeyFilter,
  primaryKeysOf,
  select,
  sql,
  update,
  val,
} from "./index.js";
import { type RepositorySignal, emitSignal, hasHandlers } from "./signals.js";

/** Pagination request — 1-indexed page. */
export interface PaginationFilter<Row> {
  readonly page?: number;
  readonly pageSize?: number;
  readonly orderBy?: keyof Row & string;
  readonly ascending?: boolean;
  readonly filters?: WhereArg<Row>;
}

/** A page of results plus metadata (mirrors `BasePaginationSchema`). */
export interface PaginationResult<Row> {
  readonly items: Row[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly pages: number;
}

/**
 * Cursor-pagination request.
 *
 * Cursor paging trades random access for two things offset paging cannot give on a
 * large table: no `COUNT(*)`, and a page boundary that does not shift when rows are
 * inserted while the user is reading.
 *
 * @typeParam Row - the row type being paginated.
 */
export interface CursorPaginationFilter<Row> {
  /** Opaque cursor from the previous page. Absent/`null` asks for the first page. */
  readonly cursor?: string | null;
  /** Maximum rows to return (default 20). */
  readonly limit?: number;
  /**
   * Column to sort by, or several, most significant first. Defaults to the primary
   * key. They all sort in the direction `ascending` gives.
   */
  readonly orderBy?: (keyof Row & string) | readonly (keyof Row & string)[];
  /** Sort ascending. Defaults to `false`, so the newest rows come first. */
  readonly ascending?: boolean;
  /** Domain filters, applied to every page. */
  readonly filters?: WhereArg<Row>;
}

/** One cursor-paginated page. */
export interface CursorPage<Row> {
  /** The rows of this page. */
  readonly items: Row[];
  /** Cursor for the next page, or `null` when this was the last one. */
  readonly nextCursor: string | null;
}

/** Raised when a cursor is not one this repository produced. */
export class InvalidCursor extends Error {
  constructor(reason: string) {
    super(`Invalid pagination cursor: ${reason}`);
    this.name = "InvalidCursor";
  }
}

/** Payload carried inside a cursor: the ordering keys of the last row seen. */
interface CursorPayload {
  readonly v: 1;
  readonly k: Record<string, unknown>;
}

/** Prefix of the result aliases carrying an instant as the database spells it. */
const EXACT_PREFIX = "__cursor_";

/** The instants PostgreSQL sorts before and after every other one. */
const INFINITE: RegExp = /^-?infinity$/;

/**
 * Whether a cursor has to carry this column as the database's own text.
 *
 * PostgreSQL stores microseconds and `now()` fills them in, while a `Date` holds
 * milliseconds: a boundary that went through a `Date` lands before or after its own
 * row, and the walk repeats that page or skips the rest of the tie. The other
 * dialects write what a `Date` can hold.
 *
 * @param column The ordering column.
 * @param dialect The database being read.
 * @returns True for a PostgreSQL instant.
 */
function needsExactText(column: Column<unknown>, dialect: Dialect): boolean {
  const { kind } = column.type;
  return dialect === "postgresql" && (kind === "timestamp" || kind === "datetime");
}

/**
 * Encode the ordering-key values of a row into an opaque cursor.
 *
 * JSON writes `Infinity` and `NaN` as `null`, which here means a null column, so they
 * travel by name.
 *
 * @param columns The model's columns, for per-column encoding.
 * @param keys The ordering keys this page is using.
 * @param row The last row of the page, with the exact text of the keys that need it.
 * @returns The cursor.
 */
function encodeCursor(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  row: Record<string, unknown>,
): string {
  const k: Record<string, unknown> = {};
  for (const key of keys) {
    const exact = row[`${EXACT_PREFIX}${key}`];
    const value =
      exact === undefined
        ? encodeColumnValue(columns[key] as Column<unknown>, row[key])
        : exact;
    k[key] = typeof value === "number" && !Number.isFinite(value) ? String(value) : value;
  }
  const payload: CursorPayload = { v: 1, k };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Read one key of a cursor back into its column's type.
 *
 * @param key The property name, for the error.
 * @param column The ordering column.
 * @param raw What the cursor carries.
 * @returns The value.
 * @throws InvalidCursor When the value is not one the column can hold.
 */
function decodeKey(key: string, column: Column<unknown>, raw: unknown): unknown {
  const reason = `${JSON.stringify(key)} is not a value of its column`;
  const structured =
    column.codec !== null || column.type.kind === "json" || column.type.kind === "array";
  if (raw !== null && typeof raw === "object" && !structured) {
    throw new InvalidCursor(reason);
  }
  let value: unknown;
  try {
    value = decodeColumnValue(column, raw);
  } catch {
    throw new InvalidCursor(reason);
  }
  if (value instanceof Date && Number.isNaN(value.getTime())) {
    throw new InvalidCursor(reason);
  }
  return value;
}

/**
 * Read a cursor back into native key values.
 *
 * @param columns The model's columns, for per-column decoding.
 * @param keys The ordering keys this page is using.
 * @param cursor The opaque cursor.
 * @param dialect The database being read.
 * @returns The key values, coerced to their column types. An instant that needs its
 *   exact text comes back as an expression casting that text in the database.
 * @throws InvalidCursor When the cursor is malformed, of another version, or was
 *   produced for a different ordering.
 */
function decodeCursor(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  cursor: string,
  dialect: Dialect,
): Record<string, unknown> {
  let payload: CursorPayload;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursor("not a cursor this repository produced");
  }
  if (payload === null || typeof payload !== "object" || payload.v !== 1) {
    throw new InvalidCursor("unknown cursor version");
  }
  if (payload.k === null || typeof payload.k !== "object") {
    throw new InvalidCursor("it carries no ordering keys");
  }
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    if (!(key in payload.k)) {
      throw new InvalidCursor(
        `it does not carry ${JSON.stringify(key)} — the ordering changed between pages`,
      );
    }
    const column = columns[key] as Column<unknown>;
    const raw = payload.k[key];
    if (raw === null || !needsExactText(column, dialect)) {
      values[key] = decodeKey(key, column, raw);
      continue;
    }
    if (
      typeof raw !== "string" ||
      (Number.isNaN(Date.parse(raw)) && !INFINITE.test(raw))
    ) {
      throw new InvalidCursor(`${JSON.stringify(key)} is not an instant`);
    }
    values[key] = cast(
      cast(val(raw), "text"),
      column.type.meta?.withTimezone === true ? "timestamptz" : "timestamp",
    );
  }
  return values;
}

/**
 * The `where` fragment for "strictly after the row this cursor points at".
 *
 * Written as `a <= v AND (a < v OR rest)`, the same rows as the shorter
 * `a < v OR (a = v AND rest)`. The difference is the bound standing on its own: an
 * index on the ordering columns can seek to it, where the shorter form is a filter
 * over every row of the pages already read. A row-value comparison
 * (`(a, b) < (v, w)`) would do too, but SQLite's support for it varies by version.
 *
 * No comparison is true for a null, so a column that accepts one needs the nulls
 * placed by hand: PostgreSQL sorts them above every value, the other databases
 * below. A `notNull` column keeps the plain form.
 *
 * @param columns The model's columns.
 * @param keys The ordering keys, most significant first.
 * @param values The key values of the last row of the previous page.
 * @param ascending Whether the page is ordered ascending.
 * @param dialect The database being read.
 * @returns A condition selecting rows strictly after that one.
 */
function afterCursor<Row>(
  columns: Record<string, Column<unknown>>,
  keys: readonly string[],
  values: Record<string, unknown>,
  ascending: boolean,
  dialect: Dialect,
): WhereArg<Row> {
  const [strictly, orEqual] = ascending ? ["gt", "gte"] : ["lt", "lte"];
  const nullsLast: boolean = (dialect === "postgresql") === ascending;
  const on = (key: string, condition: Record<string, unknown>): WhereInput<Row> =>
    ({ [key]: condition }) as WhereInput<Row>;
  const build = (index: number): WhereArg<Row> => {
    const key = keys[index] as string;
    const value = values[key];
    const rest = index === keys.length - 1 ? null : build(index + 1);
    if (value === null || value === undefined) {
      const beyond = nullsLast ? on(key, { in: [] }) : on(key, { isNull: false });
      return rest ? or<Row>(beyond, and<Row>(on(key, { isNull: true }), rest)) : beyond;
    }
    const { notNull, primaryKey } = (columns[key] as Column<unknown>).flags;
    const nullsFollow: boolean = nullsLast && !notNull && !primaryKey;
    const orNull = (condition: WhereInput<Row>): WhereArg<Row> =>
      nullsFollow ? or<Row>(condition, on(key, { isNull: true })) : condition;
    const beyond = orNull(on(key, { [strictly as string]: value }));
    if (!rest) return beyond;
    return and<Row>(
      orNull(on(key, { [orEqual as string]: value })),
      or<Row>(beyond, rest),
    );
  };
  return build(0);
}

/** Request for {@link BaseRepository.changesSince}. */
export interface ChangesSinceFilter<Row> {
  /**
   * The client's high-water mark. Rows changed **strictly after** it are
   * returned; `null` (or absent) asks for everything, which is the first sync.
   */
  readonly since?: Date | null;
  /** Cursor from the previous page of this same pull. */
  readonly cursor?: string | null;
  /** Maximum rows per page (default 50). */
  readonly limit?: number;
  /** Domain filters, applied to every page. */
  readonly filters?: WhereArg<Row>;
}

/** One page of changes, plus the watermark to persist for the next pull. */
export interface ChangesPage<Row> extends CursorPage<Row> {
  /**
   * The server's clock, read **before** the query ran.
   *
   * This is what a client persists as its next `since` — not the newest
   * `updatedAt` it saw. A row committed while this page was being built carries
   * a later timestamp, so it surfaces on the following pull instead of falling
   * into the gap between the two.
   */
  readonly serverTime: Date;
}

/** Options for {@link BaseRepository.bulkUpsert}. */
export interface BulkUpsertOptions<Row> {
  /** The columns forming the conflict target (a unique constraint or index). */
  readonly conflictColumns: readonly (keyof Row & string)[];
  /**
   * Which columns to overwrite on conflict. Omitted, every column present in the
   * incoming rows except the conflict target is written.
   */
  readonly update?: readonly (keyof Row & string)[];
}

/** Options for {@link BaseRepository.bulkInsertIgnore}. */
export interface BulkInsertIgnoreOptions<Row> {
  /** The columns forming the conflict target (a unique constraint or index). */
  readonly conflictColumns: readonly (keyof Row & string)[];
}

/**
 * Most parameters one statement may bind.
 *
 * SQLite's default since 3.32, and below PostgreSQL's 65535, so one number is safe
 * on both.
 */
const MAX_BOUND_PARAMETERS = 32_766;

/**
 * Every column named by at least one row of a batch.
 *
 * @param rows The rows being written.
 * @returns The property names, in the order they first appear.
 */
function columnsWritten(rows: readonly object[]): string[] {
  return [...new Set(rows.flatMap((row) => Object.keys(row)))];
}

/** Raised by single-record lookups (`getById`) when nothing matches (404). */
export class RecordNotFound extends Error {
  constructor(table: string, key: unknown) {
    super(`${table} not found for key ${JSON.stringify(key)}`);
    this.name = "RecordNotFound";
  }
}

/**
 * A fully-typed CRUD + pagination repository over a model and an async session.
 *
 * @typeParam C - the model class.
 */
export class BaseRepository<C extends ModelClass> {
  private readonly pks: string[];

  constructor(
    protected readonly model: C,
    protected readonly session: AsyncSession,
  ) {
    this.pks = primaryKeysOf(model);
  }

  /**
   * Narrow every read this repository performs.
   *
   * The extension point a scoped repository overrides: returning a filter that
   * always carries the scope's predicate is what makes it impossible for one
   * query site to forget it. The base implementation adds nothing.
   *
   * @param filters The caller's filters.
   * @returns The filters actually sent to the database.
   */
  protected scopeFilters(
    filters?: WhereArg<InferModel<C>>,
  ): WhereArg<InferModel<C>> | undefined {
    return filters;
  }

  /**
   * Stamp every row this repository writes.
   *
   * The write-side counterpart of {@link scopeFilters}. The base implementation
   * writes the row unchanged.
   *
   * @param data The row being written.
   * @returns The row actually written.
   */
  protected scopeWrite<T extends Record<string, unknown>>(data: T): T {
    return data;
  }

  /** All rows matching `filters` (or everything). Empty list when none match. */
  async list(input?: WhereArg<InferModel<C>>): Promise<InferModel<C>[]> {
    const filters = this.scopeFilters(input);
    const query = filters ? select(this.model).where(filters) : select(this.model);
    return this.session.execute(query).all();
  }

  /** The first row matching `filters`, or `null`. */
  async first(input?: WhereArg<InferModel<C>>): Promise<InferModel<C> | null> {
    const filters = this.scopeFilters(input);
    const query = filters ? select(this.model).where(filters) : select(this.model);
    return this.session.execute(query.limit(1)).first();
  }

  /**
   * A single row by primary key, or `null`.
   *
   * @param id The key — a bare value for a single-column key, an object
   *   (`{ orderId, lineNumber }`) for a composite one.
   * @returns The row, or `null` when nothing matches.
   * @throws Error When a scalar is given for a composite key, or the key is
   *   incomplete.
   */
  async getByIdOrNull(id: unknown): Promise<InferModel<C> | null> {
    const filter = this.scopeFilters(
      primaryKeyFilter(this.model, id) as WhereArg<InferModel<C>>,
    ) as WhereArg<InferModel<C>>;
    return this.session.execute(select(this.model).where(filter)).first();
  }

  /**
   * A single row by primary key; throws `RecordNotFound` when absent.
   *
   * @param id The key — see {@link getByIdOrNull}.
   * @returns The row.
   * @throws RecordNotFound When no row carries that key.
   */
  async getById(id: unknown): Promise<InferModel<C>> {
    const filter = this.scopeFilters(
      primaryKeyFilter(this.model, id) as WhereArg<InferModel<C>>,
    ) as WhereArg<InferModel<C>>;
    const row = await this.session.execute(select(this.model).where(filter)).first();
    if (row === null) throw new RecordNotFound(this.model.tablename, filter);
    return row;
  }

  /** Whether any row matches `filters`. */
  async exists(filters: WhereArg<InferModel<C>>): Promise<boolean> {
    return (await this.first(filters)) !== null;
  }

  /**
   * How many rows match `filters` (or the whole table).
   *
   * Counted by the database (`COUNT(*)`), so the cost in this process does not grow
   * with the table.
   *
   * @param input Which rows to count.
   * @returns The number of rows.
   */
  async count(input?: WhereArg<InferModel<C>>): Promise<number> {
    const filters = this.scopeFilters(input);
    const query = filters ? select(this.model).where(filters) : select(this.model);
    const { total } = await this.session
      .execute(query.aggregate([], { total: countRows() }))
      .one();
    return total;
  }

  /**
   * Insert one row, returning the created row.
   *
   * Fires `preSave` (which can veto by throwing) and then `postSave`.
   *
   * @param data The row to insert.
   * @returns The stored row.
   */
  async create(data: InferInsert<C>): Promise<InferModel<C>> {
    const scoped = this.scopeWrite(data as unknown as Record<string, unknown>);
    await this.fire("preSave", scoped as unknown as InferModel<C>, true);
    const row = await this.session
      .execute(
        insert(this.model)
          .values(scoped as InferInsert<C>)
          .returning(),
      )
      .one();
    await this.fire("postSave", row, true);
    return row;
  }

  /**
   * Insert many rows, returning the created rows.
   *
   * Signals fire per row, so a handler sees one row at a time whether it was
   * inserted alone or in a batch.
   *
   * @param data The rows to insert.
   * @returns The stored rows.
   */
  async createMany(data: readonly InferInsert<C>[]): Promise<InferModel<C>[]> {
    if (data.length === 0) return [];
    const scoped = this.scopeRows(data);
    for (const row of scoped) {
      await this.fire("preSave", row as unknown as InferModel<C>, true);
    }
    const rows = await this.session
      .execute(insert(this.model).values(scoped).returning())
      .all();
    for (const row of rows) await this.fire("postSave", row, true);
    return rows;
  }

  /**
   * Update rows matching `filters`; returns the number of rows affected.
   *
   * With a `preSave`/`postSave` handler registered, the matching rows are read
   * first so the handler can see them — that extra `SELECT` is skipped entirely
   * when nothing is listening.
   *
   * @param filters Which rows to update.
   * @param set The columns to change.
   * @returns The number of rows affected.
   */
  async update(
    input: WhereArg<InferModel<C>>,
    set: Partial<InferModel<C>>,
  ): Promise<number> {
    const filters = this.scopeFilters(input) as WhereArg<InferModel<C>>;
    const listening =
      hasHandlers(this.model, "preSave") || hasHandlers(this.model, "postSave");
    const before = listening ? await this.list(filters) : [];
    for (const row of before) await this.fire("preSave", { ...row, ...set }, false);
    const affected = await this.session
      .execute(update(this.model).set(set).where(filters))
      .rowsAffected();
    if (hasHandlers(this.model, "postSave")) {
      for (const row of await this.list(filters)) await this.fire("postSave", row, false);
    }
    return affected;
  }

  /**
   * Delete rows matching `filters`; returns the number of rows affected.
   *
   * `preDelete` and `postDelete` receive the row as it was **before** the delete —
   * the only chance to see it. Reading it costs a `SELECT`, which is skipped when
   * no handler is registered.
   *
   * @param filters Which rows to delete.
   * @returns The number of rows affected.
   */
  async delete(input: WhereArg<InferModel<C>>): Promise<number> {
    const filters = this.scopeFilters(input) as WhereArg<InferModel<C>>;
    const listening =
      hasHandlers(this.model, "preDelete") || hasHandlers(this.model, "postDelete");
    const doomed = listening ? await this.list(filters) : [];
    for (const row of doomed) await this.fire("preDelete", row, false);
    const affected = await this.session
      .execute(del(this.model).where(filters))
      .rowsAffected();
    for (const row of doomed) await this.fire("postDelete", row, false);
    return affected;
  }

  /**
   * Fire one signal for one row on this repository's model and session.
   *
   * @param signal Which signal.
   * @param row The row it is about.
   * @param isInsert Whether the write was an insert.
   */
  private async fire(
    signal: RepositorySignal,
    row: InferModel<C>,
    isInsert: boolean,
  ): Promise<void> {
    await emitSignal(signal, {
      row,
      model: this.model,
      session: this.session,
      isInsert,
    });
  }

  /**
   * A page of rows plus metadata. `total` counts all matching rows.
   *
   * @param filter Page, size, ordering and filters.
   * @returns The page and pagination metadata.
   */
  async paginate(
    filter: PaginationFilter<InferModel<C>> = {},
  ): Promise<PaginationResult<InferModel<C>>> {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.max(1, filter.pageSize ?? 20);
    const where = this.scopeFilters(filter.filters);

    let query = where ? select(this.model).where(where) : select(this.model);
    if (filter.orderBy) {
      query = query.orderBy(filter.orderBy, filter.ascending === false ? "desc" : "asc");
    }
    query = query.limit(pageSize).offset((page - 1) * pageSize);

    const items = await this.session.execute(query).all();
    const total = await this.count(where);
    return {
      items,
      total,
      page,
      pageSize,
      pages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  /**
   * A cursor-paginated page: the rows after `cursor`, plus the cursor for the
   * next page.
   *
   * No `COUNT(*)` runs, and the page boundary is stable under concurrent inserts —
   * the two reasons to reach for this instead of {@link paginate} on a large table.
   * The trade-off is losing random access: there is no "page 7".
   *
   * The primary key is appended as a tie-break, so rows sharing an `orderBy` value
   * cannot be skipped or repeated across pages. It is left out when the ordering
   * already names a `unique().notNull()` column, which breaks every tie by itself
   * and lets an index on just the ordering columns answer the page.
   *
   * @param filter Cursor, page size, ordering and filters.
   * @returns The page and the next cursor (`null` on the last page).
   * @throws InvalidCursor When the cursor is malformed or was built for a
   *   different ordering.
   */
  async cursorPaginate(
    filter: CursorPaginationFilter<InferModel<C>> = {},
  ): Promise<CursorPage<InferModel<C>>> {
    const limit = Math.max(1, Math.trunc(filter.limit ?? 20));
    const ascending = filter.ascending === true;
    const columns = columnsOf(this.model);
    const keys = this.cursorKeys(filter.orderBy);
    const dialect = this.session.dialectName;

    const parts: WhereArg<InferModel<C>>[] = [];
    const scoped = this.scopeFilters(filter.filters);
    if (scoped) parts.push(scoped);
    if (filter.cursor) {
      const values = decodeCursor(columns, keys, filter.cursor, dialect);
      parts.push(afterCursor(columns, keys, values, ascending, dialect));
    }

    let query = select(this.model);
    if (parts.length > 0) query = query.where(and<InferModel<C>>(...parts));
    for (const key of keys) {
      query = query.orderBy(
        key as keyof InferModel<C> & string,
        ascending ? "asc" : "desc",
      );
    }

    const exact: Record<string, Expression<unknown>> = {};
    for (const key of keys) {
      if (needsExactText(columns[key] as Column<unknown>, dialect)) {
        exact[`${EXACT_PREFIX}${key}`] = cast(key, "text");
      }
    }

    const rows: Record<string, unknown>[] = await this.session
      .execute(query.limit(limit + 1).compute(exact))
      .all();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last !== undefined
        ? encodeCursor(columns, keys, last)
        : null;
    for (const row of page) {
      for (const alias of Object.keys(exact)) Reflect.deleteProperty(row, alias);
    }
    return { items: page as InferModel<C>[], nextCursor };
  }

  /**
   * The columns a cursor page is ordered by, tie-break included.
   *
   * @param orderBy What the caller asked to sort by.
   * @returns The property names, most significant first.
   */
  private cursorKeys(
    orderBy: CursorPaginationFilter<InferModel<C>>["orderBy"],
  ): string[] {
    const columns = columnsOf(this.model);
    const asked: readonly string[] =
      orderBy === undefined ? [] : typeof orderBy === "string" ? [orderBy] : orderBy;
    const total = asked.some((name) => {
      const flags = columns[name]?.flags;
      return flags?.unique === true && flags.notNull;
    });
    return [...new Set(total ? asked : [...asked, ...this.pks])];
  }

  /**
   * Whether any **other** row matches `filters`.
   *
   * The uniqueness check for an update: "is this e-mail taken by somebody else?"
   * A plain `exists` would find the row being edited and report a false conflict.
   *
   * @param filters What to look for.
   * @param key The primary key to exclude — the row being updated.
   * @returns True when a different row matches.
   */
  async existsExcluding(
    filters: WhereArg<InferModel<C>>,
    key: unknown,
  ): Promise<boolean> {
    const excluded = primaryKeyFilter(this.model, key) as WhereArg<InferModel<C>>;
    const condition = and<InferModel<C>>(filters, not<InferModel<C>>(excluded));
    return (await this.first(condition)) !== null;
  }

  /**
   * The rows that changed since a high-water mark — the delta-sync read.
   *
   * Rows come back oldest change first, tie-broken by primary key, so a client
   * can advance its watermark monotonically and resume mid-stream with the
   * cursor. The filter is **strict** (`updatedAt > since`).
   *
   * Soft-deleted rows are included on purpose: they are the tombstones that tell
   * the client to delete its local copy. Filtering them out would strand deleted
   * rows on the device forever.
   *
   * @param filter The watermark, cursor, page size and domain filters.
   * @returns The page, plus the `serverTime` to persist as the next watermark.
   * @throws Error When the model has no `updatedAt` column (see `withTimestamps`).
   */
  async changesSince(
    filter: ChangesSinceFilter<InferModel<C>> = {},
  ): Promise<ChangesPage<InferModel<C>>> {
    this.requireColumn("updatedAt", "changesSince");
    const serverTime = new Date();
    const clauses: WhereArg<InferModel<C>>[] = [];
    if (filter.filters) clauses.push(filter.filters);
    if (filter.since) {
      clauses.push({ updatedAt: { gt: filter.since } } as unknown as WhereInput<
        InferModel<C>
      >);
    }
    const page = await this.cursorPaginate({
      cursor: filter.cursor ?? null,
      limit: filter.limit ?? 50,
      orderBy: "updatedAt" as keyof InferModel<C> & string,
      ascending: true,
      ...(clauses.length > 0 ? { filters: and<InferModel<C>>(...clauses) } : {}),
    });
    return { ...page, serverTime };
  }

  /**
   * Insert many rows, overwriting the ones that conflict — one statement.
   *
   * A scoped repository stamps its scope on every row and only overwrites rows
   * inside it: a conflict with a row of another scope leaves that row alone, and it
   * is absent from the result.
   *
   * @param rows The rows to write.
   * @param options The conflict target, and optionally which columns to overwrite.
   * @returns The stored rows.
   * @throws Error When no conflict column is given.
   */
  async bulkUpsert(
    rows: readonly InferInsert<C>[],
    options: BulkUpsertOptions<InferModel<C>>,
  ): Promise<InferModel<C>[]> {
    if (rows.length === 0) return [];
    if (options.conflictColumns.length === 0) {
      throw new Error("bulkUpsert needs at least one conflict column.");
    }
    const scoped = this.scopeRows(rows);
    const target = new Set<string>(options.conflictColumns);
    const columns: readonly string[] =
      options.update ?? columnsWritten(scoped).filter((name) => !target.has(name));
    const patch: Record<string, unknown> = {};
    for (const name of columns) patch[name] = sql.excluded(name);
    const scope = this.scopeFilters();
    return this.session
      .execute(
        insert(this.model)
          .values(scoped)
          .onConflictDoUpdate(
            options.conflictColumns,
            patch as Partial<InferModel<C>>,
            scope ? { updateWhere: scope } : undefined,
          )
          .returning(),
      )
      .all();
  }

  /**
   * Insert many rows, skipping the ones that conflict with a row already stored.
   *
   * The write of an importer or a webhook receiver, where seeing the same row twice
   * is expected and the first copy wins. Rows are stored in the order given, so a
   * generated sequence follows it.
   *
   * Split into statements small enough for the driver's limit on bound parameters.
   * More than one statement runs inside a transaction, so the call still stores
   * everything or nothing. No signal fires: which rows were skipped is only known
   * to the database.
   *
   * @param rows The rows to write.
   * @param options The conflict target.
   * @returns How many rows were actually inserted.
   * @throws Error When no conflict column is given.
   */
  async bulkInsertIgnore(
    rows: readonly InferInsert<C>[],
    options: BulkInsertIgnoreOptions<InferModel<C>>,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    if (options.conflictColumns.length === 0) {
      throw new Error("bulkInsertIgnore needs at least one conflict column.");
    }
    const scoped = this.scopeRows(rows);
    const perRow = Math.max(1, columnsWritten(scoped).length);
    const size = Math.max(1, Math.floor(MAX_BOUND_PARAMETERS / perRow));
    const write = (session: AsyncSession, chunk: InferInsert<C>[]): Promise<number> =>
      session
        .execute(
          insert(this.model).values(chunk).onConflictDoNothing(options.conflictColumns),
        )
        .rowsAffected();
    if (scoped.length <= size) return write(this.session, scoped);
    return this.session.transaction(async (tx) => {
      let inserted = 0;
      for (let start = 0; start < scoped.length; start += size) {
        inserted += await write(tx, scoped.slice(start, start + size));
      }
      return inserted;
    });
  }

  /**
   * Stamp the repository's scope on every row of a batch.
   *
   * @param rows The caller's rows.
   * @returns The rows actually written.
   */
  private scopeRows(rows: readonly InferInsert<C>[]): InferInsert<C>[] {
    return rows.map(
      (row) => this.scopeWrite(row as Record<string, unknown>) as InferInsert<C>,
    );
  }

  /**
   * Mark a row deleted without removing it (`deletedAt = now()`).
   *
   * @param key The primary key.
   * @returns The updated row.
   * @throws Error When the model has no `deletedAt` column (see `withSoftDelete`).
   * @throws RecordNotFound When no row carries that key.
   */
  async softDelete(key: unknown): Promise<InferModel<C>> {
    this.requireColumn("deletedAt", "softDelete");
    const filter = primaryKeyFilter(this.model, key) as WhereArg<InferModel<C>>;
    const affected = await this.update(filter, {
      deletedAt: sql.now(),
    } as unknown as Partial<InferModel<C>>);
    if (affected === 0) throw new RecordNotFound(this.model.tablename, filter);
    return this.getById(key);
  }

  /**
   * Bring a soft-deleted row back (`deletedAt = null`).
   *
   * @param key The primary key.
   * @returns The updated row.
   * @throws Error When the model has no `deletedAt` column.
   * @throws RecordNotFound When no row carries that key.
   */
  async restore(key: unknown): Promise<InferModel<C>> {
    this.requireColumn("deletedAt", "restore");
    const filter = primaryKeyFilter(this.model, key) as WhereArg<InferModel<C>>;
    const affected = await this.update(filter, {
      deletedAt: null,
    } as unknown as Partial<InferModel<C>>);
    if (affected === 0) throw new RecordNotFound(this.model.tablename, filter);
    return this.getById(key);
  }

  /**
   * Delete many rows by primary key, in one statement.
   *
   * @param keys The primary keys.
   * @returns The number of rows actually deleted (keys that matched nothing are
   *   not an error — deleting what is already gone is the desired end state).
   * @throws Error When the model has a composite primary key: `IN` over a tuple is
   *   not portable, and the caller should loop or build the condition explicitly.
   */
  async deleteBatch(keys: readonly unknown[]): Promise<number> {
    if (keys.length === 0) return 0;
    if (this.pks.length > 1) {
      throw new Error(
        `${this.model.tablename} has a composite primary key (${this.pks.join(", ")}); deleteBatch takes single-column keys only.`,
      );
    }
    const pk = this.pks[0] as string;
    const values = keys.map(
      (key) => (primaryKeyFilter(this.model, key) as Record<string, unknown>)[pk],
    );
    return this.delete({ [pk]: { in: values } } as WhereArg<InferModel<C>>);
  }

  /**
   * Fail loudly when a method needs a column the model does not declare.
   *
   * @param column The property name required.
   * @param method The method asking, for the message.
   * @throws Error When the column is absent.
   */
  private requireColumn(column: string, method: string): void {
    if (column in columnsOf(this.model)) return;
    throw new Error(
      `${this.model.tablename} has no "${column}" column, which ${method}() requires — add it with the matching mixin.`,
    );
  }
}
