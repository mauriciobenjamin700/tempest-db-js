/**
 * tempest-db-js — typed relations (hasMany / belongsTo) with eager loading.
 *
 * Relations are plain descriptors that reference another model plus the local /
 * foreign key. `loadRelations` fetches the related rows in **one query per
 * relation** (no N+1), groups them, and attaches them to the base rows — with
 * the result type widened so each relation key is typed (`Row[]` for hasMany,
 * `Row | null` for belongsTo).
 */

import { inBatches } from "./batches.js";
import type { AsyncSession } from "./engine.js";
import { fingerprint } from "./fingerprint.js";
import {
  type Column,
  type InferModel,
  type ModelClass,
  type WhereInput,
  columnsOf,
  select,
} from "./index.js";

/** A one-to-many relation: each base row owns many target rows. */
export interface HasMany<C extends ModelClass> {
  readonly kind: "hasMany";
  readonly target: () => C;
  /** Column on the base row (usually its primary key). */
  readonly localKey: string;
  /** Column on the target row pointing back to the base row. */
  readonly foreignKey: string;
}

/** A many-to-one relation: each base row points to one target row. */
export interface BelongsTo<C extends ModelClass> {
  readonly kind: "belongsTo";
  readonly target: () => C;
  /** Column on the base row holding the foreign key. */
  readonly localKey: string;
  /** Column on the target row (usually its primary key). */
  readonly foreignKey: string;
}

/* biome-ignore lint/suspicious/noExplicitAny: a relation map mixes target models. */
export type Relation = HasMany<any> | BelongsTo<any>;

/** Declare a one-to-many relation. */
export function hasMany<C extends ModelClass>(
  target: () => C,
  keys: { localKey: string; foreignKey: string },
): HasMany<C> {
  return {
    kind: "hasMany",
    target,
    localKey: keys.localKey,
    foreignKey: keys.foreignKey,
  };
}

/** Declare a many-to-one relation. */
export function belongsTo<C extends ModelClass>(
  target: () => C,
  keys: { localKey: string; foreignKey: string },
): BelongsTo<C> {
  return {
    kind: "belongsTo",
    target,
    localKey: keys.localKey,
    foreignKey: keys.foreignKey,
  };
}

/** The value a relation contributes to a loaded row. */
export type RelationValue<R> = R extends HasMany<infer C>
  ? InferModel<C>[]
  : R extends BelongsTo<infer C>
    ? InferModel<C> | null
    : never;

/** A base row augmented with its loaded relations. */
export type WithRelations<Row, Spec extends Record<string, Relation>> = Row & {
  [K in keyof Spec]: RelationValue<Spec[K]>;
};

/** The rows of one relation, by the text of their key. */
interface RelatedRows {
  /** The key of a base row, as text; `null` when it points at nothing. */
  readonly keyOf: (row: Record<string, unknown>) => string | null;
  readonly byKey: ReadonlyMap<string, readonly Record<string, unknown>[]>;
}

/**
 * Read the target rows of one relation.
 *
 * Keys are matched by what the target column stores, not by `===`: a `bigint` key
 * equals the `integer` that points at it, and two `Date`s of one instant are the
 * same key. A null key has no related rows, so it is not asked about.
 *
 * @param session The session to query through.
 * @param rows The base rows.
 * @param name The relation's name, for the error.
 * @param relation The relation.
 * @returns The related rows, and how to look a base row up in them.
 * @throws Error When a base row does not carry the local key, or the target has no
 *   such foreign key.
 */
async function readRelated(
  session: AsyncSession,
  rows: readonly Record<string, unknown>[],
  name: string,
  relation: Relation,
): Promise<RelatedRows> {
  const { localKey, foreignKey } = relation;
  const target: ModelClass = relation.target();
  const column: Column<unknown> | undefined = columnsOf(target)[foreignKey];
  if (!column) {
    throw new Error(`Relation "${name}": ${target.tablename} has no "${foreignKey}".`);
  }
  if (rows.some((row) => !(localKey in row))) {
    throw new Error(
      `Relation "${name}" reads "${localKey}", which the rows do not carry — select that column too.`,
    );
  }
  const keyOf = (row: Record<string, unknown>): string | null => {
    const key = row[localKey];
    return key === null || key === undefined ? null : fingerprint(column, key);
  };

  const wanted = new Map<string, unknown>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== null) wanted.set(key, row[localKey]);
  }
  const byKey = new Map<string, Record<string, unknown>[]>();
  for (const keys of inBatches([...wanted.values()], 1)) {
    const related: Record<string, unknown>[] = await session
      .execute(
        select(target).where({ [foreignKey]: { in: keys } } as WhereInput<
          InferModel<ModelClass>
        >),
      )
      .all();
    for (const row of related) {
      const key = fingerprint(column, row[foreignKey]);
      const group = byKey.get(key);
      if (group) group.push(row);
      else byKey.set(key, [row]);
    }
  }
  return { keyOf, byKey };
}

/**
 * Eager-load relations onto a set of base rows.
 *
 * One query per relation, whatever the number of base rows. A key list over the
 * driver's parameter limit takes one more query for each 32 000 distinct keys.
 *
 * @param session The async session to query through.
 * @param rows The already-loaded base rows. They have to carry the local key of
 *   each relation.
 * @param spec A map of relation name → relation descriptor.
 * @returns The base rows, each augmented with its relation values.
 * @throws Error When a row lacks the local key of a relation.
 */
export async function loadRelations<
  Row extends Record<string, unknown>,
  Spec extends Record<string, Relation>,
>(session: AsyncSession, rows: Row[], spec: Spec): Promise<WithRelations<Row, Spec>[]> {
  const out: Record<string, unknown>[] = rows.map((row) => ({ ...row }));
  for (const [name, relation] of Object.entries(spec)) {
    const { keyOf, byKey } = await readRelated(session, rows, name, relation);
    rows.forEach((row, index) => {
      const key = keyOf(row);
      const related = key === null ? undefined : byKey.get(key);
      (out[index] as Record<string, unknown>)[name] =
        relation.kind === "hasMany" ? (related ?? []) : (related?.at(-1) ?? null);
    });
  }
  return out as WithRelations<Row, Spec>[];
}
