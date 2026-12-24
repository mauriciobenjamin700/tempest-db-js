# Upsert (ON CONFLICT)

Insert, but resolve a unique-key conflict instead of throwing.

## The problem

You insert a row whose PK / unique column already exists. By default the database
rejects it. Often you want to either **ignore** it (keep the existing row) or
**overwrite** it (upsert). That's `ON CONFLICT`.

## DO NOTHING — ignore the conflict

```ts
import { Model, column, insert, createSyncEngine } from "tempest-db-js";

class Setting extends Model {
  static tablename = "settings";
  key = column.text().primaryKey();
  value = column.integer().notNull();
}

const session = createSyncEngine("sqlite:///app.db").session();

session.execute(
  insert(Setting).values({ key: "theme", value: 1 }).onConflictDoNothing(["key"]),
);
// If "theme" already exists, the new row is dropped — no error.
```

## DO UPDATE — overwrite (upsert)

```ts
session.execute(
  insert(Setting)
    .values({ key: "theme", value: 2 })
    .onConflictDoUpdate(["key"], { value: 2 }),
);
// If "theme" exists, set value = 2. Otherwise insert.
```

The first argument is the conflicting column(s) (a unique/PK constraint). The
second is what to overwrite on conflict.

The patch is a write like `update().set()`: a [custom type](custom-types.md) is converted,
a column with [`.onUpdate(...)`](timestamps.md) that the patch does not name takes that
value — an upsert that hits a stored row refreshes its `updatedAt` — and a key whose value
is `undefined` is left out. A patch with no column throws; `onConflictDoNothing` is the one
that keeps the row.

!!! tip "Combine with RETURNING"

    `.returning()` works alongside — grab the final row (inserted or updated):

    ```ts
    const saved = session
      .execute(
        insert(Setting)
          .values({ key: "theme", value: 2 })
          .onConflictDoUpdate(["key"], { value: 2 })
          .returning(),
      )
      .one();
    ```

## Partial unique index — the conflict-target predicate

On PostgreSQL, a **partial unique index** is only recognized as an `ON CONFLICT`
target when the query repeats the index predicate. Without it the database answers
`there is no unique or exclusion constraint matching the ON CONFLICT specification`.

```sql
CREATE UNIQUE INDEX outbound_idempotency_unique
    ON outbound_messages (consumer, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
```

```ts
insert(Outbound)
  .values(message)
  .onConflictDoNothing(["consumer", "idempotencyKey"], {
    where: { idempotencyKey: { isNull: false } },  // (1)!
  })
  .returning();
```

1. The same condition language as a normal `where` — no raw strings.

On `DO UPDATE` the two predicates are separate, because Postgres puts them in
different places of the clause:

```ts
insert(Outbound)
  .values(message)
  .onConflictDoUpdate(
    ["consumer", "idempotencyKey"],
    { status: "queued" },
    {
      indexWhere: { idempotencyKey: { isNull: false } },  // the index predicate
      updateWhere: { attempts: { lt: 5 } },               // filters which rows are rewritten
    },
  );
```

See the [durable queue recipe](queue.md) for the full use case.

## Reading the stored row and the incoming one

Two rows meet in a `DO UPDATE`. A bare column is the **stored** one; `sql.excluded` is the
one being inserted — in the patch and in `updateWhere` alike:

```ts
import { col, sql } from "tempest-db-js";

insert(Reading)
  .values(readings)
  .onConflictDoUpdate(
    ["sensor"],
    {
      value: sql.excluded("value"),
      samples: sql.expr`${col("samples")} + 1`,
    },
    { updateWhere: { readAt: { lt: sql.excluded("readAt") } } },  // newer readings only
  );
// DO UPDATE SET "value" = excluded."value", "samples" = "readings"."samples" + 1
//  WHERE "readings"."readAt" < excluded."readAt"
```

## Portability

`ON CONFLICT` works identically on **SQLite** and **PostgreSQL** — the dialect
emits the same clause, predicate included. The `SET` values are parameterized
(bound after the row values), never interpolated.

The index predicate is the exception: a value in `where`/`indexWhere` is written into the
statement, quoted, the way `CREATE INDEX` writes it. The database has to recognize the
predicate of an index in it, and SQLite does not recognize one with a parameter.

!!! warning "MySQL"

    MySQL uses `ON DUPLICATE KEY UPDATE`, which has no conflict target. A plain
    upsert works; passing `where`/`indexWhere` throws an explicit error instead of
    emitting SQL that ignores the rule.

## Recap

- `.onConflictDoNothing(target)` → keep the existing row.
- `.onConflictDoUpdate(target, set)` → upsert: overwrite the given columns.
- `target` = the unique/PK constraint column(s).
- `{ where }` / `{ indexWhere }` repeat the predicate of a partial unique index —
  required on PostgreSQL for it to match as a conflict target.
- `{ updateWhere }` restricts which conflicting rows are actually rewritten.
- Combines with `.returning()`; portable across SQLite ↔ PostgreSQL (MySQL throws
  for the predicate).
