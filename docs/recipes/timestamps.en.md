# created_at / updated_at

**Problem:** almost every table wants to know *when* a row was created and *when* it was
last updated — but setting that by hand on every `insert`/`update` is easy to forget and
easy to get wrong.

**Solution:** let the **database** fill it in, with portable defaults (`sql.now()`) and
`onUpdate(...)`. tempest-db-js renders the right SQL per dialect (`strftime(...)` on
SQLite, `now()` on PostgreSQL).

## The theory in one sentence

- `.default(sql.now())` → the value is filled in **on INSERT** if you don't pass anything.
- `.onUpdate(sql.now())` → the value is **reapplied on every UPDATE**, automatically —
  including the `DO UPDATE` of an [upsert](upsert.md).

It's the same model as SQLAlchemy's `server_default` + `onupdate`.

!!! tip "Do not hand-write the pair"

    [`withTimestamps(Model)`](mixins.en.md) declares exactly this pair for you, and does
    not let one table end up with `updatedAt` but no `onUpdate`. This page explains what
    the mixin does underneath.

## The model

```ts
import { Model, column, sql } from "tempest-db-js";

class Article extends Model {
  static tablename = "articles";
  id = column.integer().primaryKey();
  title = column.text().notNull();
  createdAt = column.datetime().notNull().default(sql.now());            // set on insert
  updatedAt = column.datetime().notNull().default(sql.now()).onUpdate(sql.now()); // and on every update
}
```

Because `createdAt` and `updatedAt` have a default, they are **optional on insert** — the
`InferInsert` type reflects that:

```ts
import { type InferInsert } from "tempest-db-js";

type ArticleInsert = InferInsert<typeof Article>;
// { title: string; id?: number; createdAt?: Date; updatedAt?: Date }
//   ^ you only need to pass `title`
```

## In use

```ts
import { insert, update, select } from "tempest-db-js";

// INSERT — we don't pass the timestamps; the database fills both in
session.execute(insert(Article).values({ title: "Hello, world" }));

const [article] = session.execute(select(Article)).all();
console.log(article.createdAt); // Date — filled in by the database
console.log(article.updatedAt); // Date — equal to createdAt at this point

// UPDATE — we don't touch updatedAt; onUpdate handles it
session.execute(update(Article).set({ title: "New title" }).where({ id: article.id }));

const [fresh] = session.execute(select(Article)).all();
console.log(fresh.updatedAt > fresh.createdAt); // true — updatedAt advanced on its own
```

!!! info "The default lives on the column"

    The value of `.default()`/`.onUpdate()` lives in `Article.createdAt.defaultValue` —
    it's exactly what feeds the migration IR. In other words: the same model drives both
    execution and the generation of `CREATE TABLE`. A single source of truth.

!!! warning "On PostgreSQL, prefer `{ timezone: true }`"

    `column.datetime()` becomes a `TIMESTAMP` without time zone: it stores wall-clock time,
    and what gives it meaning is the **session's** `TimeZone`. The package writes and reads by
    that zone, so the `Date` that comes back is the one that was written, whatever the zone of
    the process. The zone that counts is the one the pool opens with: do not use
    `SET TIME ZONE` in a session that writes these columns. Also, the hour repeated at the end of daylight saving time is ambiguous, and
    changing the server's `TimeZone` changes what the old rows mean.
    `column.datetime({ timezone: true })` (`TIMESTAMPTZ`) has neither problem.

!!! info "On SQLite, a date is a text"

    SQLite has no type for a date and time: the column holds the text
    `2026-01-31T10:00:00.000Z`, and `sql.now()` writes in that same format.
    `sql.currentDate()` writes the day the way a `date` column holds it,
    `2026-01-31T00:00:00.000Z`.

    A table created outside the package often has `DEFAULT CURRENT_TIMESTAMP`, which
    writes `2026-01-31 10:00:00`, in UTC. The package reads that text as UTC, and a filter
    (`eq`, `gt`, `in`, `between`…) on the column gets the rows of both formats right,
    still using the index. What the database does with the text on its own stays wrong
    within one day: `orderBy`, `min`/`max`, a comparison between two columns and raw SQL.
    If the table mixes both formats, convert the old rows and change the default:

    ```sql
    UPDATE articles
    SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%fZ', "createdAt")
    WHERE "createdAt" NOT LIKE '%T%';
    ```

## Useful variations

=== "created_at only"

    ```ts
    createdAt = column.datetime().notNull().default(sql.now());
    ```

=== "UUID as PK"

    ```ts
    id = column.uuid().primaryKey().default(sql.uuidv4()); // generated in the database
    ```

=== "With timezone (PostgreSQL)"

    ```ts
    createdAt = column.datetime({ timezone: true }).notNull().default(sql.now());
    // → TIMESTAMP WITH TIME ZONE
    ```

## Recap

- `.default(sql.now())` fills in on INSERT; `.onUpdate(sql.now())` reapplies on UPDATE.
- Columns with a default become **optional** in `InferInsert` — you don't pass a timestamp.
- Portable expressions (`sql.now()`, `sql.uuidv4()`, …) become the right SQL per dialect.
- The same default feeds the migrations — schema and runtime never drift.
