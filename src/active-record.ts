/**
 * tempest-db-js — opt-in active-record layer.
 *
 * The library's default return shape is a plain inferred object (a locked design
 * decision — see the roadmap). This module adds an **opt-in** wrapper for code
 * that prefers instance methods: `ActiveRecord` holds the plain row on `.data`
 * and exposes `save` / `update` / `delete` / `reload` over an async session. It
 * never replaces the default plain-object return — you reach for it explicitly.
 */

import { definedOnly } from "./batches.js";
import type { AsyncSession } from "./engine.js";
import { canonicalText, fingerprint } from "./fingerprint.js";
import {
  type InferInsert,
  type InferModel,
  type ModelClass,
  columnsOf,
  primaryKeyFilter,
  primaryKeysOf,
  sql,
} from "./index.js";
import { insert } from "./mutations.js";
import { del, update } from "./mutations.js";
import { type WhereInput, select } from "./query.js";

/**
 * An opt-in active-record wrapper around a single row.
 *
 * The current field values live on {@link data} (a plain, typed row object).
 * Mutating methods persist through the bound session and refresh `data`.
 *
 * @typeParam C - the model class.
 */
export class ActiveRecord<C extends ModelClass> {
  private readonly pks: string[];

  /** What each `onUpdate` column held when the row was read, for {@link save}. */
  private loaded: Readonly<Record<string, string>> = {};

  /**
   * @param model The model class.
   * @param session The session to persist through.
   * @param data The current field values (a plain, typed row).
   * @param stored Whether `data` came from the database; `false` for a row that is
   *   still to be inserted.
   */
  constructor(
    private readonly model: C,
    private readonly session: AsyncSession,
    /** The current field values (a plain, typed row). */
    public data: InferModel<C>,
    stored = true,
  ) {
    this.pks = primaryKeysOf(model);
    if (stored) this.remember();
  }

  /** Note what the `onUpdate` columns hold, now that `data` is what is stored. */
  private remember(): void {
    const row = this.data as Record<string, unknown>;
    const loaded: Record<string, string> = {};
    for (const [name, column] of Object.entries(columnsOf(this.model))) {
      if (column.onUpdateValue === null || !(name in row)) continue;
      loaded[name] = fingerprint(column, row[name]);
    }
    this.loaded = loaded;
  }

  /**
   * The primary-key values of the wrapped row, as an object.
   *
   * Composite keys are the reason this is an object and not a value: identifying
   * the row by one column of a two-column key hits the wrong row.
   */
  private pkValue(): Record<string, unknown> {
    const row = this.data as Record<string, unknown>;
    const key: Record<string, unknown> = {};
    for (const name of this.pks) key[name] = row[name];
    return key;
  }

  private pkFilter(): WhereInput<InferModel<C>> {
    return this.pkValue() as WhereInput<InferModel<C>>;
  }

  /**
   * The columns an upsert overwrites: the ones present in `data`.
   *
   * An absent column would be set to null, clobbering what is stored. An `onUpdate`
   * column still holding what it was loaded with is left out too: the caller did
   * not choose that value, and writing it back would undo the refresh the column
   * exists for. A model that is only a key has nothing to overwrite, and `DO UPDATE`
   * needs an assignment for the row to come back.
   *
   * @returns The patch of the conflict branch.
   */
  private overwritten(): Record<string, unknown> {
    const columns = columnsOf(this.model);
    const patch: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(this.data as Record<string, unknown>)) {
      const column = columns[name];
      if (!column || value === undefined || this.pks.includes(name)) continue;
      if (this.loaded[name] === fingerprint(column, value)) continue;
      patch[name] = value;
    }
    const [key] = this.pks as [string];
    return Object.keys(patch).length > 0 ? patch : { [key]: sql.excluded(key) };
  }

  /**
   * Persist the current `data` — insert if new, otherwise overwrite the existing
   * row (upsert on the primary key). Refreshes `data` from the returned row.
   *
   * @returns This wrapper, for chaining.
   */
  async save(): Promise<this> {
    const saved = await this.session
      .execute(
        insert(this.model)
          .values(this.data as InferInsert<C>)
          .onConflictDoUpdate(
            this.pks as (keyof InferModel<C> & string)[],
            this.overwritten() as Partial<InferModel<C>>,
          )
          .returning(),
      )
      .one();
    this.data = saved as InferModel<C>;
    this.remember();
    return this;
  }

  /**
   * Update the given columns for this row and merge what was stored into `data`.
   *
   * `data` takes the values the database holds, so a SQL expression in the patch
   * becomes its result and an `onUpdate` column its new value. The other fields are
   * left alone, unsaved edits included.
   *
   * @param patch The columns to change.
   * @returns This wrapper, for chaining.
   * @throws When the row no longer exists.
   */
  async update(patch: Partial<InferModel<C>>): Promise<this> {
    const stored = await this.writePatch(patch);
    if (stored === null) {
      throw new Error(
        `${this.model.tablename} row ${canonicalText(this.pkValue())} not found on update`,
      );
    }
    this.data = { ...this.data, ...stored };
    this.remember();
    return this;
  }

  /**
   * Run the UPDATE of a patch and read back the columns it wrote.
   *
   * @param patch The columns to change.
   * @returns Those columns as stored, or `null` when no row matched. MySQL has no
   *   `RETURNING`, so there they are read by the key the row has after the write.
   */
  private async writePatch(
    patch: Partial<InferModel<C>>,
  ): Promise<Partial<InferModel<C>> | null> {
    const statement = update(this.model).set(patch).where(this.pkFilter());
    const written = Object.keys(statement.node.set) as (keyof InferModel<C> & string)[];
    if (this.session.dialectName !== "mysql") {
      const stored = await this.session.execute(statement.returning(written)).first();
      return stored as Partial<InferModel<C>> | null;
    }
    if ((await this.session.execute(statement).rowsAffected()) === 0) return null;
    const key = primaryKeyFilter(this.model, {
      ...this.pkValue(),
      ...definedOnly(patch),
    });
    const reread = await this.session
      .execute(select(this.model, written).where(key as WhereInput<InferModel<C>>))
      .first();
    return reread as Partial<InferModel<C>> | null;
  }

  /**
   * Delete this row.
   *
   * @returns The number of rows affected (0 or 1).
   */
  async delete(): Promise<number> {
    return this.session.execute(del(this.model).where(this.pkFilter())).rowsAffected();
  }

  /**
   * Re-fetch this row by primary key and refresh `data`.
   *
   * @returns This wrapper, for chaining.
   * @throws When the row no longer exists.
   */
  async reload(): Promise<this> {
    const fresh = await this.session
      .execute(select(this.model).where(this.pkFilter()))
      .first();
    if (fresh === null) {
      throw new Error(
        `${this.model.tablename} row ${canonicalText(this.pkValue())} not found on reload`,
      );
    }
    this.data = fresh as InferModel<C>;
    this.remember();
    return this;
  }
}

/** A small factory binding a model + session for producing {@link ActiveRecord}s. */
export interface ActiveRecordManager<C extends ModelClass> {
  /** Wrap an existing row (already loaded) as an active record. */
  wrap(row: InferModel<C>): ActiveRecord<C>;
  /** Build an unsaved active record from insert data; call `.save()` to persist. */
  create(data: InferInsert<C>): ActiveRecord<C>;
  /** Fetch a row by primary key and wrap it, or `null` if absent. */
  get(id: unknown): Promise<ActiveRecord<C> | null>;
}

/**
 * Create an {@link ActiveRecordManager} for a model over a session.
 *
 * @param model The model class.
 * @param session The async session to persist through.
 * @returns A manager that wraps/fetches rows as active records.
 *
 * @example
 * ```ts
 * const users = activeRecord(User, engine.session());
 * const u = users.create({ name: "Ana", age: 30 });
 * await u.save();
 * await u.update({ age: 31 });
 * await u.delete();
 * ```
 */
export function activeRecord<C extends ModelClass>(
  model: C,
  session: AsyncSession,
): ActiveRecordManager<C> {
  primaryKeysOf(model);
  return {
    wrap: (row) => new ActiveRecord(model, session, row),
    create: (data) =>
      new ActiveRecord(model, session, data as unknown as InferModel<C>, false),
    async get(id) {
      const filter = primaryKeyFilter(model, id) as WhereInput<InferModel<C>>;
      const row = await session.execute(select(model).where(filter)).first();
      return row === null ? null : new ActiveRecord(model, session, row as InferModel<C>);
    },
  };
}
