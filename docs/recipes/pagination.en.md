# Typed pagination

**Problem:** listing everything at once doesn't scale. You want pages — with the total
number of items and the number of pages — and you want it **typed**, without assembling
`LIMIT`/`OFFSET` and counts by hand every time.

**Solution:** `BaseRepository<Model>` already ships `paginate(...)`. The `orderBy` is a
**typed** column of the model, and the result has the same shape as `tempest-fastapi-sdk`'s
`BasePaginationSchema<T>` — so the payload is identical between a Python and a TS backend.

## The theory in one sentence

`paginate` runs two queries: a `COUNT(*)` (with the same filters) for the total, and a
`SELECT ... LIMIT pageSize OFFSET (page-1)*pageSize` for the page's items. It returns both
together, plus the metadata the frontend needs.

## Setup

```ts
import { Model, column, BaseRepository, createEngine } from "tempest-db-js";

class Product extends Model {
  static tablename = "products";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  price = column.numeric(10, 2).notNull(); // → string (exact decimal)
  active = column.boolean().notNull();
}

const engine = createEngine("sqlite:///shop.db");
const products = new BaseRepository(Product, engine.session());
```

## Paginate

```ts
const page = await products.paginate({
  page: 1,
  pageSize: 20,
  orderBy: "price",      // typed column — "prices" won't compile
  ascending: false,      // most expensive first
  filters: { active: true, price: { gte: "10.00" } },
});

// page === {
//   items: ProductRow[],   // the 20 on the page
//   total: number,         // total matching the filter
//   page: 1,
//   pageSize: 20,
//   pages: number,         // Math.ceil(total / pageSize)
// }
```

!!! check "`orderBy` is checked at compile time"

    ```ts
    // ❌ error: "prices" is not a column of Product
    await products.paginate({ page: 1, pageSize: 20, orderBy: "prices", ascending: true });
    ```

    A typo in the order-by field becomes a compile error, not a `500` in production.

!!! info "The primary key breaks ties"

    Ordering by `price` with several products at the same price leaves the database free
    to return them in a different order for each page, and then one shows up twice and
    another never. So the primary key always goes at the end of the `ORDER BY`, in the
    same direction, and is the order you get when you pass no `orderBy`. It is only left
    out when the column is `unique().notNull()`, which cannot tie.

## Serving on an HTTP route

Since the structure of `PaginationResult` is JSON-safe, you can return it directly:

`page` and `pageSize` can come straight from the query string: `NaN` and infinity become the
default (1 and 20), a fraction is truncated, and the minimum is 1.

```ts
// pseudo-route (see the REST API example for a complete app)
async function listProducts(query: { page?: number; size?: number }) {
  return products.paginate({
    page: query.page ?? 1,
    pageSize: query.size ?? 20,
    orderBy: "name",
    ascending: true,
    filters: { active: true },
  });
}
```

!!! info "Same shape as the Python SDK"

    `PaginationFilter` mirrors `BasePaginationFilterSchema` and `PaginationResult` mirrors
    the `BasePaginationSchema<T>` of [`tempest-fastapi-sdk`](https://pypi.org/project/tempest-fastapi-sdk/).
    A client that already consumes a paginated Python backend **doesn't need to change anything**
    to consume a TS backend built with tempest-db-js.

## Cursor pagination

`paginate` uses `LIMIT/OFFSET` plus a `COUNT(*)`. On a large table that gets expensive
(the database scans and discards the offset) and it **shifts the boundary**: a row
inserted while the user reads pushes a record from page 2 to page 3, and they see it
twice.

`cursorPaginate` trades random access for stability:

```ts
let cursor: string | null = null;
do {
  const page = await orders.cursorPaginate({
    cursor,
    limit: 50,
    orderBy: "createdAt",
    ascending: false,
    filters: { status: "open" },
  });
  handle(page.items);
  cursor = page.nextCursor;   // null on the last page
} while (cursor !== null);
```

| | `paginate` | `cursorPaginate` |
| --- | --- | --- |
| Navigation | any page (`page: 7`) | next only |
| `COUNT(*)` | yes, per page | no |
| Under concurrent inserts | may repeat/skip | stable |
| Metadata | `total`, `pages` | `nextCursor` |

!!! info "The primary key is always the tie-break"

    Ordering only by `createdAt` with rows sharing the same instant puts the page
    boundary in the middle of the tie — and a row then falls out of the walk without
    ever being read. The primary key is appended as the last sort key, so the set is unique
    and the comparison is total. A composite key is appended in full. The exception is an
    ordering that already names a `unique().notNull()` column: it breaks every tie by
    itself, and the primary key stays out.

!!! info "PostgreSQL's `now()` has microseconds; a `Date` has milliseconds"

    The cursor carries the instant as the **database's own text**, never through a `Date`.
    Otherwise several rows written at the same `now()` would land before or after the
    boundary, and the walk would repeat the page or skip the rest.

!!! info "A column that accepts null"

    You can order by it: each row shows up once. The nulls sit where the database sorts
    them. In PostgreSQL, last in ascending order; in SQLite, first. On a large table,
    prefer ordering by a `notNull` column, because the extra condition for the nulls can
    keep the database from going straight to its place in the index.

### Ordering by more than one column

`orderBy` takes a list, most significant first:

```ts
await messages.cursorPaginate({
  cursor,
  limit: 50,
  orderBy: ["sentAt", "seq"],   // within one second, storage order decides
  filters: { room },
});
// WHERE "room" = $1 AND "sent_at" <= $2 AND ("sent_at" < $3 OR "seq" < $4)
// ORDER BY "sent_at" DESC, "seq" DESC
```

They all follow the direction of `ascending`. The bound standing alone on the first column
(`"sent_at" <= $2`) is what lets an index on `(room, sent_at, seq)` seek to the page
instead of reading everything before it again.

!!! tip "The cursor is opaque — and validated"

    It is base64 of the last page's ordering pair, not a disguised offset. A corrupted
    cursor, one from another version, or one produced under a **different `orderBy`**,
    throws `InvalidCursor` instead of silently building the wrong `WHERE`:

    ```ts
    await orders.cursorPaginate({ cursor: byCreatedAt.nextCursor, orderBy: "total" });
    // InvalidCursor: it does not carry "total" — the ordering changed between pages
    ```

    Do not persist cursors across a deploy that changes a route's default ordering.

## Recap

- `repository.paginate({ page, pageSize, orderBy, ascending, filters })`.
- `orderBy` is a typed column of the model — typo = compile error.
- The primary key completes the ordering, so no row repeats or goes missing between pages.
- Result: `{ items, total, page, pageSize, pages }`.
- Structure identical to `tempest-fastapi-sdk`'s `BasePaginationSchema<T>`.
- `cursorPaginate` for large tables: no `COUNT(*)`, stable boundary, opaque cursor.
