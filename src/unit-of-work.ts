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
import { type Mark, keyText, markedColumns } from "./fingerprint.js";
import {
  type InferInsert,
  type InferModel,
  type ModelClass,
  type WhereInput,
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

/**
 * What a row held at some moment: one mark per column of the model, in the order of
 * `markedColumns`. `undefined` stands for a column the row did not carry.
 */
type Marks = readonly (Mark | undefined)[];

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
  /** What the database holds; `null` for a row not in there yet. */
  snapshot: Marks | null;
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
  /** The same columns, marked. */
  readonly marks: Marks;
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
    const held = this.find(model, row);
    if (held) return held.row as Tracked<InferModel<C>>;
    const id = this.identity(model, row);
    const known = this.entries.get(id);
    if (known) return known.row as Tracked<InferModel<C>>;
    const tracked = { ...(row as Record<string, unknown>) };
    this.watch(model, tracked, marksOf(model, tracked), id);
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
   * @throws Error When the key is incomplete, or when a row added before under the same
   *   key still waits to be written: one of the two would be lost.
   */
  add<C extends ModelClass>(model: C, data: InferInsert<C>): Tracked<InferModel<C>> {
    const row = { ...(data as Record<string, unknown>) };
    const id = this.identity(model, row);
    const known = this.entries.get(id);
    if (known && known.snapshot === null && !known.removed) {
      throw new Error(
        `A row of "${model.tablename}" was already added under this key and is not written yet: change that one, or remove it first.`,
      );
    }
    const entry = this.watch(model, row, null, id);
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
    const held = this.find(model, row);
    const id = held?.id ?? this.identity(model, row);
    const known = held ?? this.entries.get(id);
    if (!known) {
      const doomed = { ...(row as Record<string, unknown>) };
      this.watch(model, doomed, marksOf(model, doomed), id).removed = true;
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
        const repositories = new Map<ModelClass, FlushRepository>();
        const repositoryOf = (model: ModelClass): FlushRepository => {
          const known = repositories.get(model);
          if (known) return known;
          const repository = new FlushRepository(model, tx);
          repositories.set(model, repository);
          return repository;
        };
        const erase = ({ model, key }: Entry): Promise<number> =>
          repositoryOf(model).delete(key as WhereInput<InferModel<ModelClass>>);
        let updated = 0;
        let deleted = 0;
        for (const planned of inserts) {
          const { model, replaces } = planned.entry;
          if (replaces) deleted += await erase(replaces);
          const row = await repositoryOf(model).create({
            ...planned.values,
          } as InferInsert<ModelClass>);
          stored.set(planned, row as Record<string, unknown>);
        }
        for (const planned of updates) {
          const { model, key } = planned.entry;
          const written = await repositoryOf(model).store(key, planned.patch);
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
    const { entry, values, marks } = planned;
    const held = entry.row;
    entry.snapshot = markedColumns(entry.model).map(({ name, mark }, index) => {
      if (!(name in row)) return entry.snapshot?.[index];
      const stored: Mark = mark(row[name]);
      const value: unknown = held[name];
      if (!Object.is(value, values[name])) return stored;
      const before: Mark | undefined = marks[index];
      const now: Mark | undefined =
        typeof value === "object" && value !== null ? mark(value) : before;
      if (Object.is(now, before) && !Object.is(now, stored)) held[name] = row[name];
      return stored;
    });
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
   * @param id Where the identity map holds it.
   * @returns The entry.
   */
  private watch(
    model: ModelClass,
    row: Record<string, unknown>,
    snapshot: Marks | null,
    id: string,
  ): Entry {
    const entry: Entry = {
      model,
      row,
      id,
      key: primaryKeyFilter(model, row),
      snapshot,
      removed: false,
      replaces: null,
    };
    this.entries.set(id, entry);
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
 * Mark every column a row carries.
 *
 * Only real columns are read, so a property somebody hung on the object does not
 * turn into a write.
 *
 * @param model The model class.
 * @param row The row.
 * @returns The marks.
 */
function marksOf(model: ModelClass, row: Record<string, unknown>): Marks {
  return markedColumns(model).map(({ name, mark }) =>
    name in row ? mark(row[name]) : undefined,
  );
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
    marks: marksOf(entry.model, entry.row),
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
  markedColumns(entry.model).forEach(({ name }, index) => {
    const mark = planned.marks[index];
    if (mark === undefined || Object.is(mark, entry.snapshot?.[index] ?? null)) return;
    patch[name] = entry.row[name] ?? null;
  });
  return { ...planned, patch };
}
