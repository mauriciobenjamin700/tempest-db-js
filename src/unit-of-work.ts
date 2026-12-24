/**
 * tempest-db-js — an opt-in unit of work with an identity map.
 *
 * The default stays what it has always been: a row is a plain object, and a write
 * happens when you ask for it. This adds the other model, for the code that wants
 * it — load a row once, mutate it, and let one `flush()` work out the statements.
 *
 * Two things it buys, both of which the plain path cannot:
 *
 * - **Identity.** Loading the same row twice returns the **same object**, so two
 *   references cannot drift apart in memory while both believe they are the row.
 * - **Batching.** Ten mutations become the statements the changes actually
 *   require, in one transaction, instead of ten round trips.
 */

import type { AsyncSession } from "./engine.js";
import { fingerprint, keyText } from "./fingerprint.js";
import {
  type InferInsert,
  type InferModel,
  type ModelClass,
  type WhereInput,
  columnsOf,
  primaryKeyFilter,
} from "./index.js";
import { BaseRepository, type UpdatedRows } from "./repository.js";

/** Phantom brand distinguishing a tracked row from a plain one. */
declare const TRACKED: unique symbol;

/**
 * A row the unit of work is watching.
 *
 * The brand is what makes "tracked" visible in the type: a function taking a
 * `Tracked<Row>` cannot be handed a plain object that nothing will ever flush.
 */
export type Tracked<Row> = Row & { readonly [TRACKED]?: true };

/** What a flush did. */
export interface FlushResult {
  /** Rows inserted. */
  readonly inserted: number;
  /** Rows updated. */
  readonly updated: number;
  /** Rows deleted. */
  readonly deleted: number;
}

/** One row being tracked, with the snapshot the diff is taken against. */
interface Entry {
  readonly model: ModelClass;
  readonly row: Record<string, unknown>;
  /** Where the identity map holds it. */
  id: string;
  /**
   * The primary key the database holds the row under.
   *
   * Not read from `row`: the caller may have changed the key there, and the
   * statement that writes the change has to find the old one.
   */
  key: Record<string, unknown>;
  /** What each column stores, as text; `null` for a row not in the database yet. */
  snapshot: Record<string, string> | null;
  /** Whether the next flush deletes it. */
  removed: boolean;
  /** The removed row whose key this new one takes over; it is deleted first. */
  replaces: Entry | null;
}

/** What a flush is about to write for one row. */
interface Planned {
  readonly entry: Entry;
  /** The columns as they were when the flush started. */
  readonly values: Record<string, unknown>;
  /** The same columns, as text. */
  readonly prints: Record<string, string>;
}

/** An update and the columns it writes. */
interface PlannedUpdate extends Planned {
  readonly patch: Record<string, unknown>;
}

/** A repository whose update hands back the rows it stored, for the flush. */
class FlushRepository extends BaseRepository<ModelClass> {
  /**
   * Update one row.
   *
   * @param key The key the database holds it under.
   * @param patch The columns to change.
   * @returns The row as stored, or no row when it is gone.
   */
  async store(
    key: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<UpdatedRows<InferModel<ModelClass>>> {
    return this.applyUpdate(
      key as WhereInput<InferModel<ModelClass>>,
      patch as Partial<InferModel<ModelClass>>,
      true,
    );
  }
}

/**
 * An identity map plus a change log, flushed as one transaction.
 *
 * Scope it explicitly — one per request, one per job — and flush it before it
 * goes away. Nothing here is global.
 */
export class UnitOfWork {
  private readonly entries = new Map<string, Entry>();

  /** The entry of each object handed out, which finds it under any key. */
  private readonly byRow = new WeakMap<object, Entry>();

  /** The rows the running flush is inserting; `null` when none is running. */
  private inserting: ReadonlySet<Entry> | null = null;

  constructor(private readonly session: AsyncSession) {}

  /** How many rows are being tracked. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Load a row by primary key, or return the one already loaded.
   *
   * The second call for the same key does **not** hit the database and returns
   * the **same object** as the first.
   *
   * @param model The model class.
   * @param key The primary key — a value, or an object for a composite key.
   * @returns The tracked row, or `null` when there is none, or when it was removed.
   */
  async get<C extends ModelClass>(
    model: C,
    key: unknown,
  ): Promise<Tracked<InferModel<C>> | null> {
    const id = this.identity(model, key);
    const known = this.entries.get(id);
    if (known) return known.removed ? null : (known.row as Tracked<InferModel<C>>);

    const row = await new BaseRepository(model, this.session).getByIdOrNull(key);
    const meanwhile = this.entries.get(id);
    if (meanwhile) {
      return meanwhile.removed ? null : (meanwhile.row as Tracked<InferModel<C>>);
    }
    return row === null ? null : this.track(model, row);
  }

  /**
   * Track an existing row that was loaded elsewhere.
   *
   * @param model The model class.
   * @param row The row, as loaded.
   * @returns The tracked object — the same one, if this row is already known.
   */
  track<C extends ModelClass>(model: C, row: InferModel<C>): Tracked<InferModel<C>> {
    const known = this.find(model, row) ?? this.entries.get(this.identity(model, row));
    if (known) return known.row as Tracked<InferModel<C>>;
    const tracked = { ...(row as Record<string, unknown>) };
    this.watch(model, tracked, printsOf(model, tracked));
    return tracked as Tracked<InferModel<C>>;
  }

  /**
   * Schedule an insert.
   *
   * Under the key of a removed row, the flush deletes that row before it inserts
   * this one.
   *
   * @param model The model class.
   * @param data The row to insert; it must carry the primary key, since the
   *   identity map is keyed by it and a database-generated id is not known yet.
   * @returns The tracked row. After the flush it holds every column as stored, the
   *   database's defaults included.
   * @throws Error When the key is incomplete.
   */
  add<C extends ModelClass>(model: C, data: InferInsert<C>): Tracked<InferModel<C>> {
    const row = { ...(data as Record<string, unknown>) };
    const known = this.entries.get(this.identity(model, row));
    const entry = this.watch(model, row, null);
    entry.replaces = known?.removed ? known : (known?.replaces ?? null);
    return row as Tracked<InferModel<C>>;
  }

  /**
   * Schedule a delete.
   *
   * A row added and then removed before the flush simply disappears — no
   * statement is emitted for it. One removed while the flush that inserts it is
   * running is deleted by the next flush.
   *
   * @param model The model class.
   * @param row The row to delete.
   */
  remove<C extends ModelClass>(model: C, row: InferModel<C>): void {
    const known = this.find(model, row) ?? this.entries.get(this.identity(model, row));
    if (!known) {
      const doomed = { ...(row as Record<string, unknown>) };
      this.watch(model, doomed, printsOf(model, doomed)).removed = true;
      return;
    }
    if (known.snapshot !== null || this.inserting?.has(known)) {
      known.removed = true;
      return;
    }
    this.drop(known);
  }

  /**
   * Write every pending change, in one transaction.
   *
   * Order is inserts, then updates, then deletes — the order that keeps a
   * foreign key satisfied when a new parent and its children are flushed
   * together. It is **not** a topological sort: a graph that needs one should be
   * flushed in stages.
   *
   * What is written is decided when the call starts. A change made to a tracked row
   * while the statements run is kept, and written by the next flush.
   *
   * A statement that fails takes the whole flush with it, since it all runs in
   * one transaction. The tracked state is left untouched in that case, so the
   * caller can fix and flush again. Inside an outer `transaction()` that rolls back
   * **after** the flush, the rows here are ahead of the database: `clear()` and load
   * them again.
   *
   * @returns How many rows were inserted, updated and deleted.
   * @throws Error When a flush of this unit of work is already running.
   */
  async flush(): Promise<FlushResult> {
    if (this.inserting) {
      throw new Error("A flush of this unit of work is already running; await it first.");
    }
    const entries = [...this.entries.values()];
    const inserts = entries
      .filter((entry) => entry.snapshot === null && !entry.removed)
      .map((entry) => plan(entry));
    const updates = entries
      .filter((entry) => entry.snapshot !== null && !entry.removed)
      .map((entry) => planUpdate(entry))
      .filter(({ patch }) => Object.keys(patch).length > 0);
    const removals = entries.filter((entry) => entry.removed);
    if (inserts.length === 0 && updates.length === 0 && removals.length === 0) {
      return { inserted: 0, updated: 0, deleted: 0 };
    }

    this.inserting = new Set(inserts.map(({ entry }) => entry));
    try {
      const stored = new Map<Planned, Record<string, unknown>>();
      const result = await this.session.transaction(async (tx) => {
        let updated = 0;
        let deleted = 0;
        const erase = async ({ model, key }: Entry): Promise<number> =>
          new BaseRepository(model, tx).delete(key as WhereInput<InferModel<ModelClass>>);
        for (const planned of inserts) {
          const { model, replaces } = planned.entry;
          if (replaces) deleted += await erase(replaces);
          const row = await new BaseRepository(model, tx).create({
            ...planned.values,
          } as InferInsert<ModelClass>);
          stored.set(planned, row as Record<string, unknown>);
        }
        for (const planned of updates) {
          const { model, key } = planned.entry;
          const written = await new FlushRepository(model, tx).store(key, planned.patch);
          updated += written.affected;
          const [row] = written.rows;
          if (row) stored.set(planned, row as Record<string, unknown>);
        }
        for (const entry of removals) deleted += await erase(entry);
        return { inserted: inserts.length, updated, deleted };
      });

      for (const planned of [...inserts, ...updates]) {
        this.settle(planned, stored.get(planned) ?? planned.values);
      }
      for (const entry of removals) this.forget(entry);
      return result;
    } catch (error) {
      for (const { entry } of inserts) {
        if (entry.removed) this.drop(entry);
      }
      throw error;
    } finally {
      this.inserting = null;
    }
  }

  /** Forget everything tracked, without writing. */
  clear(): void {
    this.entries.clear();
  }

  /**
   * Take in what the database stored for one row.
   *
   * The tracked object gets the columns it did not have or did not choose: a
   * default, a refreshed `updatedAt`, the result of an expression. A column the
   * caller changed while the flush was running keeps that change, and one that
   * already holds the stored value keeps its object.
   *
   * @param planned What was written.
   * @param row The row as stored.
   */
  private settle(planned: Planned, row: Record<string, unknown>): void {
    const { entry, values, prints } = planned;
    const columns = columnsOf(entry.model);
    const stored = printsOf(entry.model, row);
    for (const [name, print] of Object.entries(stored)) {
      const column = columns[name];
      if (!column) continue;
      const held = entry.row[name];
      const now = name in entry.row ? fingerprint(column, held) : undefined;
      const chosen: boolean = now !== prints[name] || !Object.is(held, values[name]);
      if (!chosen && now !== print) entry.row[name] = row[name];
    }
    entry.snapshot = { ...entry.snapshot, ...stored };
    entry.key = primaryKeyFilter(entry.model, row);
    entry.replaces = null;
    const id = this.identity(entry.model, entry.key);
    if (id === entry.id || this.entries.get(entry.id) !== entry) return;
    this.entries.delete(entry.id);
    entry.id = id;
    this.entries.set(id, entry);
  }

  /**
   * Start tracking an object.
   *
   * @param model The model class.
   * @param row The object handed to the caller.
   * @param snapshot What the database holds, or `null` for a new row.
   * @returns The entry.
   */
  private watch(
    model: ModelClass,
    row: Record<string, unknown>,
    snapshot: Record<string, string> | null,
  ): Entry {
    const entry: Entry = {
      model,
      row,
      id: this.identity(model, row),
      key: primaryKeyFilter(model, row),
      snapshot,
      removed: false,
      replaces: null,
    };
    this.entries.set(entry.id, entry);
    this.byRow.set(row, entry);
    return entry;
  }

  /**
   * The entry of an object this unit of work handed out, whatever key it has now.
   *
   * @param model The model class.
   * @param row The object.
   * @returns The entry, or `undefined` when it is not tracked (any more).
   */
  private find(model: ModelClass, row: object): Entry | undefined {
    const entry = this.byRow.get(row);
    if (entry?.model !== model) return undefined;
    return this.entries.get(entry.id) === entry ? entry : undefined;
  }

  /**
   * Stop tracking an entry, unless another one has taken its key.
   *
   * @param entry The entry.
   */
  private forget(entry: Entry): void {
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id);
  }

  /**
   * Take back an `add` that never reached the database, along with its claim on the
   * key of a removed row, which goes back to being one.
   *
   * @param entry The new row's entry.
   */
  private drop(entry: Entry): void {
    this.forget(entry);
    if (entry.replaces) this.entries.set(entry.replaces.id, entry.replaces);
  }

  /**
   * The identity-map key for a row or a primary key.
   *
   * @param model The model class.
   * @param key The row, or the key.
   * @returns A stable string key.
   */
  private identity(model: ModelClass, key: unknown): string {
    return `${model.tablename}:${keyText(model, key)}`;
  }
}

/**
 * What each column a row carries stores, as text.
 *
 * Only real columns are read, so a property somebody hung on the object does not
 * turn into a write.
 *
 * @param model The model class.
 * @param row The row.
 * @returns The text per column.
 */
function printsOf(
  model: ModelClass,
  row: Record<string, unknown>,
): Record<string, string> {
  const prints: Record<string, string> = {};
  for (const [name, column] of Object.entries(columnsOf(model))) {
    if (name in row) prints[name] = fingerprint(column, row[name]);
  }
  return prints;
}

/**
 * Note a row as it is when the flush starts.
 *
 * @param entry The tracked entry.
 * @returns The columns to compare against once the flush is done.
 */
function plan(entry: Entry): Planned {
  return {
    entry,
    values: { ...entry.row },
    prints: printsOf(entry.model, entry.row),
  };
}

/**
 * The columns of a tracked row that differ from its snapshot.
 *
 * A property set to `undefined` reads as `null`, since a write leaves `undefined`
 * out.
 *
 * @param entry The tracked entry.
 * @returns The patch to write, empty when nothing changed.
 */
function planUpdate(entry: Entry): PlannedUpdate {
  const planned = plan(entry);
  const patch: Record<string, unknown> = {};
  for (const [name, print] of Object.entries(planned.prints)) {
    if (print !== (entry.snapshot?.[name] ?? "null")) {
      patch[name] = entry.row[name] ?? null;
    }
  }
  return { ...planned, patch };
}
