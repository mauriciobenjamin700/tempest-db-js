/**
 * tempest-db-js — Phase 7: typed repository + pagination.
 *
 * `BaseRepository<Model>` mirrors the `tempest-fastapi-sdk` repository: a thin,
 * fully-typed CRUD + pagination layer over a model and an async session. The
 * 404-convention is honored — `getById` throws when absent, collection methods
 * return `[]` (never a "not found" error for an empty list).
 */

import { columnsWritten, definedOnly, inBatches } from "./batches.js";
import { KeyReader } from "./conflict-keys.js";
import {
  EXACT_PREFIX,
  afterCursor,
  decodeCursor,
  encodeCursor,
  needsExactText,
  serverTimeOf,
  withServerTime,
} from "./cursor.js";
import type { AsyncSession } from "./engine.js";
import { canonicalText, keyText } from "./fingerprint.js";
import {
  type Column,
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
  del,
  insert,
  not,
  or,
  primaryKeyFilter,
  primaryKeysOf,
  select,
  sql,
  update,
} from "./index.js";
import { parseIntegrityError } from "./integrity.js";
import { type RepositorySignal, emitSignal, hasHandlers } from "./signals.js";
import {
  type UpsertPlan,
  UpsertResult,
  conflictPatch,
  planUpsert,
} from "./upsert-plan.js";
import { changedAfter, readWatermark } from "./watermark.js";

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
   * What a client persists as its next `since`, read **before** the first page of
   * the pull — not the newest `updatedAt` it saw. Every page of one pull carries the
   * same value, so a row committed while the client was paging surfaces on the
   * following pull instead of falling into the gap between the two.
   *
   * On PostgreSQL it goes no further than the start of the oldest open transaction,
   * whose rows carry that instant and are not visible yet. The rows between the two
   * come back on the next pull too, so apply them as an upsert. On the other
   * databases it is this process's clock, and a transaction of another process that
   * is open during the pull may commit rows older than it.
   */
  readonly serverTime: Date;
}

/** Options for {@link BaseRepository.bulkUpsert}. */
export interface BulkUpsertOptions<Row> {
  /** The columns forming the conflict target (a unique constraint or index). */
  readonly conflictColumns: readonly (keyof Row & string)[];
  /**
   * Which columns to overwrite on conflict. Omitted, every column a row carries
   * except the conflict target is written.
   *
   * Naming a column narrows it further, per row: a row that does not carry the
   * column leaves the stored value alone. A column that **no** row carries is reset
   * to its default.
   */
  readonly update?: readonly (keyof Row & string)[];
}

/** Options for {@link BaseRepository.bulkInsertIgnore}. */
export interface BulkInsertIgnoreOptions<Row> {
  /** The columns forming the conflict target (a unique constraint or index). */
  readonly conflictColumns: readonly (keyof Row & string)[];
}

/** What an update wrote; see `BaseRepository.applyUpdate`. */
export interface UpdatedRows<Row> {
  /** How many rows were written. */
  readonly affected: number;
  /** The stored rows, when they were asked for or observed. */
  readonly rows: Row[];
}

/**
 * Read a page number or size, which often arrives from a query string.
 *
 * @param value What was asked for.
 * @param fallback The default, for a value that is absent or not a finite number.
 * @returns A whole number the database can take, 1 at least.
 */
function wholeNumber(value: number | undefined, fallback: number): number {
  const asked: number = Math.trunc(Number(value ?? fallback));
  if (!Number.isFinite(asked)) return fallback;
  return Math.min(Math.max(1, asked), Number.MAX_SAFE_INTEGER);
}

/**
 * Whether a refused write might go through with the rows in another order.
 *
 * @param error What the write failed with.
 * @returns True when the constraint compares the row with other rows.
 */
function dependsOnOrder(error: unknown): boolean {
  const violation = parseIntegrityError(error)?.violation;
  return violation !== undefined && violation !== "notNull" && violation !== "check";
}

/** Raised by single-record lookups (`getById`) when nothing matches (404). */
export class RecordNotFound extends Error {
  constructor(table: string, key: unknown) {
    super(`${table} not found for key ${canonicalText(key)}`);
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
    const row = await this.getByIdOrNull(id);
    if (row === null) {
      throw new RecordNotFound(this.model.tablename, primaryKeyFilter(this.model, id));
    }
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
    if (hasHandlers(this.model, "preSave")) {
      await this.fire("preSave", scoped as unknown as InferModel<C>, true);
    }
    const row = await this.session
      .execute(
        insert(this.model)
          .values(scoped as InferInsert<C>)
          .returning(),
      )
      .one();
    if (hasHandlers(this.model, "postSave")) await this.fire("postSave", row, true);
    return row;
  }

  /**
   * Insert many rows, returning the created rows.
   *
   * Signals fire per row, so a handler sees one row at a time whether it was
   * inserted alone or in a batch.
   *
   * A batch over the driver's parameter limit takes more than one statement, run
   * inside a transaction, so the call stores every row or none.
   *
   * @param data The rows to insert.
   * @returns The stored rows.
   */
  async createMany(data: readonly InferInsert<C>[]): Promise<InferModel<C>[]> {
    if (data.length === 0) return [];
    const scoped = this.scopeRows(data);
    if (hasHandlers(this.model, "preSave")) {
      for (const row of scoped) {
        await this.fire("preSave", row as unknown as InferModel<C>, true);
      }
    }
    const statements = inBatches(scoped, columnsWritten(scoped).length).map((part) =>
      insert(this.model).values(part).returning(),
    );
    const rows: InferModel<C>[] = [];
    const run = async (session: AsyncSession): Promise<void> => {
      for (const statement of statements) {
        for (const row of await session.execute(statement).all()) rows.push(row);
      }
    };
    await (statements.length > 1 ? this.session.transaction(run) : run(this.session));
    if (hasHandlers(this.model, "postSave")) {
      for (const row of rows) await this.fire("postSave", row, true);
    }
    return rows;
  }

  /**
   * Update rows matching `filters`; returns the number of rows affected.
   *
   * With a `preSave`/`postSave` handler registered, the matching rows are read
   * first so the handler can see them as they were — that extra `SELECT` is skipped
   * entirely when nothing is listening. `postSave` fires for the rows the update
   * wrote, whether or not they still match `filters` afterwards.
   *
   * @param filters Which rows to update.
   * @param set The columns to change.
   * @returns The number of rows affected.
   */
  async update(
    input: WhereArg<InferModel<C>>,
    set: Partial<InferModel<C>>,
  ): Promise<number> {
    return (await this.applyUpdate(input, set, false)).affected;
  }

  /**
   * Run an update with its signals, and hand back the stored rows when they are
   * needed: by a `postSave` handler, or by the caller.
   *
   * @param input Which rows to update.
   * @param set The columns to change.
   * @param wantRows Whether the caller reads `rows`.
   * @returns How many rows were written, and the rows themselves when they were
   *   asked for or observed.
   */
  protected async applyUpdate(
    input: WhereArg<InferModel<C>>,
    set: Partial<InferModel<C>>,
    wantRows: boolean,
  ): Promise<UpdatedRows<InferModel<C>>> {
    const filters = this.scopeFilters(input) as WhereArg<InferModel<C>>;
    const rereads: boolean = this.session.dialectName === "mysql";
    const observed: boolean = hasHandlers(this.model, "postSave");
    const listening: boolean = observed || hasHandlers(this.model, "preSave");
    const statement = update(this.model).set(set).where(filters);
    if (listening) this.session.assertRunnable(statement);
    const before = listening || (wantRows && rereads) ? await this.read(filters) : [];
    for (const row of before) {
      await this.fire("preSave", { ...row, ...definedOnly(set) }, false, row);
    }

    if (!observed && !wantRows) {
      return { affected: await this.session.execute(statement).rowsAffected(), rows: [] };
    }
    const previous = new Map<string, InferModel<C>>();
    for (const row of before) previous.set(this.keyAfter(row, set), row);
    let affected: number;
    let rows: InferModel<C>[];
    if (rereads) {
      affected = await this.session.execute(statement).rowsAffected();
      rows = await this.reread(before, set);
    } else {
      rows = await this.session.execute(statement.returning()).all();
      affected = rows.length;
    }
    if (observed) {
      for (const row of rows) {
        await this.fire("postSave", row, false, previous.get(keyText(this.model, row)));
      }
    }
    return { affected, rows };
  }

  /**
   * The key a row carries once a patch has been applied to it, as text.
   *
   * @param row The row before the update.
   * @param set The patch.
   * @returns The key's text.
   */
  private keyAfter(row: InferModel<C>, set: Partial<InferModel<C>>): string {
    return keyText(this.model, { ...row, ...definedOnly(set) });
  }

  /**
   * Read updated rows back by primary key, for a dialect without `RETURNING`.
   *
   * @param before The rows as they were.
   * @param set The patch that was applied; a key it changed to a literal is followed.
   * @returns The rows as stored now.
   */
  private async reread(
    before: readonly InferModel<C>[],
    set: Partial<InferModel<C>>,
  ): Promise<InferModel<C>[]> {
    const keys = before.map((row) =>
      primaryKeyFilter(this.model, { ...row, ...definedOnly(set) }),
    );
    const rows: InferModel<C>[] = [];
    for (const part of inBatches(keys, this.pks.length)) {
      for (const row of await this.read(this.anyKeyOf(part))) rows.push(row);
    }
    return rows;
  }

  /**
   * The filter matching any of these primary keys.
   *
   * @param keys The keys, each with every key column.
   * @returns An `IN` for a single-column key, an `OR` of whole keys otherwise.
   */
  private anyKeyOf(keys: readonly Record<string, unknown>[]): WhereArg<InferModel<C>> {
    const [pk, ...others] = this.pks as [string, ...string[]];
    if (others.length > 0) {
      return or<InferModel<C>>(...(keys as WhereInput<InferModel<C>>[]));
    }
    return { [pk]: { in: keys.map((key) => key[pk]) } } as WhereInput<InferModel<C>>;
  }

  /**
   * Read rows by a filter that already carries the repository's scope.
   *
   * @param filters The filter.
   * @returns The rows.
   */
  private async read(filters: WhereArg<InferModel<C>>): Promise<InferModel<C>[]> {
    return this.session.execute(select(this.model).where(filters)).all();
  }

  /**
   * Delete rows matching `filters`; returns the number of rows affected.
   *
   * `preDelete` and `postDelete` receive the row as it was **before** the delete —
   * the only chance to see it. Reading it for `preDelete` costs a `SELECT`, which is
   * skipped when no handler is registered. `postDelete` fires for the rows the
   * delete removed, which it returns itself (MySQL has no `RETURNING`: there it
   * fires for the rows read beforehand).
   *
   * @param filters Which rows to delete.
   * @returns The number of rows affected.
   */
  async delete(input: WhereArg<InferModel<C>>): Promise<number> {
    const filters = this.scopeFilters(input) as WhereArg<InferModel<C>>;
    const rereads: boolean = this.session.dialectName === "mysql";
    const observed: boolean = hasHandlers(this.model, "postDelete");
    const listening: boolean = hasHandlers(this.model, "preDelete");
    const statement = del(this.model).where(filters);
    if (listening) this.session.assertRunnable(statement);
    const doomed = listening || (observed && rereads) ? await this.read(filters) : [];
    for (const row of doomed) await this.fire("preDelete", row, false);
    if (observed && !rereads) {
      const gone = await this.session.execute(statement.returning()).all();
      for (const row of gone) await this.fire("postDelete", row, false);
      return gone.length;
    }
    const affected = await this.session.execute(statement).rowsAffected();
    for (const row of doomed) await this.fire("postDelete", row, false);
    return affected;
  }

  /**
   * Fire one signal for one row on this repository's model and session.
   *
   * @param signal Which signal.
   * @param row The row it is about.
   * @param isInsert Whether the write was an insert.
   * @param previous The row as it was, on an update.
   */
  private async fire(
    signal: RepositorySignal,
    row: InferModel<C>,
    isInsert: boolean,
    previous?: InferModel<C>,
  ): Promise<void> {
    await emitSignal(signal, {
      row,
      model: this.model,
      session: this.session,
      isInsert,
      ...(previous === undefined ? {} : { previous }),
    });
  }

  /**
   * A page of rows plus metadata. `total` counts all matching rows.
   *
   * The primary key completes the ordering, in the same direction: a database is
   * free to return rows that tie in a different order for each page, which shows one
   * of them twice and another never. It is left out when `orderBy` is a
   * `unique().notNull()` column, which cannot tie.
   *
   * @param filter Page, size, ordering and filters. `page` and `pageSize` are read
   *   as whole numbers from 1 up; one that is not a finite number takes its default.
   * @returns The page and pagination metadata.
   */
  async paginate(
    filter: PaginationFilter<InferModel<C>> = {},
  ): Promise<PaginationResult<InferModel<C>>> {
    const page = wholeNumber(filter.page, 1);
    const pageSize = wholeNumber(filter.pageSize, 20);
    const where = this.scopeFilters(filter.filters);

    let query = where ? select(this.model).where(where) : select(this.model);
    for (const key of this.orderKeys(filter.orderBy)) {
      query = query.orderBy(
        key as keyof InferModel<C> & string,
        filter.ascending === false ? "desc" : "asc",
      );
    }
    const offset = Math.min((page - 1) * pageSize, Number.MAX_SAFE_INTEGER);
    query = query.limit(pageSize).offset(offset);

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
    const limit = wholeNumber(filter.limit, 20);
    const ascending = filter.ascending === true;
    const columns = columnsOf(this.model);
    const keys = this.orderKeys(filter.orderBy);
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
   * The columns a page is ordered by, tie-break included.
   *
   * @param orderBy What the caller asked to sort by.
   * @returns The property names, most significant first.
   */
  private orderKeys(orderBy: CursorPaginationFilter<InferModel<C>>["orderBy"]): string[] {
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
   * Rows come back oldest change first, tie-broken by primary key, so a client can
   * resume mid-stream with the cursor. Persist the `serverTime` once the last page
   * has been applied. A row may come back on more than one pull, and is never left
   * out: apply the rows as an upsert.
   *
   * Soft-deleted rows are included on purpose: they are the tombstones that tell
   * the client to delete its local copy. Filtering them out would strand deleted
   * rows on the device forever.
   *
   * @param filter The watermark, cursor, page size and domain filters.
   * @returns The page, plus the `serverTime` to persist as the next watermark.
   * @throws Error When the model has no `updatedAt` column (see `withTimestamps`).
   * @throws InvalidCursor When the cursor is not one this method produced.
   */
  async changesSince(
    filter: ChangesSinceFilter<InferModel<C>> = {},
  ): Promise<ChangesPage<InferModel<C>>> {
    this.requireColumn("updatedAt", "changesSince");
    const serverTime =
      (filter.cursor ? serverTimeOf(filter.cursor) : null) ??
      (await readWatermark(this.session));
    const clauses: WhereArg<InferModel<C>>[] = [];
    if (filter.filters) clauses.push(filter.filters);
    if (filter.since) {
      clauses.push(changedAfter("updatedAt", filter.since, this.session.dialectName));
    }
    const page = await this.cursorPaginate({
      cursor: filter.cursor ?? null,
      limit: wholeNumber(filter.limit, 50),
      orderBy: "updatedAt" as keyof InferModel<C> & string,
      ascending: true,
      ...(clauses.length > 0 ? { filters: and<InferModel<C>>(...clauses) } : {}),
    });
    const { nextCursor } = page;
    return {
      items: page.items,
      nextCursor: nextCursor === null ? null : withServerTime(nextCursor, serverTime),
      serverTime,
    };
  }

  /**
   * Insert many rows, overwriting the ones that conflict.
   *
   * The result is the one of writing the rows one by one, in the order given: when a
   * key comes more than once, the last row wins, column by column. Two keys are the
   * same when the database stores the same value for both.
   *
   * A row overwrites only the columns it carries: a stored value is never replaced
   * because **another** row of the batch names its column. Rows that carry the same
   * columns share a statement, a repeated key starts a new one, and a batch is split
   * further where the driver's parameter limit requires it. More than one statement
   * runs inside a transaction, so the call stores everything or nothing.
   *
   * A key that only the database can work out (a SQL expression, or a default such as
   * `now()`) may equal any other, so its column does not count when rows are told
   * apart. Give the value to keep such a batch in few statements.
   *
   * A scoped repository stamps its scope on every row and only overwrites rows
   * inside it: a conflict with a row of another scope leaves that row alone, and it
   * is absent from the result.
   *
   * @param rows The rows to write.
   * @param options The conflict target, and optionally which columns to overwrite.
   * @returns One stored row per row given, in the same order, as it is once the whole
   *   batch is written. A row with nothing to overwrite comes back as it was stored.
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
    const written = this.scopeRows(rows).map((row) => definedOnly(row));
    const keys = new KeyReader(this.model, options.conflictColumns);
    const plan = planUpsert(written, keys);
    const steps = this.upsertSteps(plan, options);
    const [only, ...others] = steps;
    if (only && others.length === 0) return this.session.execute(only.statement).all();
    const run =
      (all: typeof steps) =>
      async (session: AsyncSession): Promise<InferModel<C>[]> => {
        const result = new UpsertResult<InferModel<C>>(written.length, keys);
        for (const { part, statement } of all) {
          result.take(part, await session.execute(statement).all());
        }
        return result.rows(this.model, plan.repeats ? options.conflictColumns : null);
      };
    if (!plan.reordered) return this.session.transaction(run(steps));
    try {
      return await (this.session.inTransaction
        ? this.session.beginNested(run(steps))
        : this.session.transaction(run(steps)));
    } catch (error) {
      if (!dependsOnOrder(error)) throw error;
      const inOrder = planUpsert(written, keys, true);
      return this.session.transaction(run(this.upsertSteps(inOrder, options)));
    }
  }

  /**
   * The statements of a planned batch of upserts.
   *
   * @param plan The plan.
   * @param options The conflict target, and the columns the caller named.
   * @returns Each statement, with the rows it writes.
   */
  private upsertSteps(
    plan: UpsertPlan<InferInsert<C>>,
    { conflictColumns, update: named }: BulkUpsertOptions<InferModel<C>>,
  ) {
    const scope = this.scopeFilters();
    const carried = new Set(plan.parts.flatMap(({ columns }) => columns));
    return plan.parts.flatMap(({ columns, rows, places }) => {
      const patch = conflictPatch(columns, carried, conflictColumns, named);
      const chunks = inBatches(rows, columns.length);
      const chunkPlaces = inBatches(places, columns.length);
      return chunks.map((chunk, index) => ({
        part: { columns, rows: chunk, places: chunkPlaces[index] as readonly number[] },
        statement: insert(this.model)
          .values(chunk)
          .onConflictDoUpdate(
            conflictColumns,
            patch as Partial<InferModel<C>>,
            scope ? { updateWhere: scope } : undefined,
          )
          .returning(),
      }));
    });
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
    const [head, ...rest] = inBatches(scoped, columnsWritten(scoped).length);
    const write = (
      session: AsyncSession,
      chunk: readonly InferInsert<C>[],
    ): Promise<number> =>
      session
        .execute(
          insert(this.model).values(chunk).onConflictDoNothing(options.conflictColumns),
        )
        .rowsAffected();
    if (!head) return 0;
    if (rest.length === 0) return write(this.session, head);
    return this.session.transaction(async (tx) => {
      let inserted = 0;
      for (const chunk of [head, ...rest]) inserted += await write(tx, chunk);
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
   * Delete many rows by primary key.
   *
   * One statement, or one per part when the list is over the driver's parameter
   * limit. The parts run inside a transaction: every key is gone, or none.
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
    const filters = inBatches(values, 1).map(
      (part) => ({ [pk]: { in: part } }) as WhereArg<InferModel<C>>,
    );
    const [only, ...others] = filters;
    if (only && others.length === 0) return this.delete(only);
    return this.session.transaction(async () => {
      let deleted = 0;
      for (const filter of filters) deleted += await this.delete(filter);
      return deleted;
    });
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
