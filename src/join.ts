/**
 * tempest-db-js — Phase 5: typed joins with composite result types.
 *
 * `join(User, "user").innerJoin(Order, "order", { "user.id": "order.userId" })`
 * yields rows shaped `{ user: UserRow; order: OrderRow }`. A `leftJoin` makes the
 * joined side nullable (`OrderRow | null`), matching SQL outer-join semantics.
 *
 * Columns are aliased in SQL (`"user"."id" AS "user.id"`) so a flat driver row is
 * split back into one nested object per source, each coerced by its model.
 */

import { aliasOf } from "./aliased.js";
import { type CondNode, type Condition, narrow } from "./conditions.js";
import {
  type ColumnCodec,
  type ColumnKinds,
  type InferModel,
  type ModelClass,
  type NameMap,
  codecsOf,
  columnNamesOf,
  columnsOf,
  kindsOf,
} from "./index.js";
import type { Operand, OperatorsFor, SortDirection } from "./query.js";

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

/** One joined table. */
export interface JoinClause {
  readonly kind: "inner" | "left";
  readonly table: string;
  readonly alias: string;
  /** Equality pairs of qualified columns: `["user.id", "order.userId"]`. */
  readonly on: readonly (readonly [string, string])[];
}

/** A selected column, qualified by source alias. */
export interface JoinSelection {
  readonly alias: string;
  readonly column: string;
}

/** Collapse a union of object types into their intersection. */
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

/**
 * `where` filter for a join. Keys are `alias.column` refs; each value accepts a
 * bare value (shorthand for `eq`) or an operator object restricted to the
 * operators valid for that column's type — exactly like the single-table
 * {@link WhereInput}, but qualified per source. `like` on a numeric join column,
 * or `gt` on a string one, is a compile error.
 */
export type JoinWhereInput<S extends Sources> = Partial<
  UnionToIntersection<
    {
      [A in keyof S]: {
        [C in keyof NonNullable<S[A]> & string as `${A & string}.${C}`]:
          | Operand<NonNullable<S[A]>[C]>
          | OperatorsFor<NonNullable<NonNullable<S[A]>[C]>>;
      };
    }[keyof S]
  >
>;

/** What each source of a join has, by the alias it is read under. */
type ByAlias<T> = Readonly<Record<string, T>> | undefined;

/** Serializable AST for a multi-table SELECT. */
export interface JoinNode {
  readonly kind: "join_select";
  readonly base: { readonly table: string; readonly alias: string };
  readonly joins: readonly JoinClause[];
  readonly selections: readonly JoinSelection[];
  readonly where: CondNode | undefined;
  readonly orderBy: readonly {
    readonly ref: string;
    readonly direction: SortDirection;
  }[];
  readonly limit: number | undefined;
  readonly offset: number | undefined;
  /** Per-alias property → column maps, for the sources that rename columns. */
  readonly names?: ByAlias<NameMap>;
  /** Per-alias codecs, for the sources that convert columns. */
  readonly codecs?: ByAlias<Readonly<Record<string, ColumnCodec>>>;
  /** Per-alias column types, for the sources whose comparisons depend on them. */
  readonly kinds?: ByAlias<ColumnKinds>;
  /**
   * Project only this source, under its table's column names instead of the
   * `alias.column` labels a composite row needs.
   *
   * Set by {@link JoinBuilder.pick}. It is what lets a join stand where a plain
   * `SELECT` of one table would — the recursive branch of a `WITH RECURSIVE`, for
   * instance, whose columns have to line up with the CTE's.
   */
  readonly pick?: string | undefined;
  /** `WITH` entries this statement carries, in order. */
  readonly with?: readonly import("./cte.js").CteNode[] | undefined;
}

// ---------------------------------------------------------------------------
// type helpers
// ---------------------------------------------------------------------------

/** A map of source alias → its (possibly nullable) row type. */
export type Sources = Record<string, object | null>;

/** Every `alias.column` reference across the current sources. */
export type ColRef<S extends Sources> = {
  [A in keyof S]: `${A & string}.${keyof NonNullable<S[A]> & string}`;
}[keyof S];

/** Valid `alias.column` references for a newly joined model. */
type RightRef<
  A extends string,
  C extends ModelClass,
> = `${A}.${keyof InferModel<C> & string}`;

/** The `on` condition: map existing-source refs to new-table refs (equality). */
export type JoinOn<S extends Sources, A extends string, C extends ModelClass> = Partial<
  Record<ColRef<S>, RightRef<A, C>>
>;

// ---------------------------------------------------------------------------
// builder
// ---------------------------------------------------------------------------

/** Build the qualified selection list for a model under an alias. */
function selectionsFor(alias: string, model: ModelClass): JoinSelection[] {
  return Object.keys(columnsOf(model)).map((column) => ({ alias, column }));
}

/**
 * Register what a source has under its alias.
 *
 * @param current The node's map.
 * @param alias The alias the model is joined under.
 * @param own What the joined model has, if anything.
 * @returns The updated map, or `undefined` when no source has any.
 */
function withAlias<T>(current: ByAlias<T>, alias: string, own: T | null): ByAlias<T> {
  return own === null ? current : { ...current, [alias]: own };
}

/**
 * Immutable, chainable multi-table SELECT builder.
 *
 * @typeParam S - the accumulated sources (alias → row type; nullable for left joins).
 */
export class JoinBuilder<S extends Sources> {
  /** Phantom: the composite result row type. */
  declare readonly __row: { [A in keyof S]: S[A] };

  constructor(
    readonly node: JoinNode,
    /** Source models keyed by alias, for SQL expansion and row coercion. */
    readonly sources: Readonly<Record<string, ModelClass>>,
  ) {}

  private add<S2 extends Sources>(
    clause: JoinClause,
    model: ModelClass,
  ): JoinBuilder<S2> {
    return new JoinBuilder<S2>(
      {
        ...this.node,
        joins: [...this.node.joins, clause],
        selections: [...this.node.selections, ...selectionsFor(clause.alias, model)],
        names: withAlias(this.node.names, clause.alias, columnNamesOf(model)),
        codecs: withAlias(this.node.codecs, clause.alias, codecsOf(model)),
        kinds: withAlias(this.node.kinds, clause.alias, kindsOf(model)),
      },
      { ...this.sources, [clause.alias]: model },
    );
  }

  private clause(
    kind: "inner" | "left",
    model: ModelClass,
    alias: string,
    on: Record<string, string>,
  ): JoinClause {
    if (Object.keys(on).length === 0) {
      throw new Error(
        `Joining "${model.tablename}" as "${alias}" needs a condition: name at least one pair of columns.`,
      );
    }
    return {
      kind,
      table: aliasOf(model)?.tablename ?? model.tablename,
      alias,
      on: Object.entries(on) as [string, string][],
    };
  }

  /** Inner join another model under `alias`. */
  innerJoin<C extends ModelClass, A extends string>(
    model: C,
    alias: A,
    on: JoinOn<S, A, C>,
  ): JoinBuilder<S & { [K in A]: InferModel<C> }> {
    return this.add(
      this.clause("inner", model, alias, on as Record<string, string>),
      model,
    );
  }

  /** Left (outer) join another model under `alias` — its side becomes nullable. */
  leftJoin<C extends ModelClass, A extends string>(
    model: C,
    alias: A,
    on: JoinOn<S, A, C>,
  ): JoinBuilder<S & { [K in A]: InferModel<C> | null }> {
    return this.add(
      this.clause("left", model, alias, on as Record<string, string>),
      model,
    );
  }

  /**
   * Project **one** source, flat, instead of the composite row.
   *
   * The join still happens — it just stops being what comes back. Needed wherever
   * the result has to match a single table's shape: the recursive branch of a
   * CTE, an `INSERT ... SELECT`, a `UNION` branch.
   *
   * @param alias The source to project.
   * @returns A builder whose rows are that source's rows.
   *
   * @example
   * ```ts
   * join(Category, "c").innerJoin(subtree, "s", { "c.parentId": "s.id" }).pick("c");
   * // SELECT "c"."id" AS "id", "c"."name" AS "name" ... — not "c.id"
   * ```
   */
  pick<A extends keyof S & string>(
    alias: A,
  ): JoinBuilder<S> & { readonly __row: NonNullable<S[A]> } {
    const model = this.sources[alias];
    if (!model) {
      throw new Error(
        `pick(${JSON.stringify(alias)}): no source is joined under that alias.`,
      );
    }
    return new JoinBuilder<S>(
      {
        ...this.node,
        selections: selectionsFor(alias, model),
        pick: alias,
      },
      this.sources,
    ) as JoinBuilder<S> & { readonly __row: NonNullable<S[A]> };
  }

  /**
   * Filter by `alias.column` references (object form) or an `and`/`or`/`not`.
   *
   * A second call narrows the first — both have to match.
   */
  where(input: JoinWhereInput<S> | Condition): JoinBuilder<S> {
    return new JoinBuilder<S>(
      {
        ...this.node,
        where: narrow(this.node.where, input as Record<string, unknown>),
      },
      this.sources,
    );
  }

  /** Order by an `alias.column` reference. */
  orderBy(ref: ColRef<S>, direction: SortDirection = "asc"): JoinBuilder<S> {
    return new JoinBuilder<S>(
      {
        ...this.node,
        orderBy: [...this.node.orderBy, { ref: ref as string, direction }],
      },
      this.sources,
    );
  }

  limit(n: number): JoinBuilder<S> {
    return new JoinBuilder<S>({ ...this.node, limit: n }, this.sources);
  }

  offset(n: number): JoinBuilder<S> {
    return new JoinBuilder<S>({ ...this.node, offset: n }, this.sources);
  }
}

// ---------------------------------------------------------------------------
// entrypoint
// ---------------------------------------------------------------------------

/**
 * Start a multi-table query from a base model under `alias`.
 *
 * @param model The base model.
 * @param alias The alias to key the base table's rows under in the result.
 * @returns A `JoinBuilder` with the base source registered.
 */
export function join<C extends ModelClass, A extends string>(
  model: C,
  alias: A,
): JoinBuilder<{ [K in A]: InferModel<C> }> {
  return new JoinBuilder(
    {
      kind: "join_select",
      base: { table: aliasOf(model)?.tablename ?? model.tablename, alias },
      joins: [],
      selections: selectionsFor(alias, model),
      where: undefined,
      orderBy: [],
      limit: undefined,
      offset: undefined,
      names: withAlias(undefined, alias, columnNamesOf(model)),
      codecs: withAlias(undefined, alias, codecsOf(model)),
      kinds: withAlias(undefined, alias, kindsOf(model)),
    },
    { [alias]: model },
  );
}
