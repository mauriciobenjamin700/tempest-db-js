# Repository

`BaseRepository<Model>` is a **fully typed** CRUD + pagination layer over a model
and an async session — mirroring the `BaseRepository` from `tempest-fastapi-sdk`.
It's the data foundation of the future `tempest-ts-sdk`.

```ts
import { BaseRepository, createEngine } from "tempest-db-js";

const engine = createEngine("sqlite:///app.db");
const users = new BaseRepository(User, engine.session());
```

## CRUD

```ts
const user = await users.create({ name: "Ana", age: 30, active: true }); // created row
await users.createMany([{ name: "Beto", age: 40, active: false }]);

const one = await users.getById(user.id);          // throws RecordNotFound if absent
const maybe = await users.getByIdOrNull(999);       // null if absent
const first = await users.first({ active: true });  // row | null
const all = await users.list({ age: { gte: 18 } }); // always [] when nothing matches

await users.update({ id: user.id }, { age: 31 });   // number of affected rows
await users.delete({ active: false });              // number of affected rows
```

!!! check "404 convention honored"

    `getById` throws `RecordNotFound` when it doesn't find a match (single-record
    lookup). But collection methods (`list`) return **`[]`** when nothing matches —
    "no results" is success, not an error. Just like GitHub/Stripe/AWS.

## Count and existence

```ts
await users.count();                  // total
await users.count({ active: true });  // filtered total
await users.exists({ age: { gt: 65 } });
```

## Typed pagination

```ts
const page = await users.paginate({
  page: 1,
  pageSize: 20,
  orderBy: "age",        // typed column of the model
  ascending: false,
  filters: { active: true },
});
// { items: UserRow[], total, page, pageSize, pages }
```

`PaginationFilter` and `PaginationResult` mirror `BasePaginationFilterSchema` and
`BasePaginationSchema<T>` from the Python SDK, so the payload shape is the same
between the Python and TS backends.

## Extending

Subclass to add domain methods — the model types propagate:

```ts
class UserRepository extends BaseRepository<typeof User> {
  constructor(session: AsyncSession) {
    super(User, session);
  }

  activeAdults() {
    return this.list({ active: true, age: { gte: 18 } }); // Promise<UserRow[]>
  }
}
```

## Relations (typed eager-loading)

Declare relations with `hasMany`/`belongsTo` and load them with `loadRelations` — **one
query per relation** (no N+1). The result type is widened: `hasMany` becomes `Row[]`,
`belongsTo` becomes `Row | null`.

```ts
import { hasMany, belongsTo, loadRelations, select } from "tempest-db-js";

const users = await session.execute(select(User)).all();
const withPosts = await loadRelations(session, users, {
  posts: hasMany(() => Post, { localKey: "id", foreignKey: "userId" }),
});
withPosts[0].posts; // PostRow[]

const posts = await session.execute(select(Post)).all();
const withAuthor = await loadRelations(session, posts, {
  author: belongsTo(() => User, { localKey: "userId", foreignKey: "id" }),
});
withAuthor[0].author; // UserRow | null
```

!!! info "How keys are compared"

    By the stored value, not by `===`: an `integer` pointing at a `bigInteger` matches, and
    so do equal dates and bytes. A null key has no relation: it gives `[]` or `null`, with
    no query.

The rows have to carry the `localKey` column. If your projection left it out,
`loadRelations` throws, naming the one that is missing. Over 32 000 distinct keys the read
is split into more than one query, because of the driver's parameter limit.

## Composite primary keys

A model with more than one `primaryKey()` column is identified by **all** of them.
`getById` takes an object carrying the whole key:

```ts
class OrderLine extends Model {
  static override tablename = "order_lines";
  orderId = column.integer().primaryKey();
  lineNumber = column.integer().primaryKey();
  sku = column.varchar(40).notNull();
}

const lines = new BaseRepository(OrderLine, session);
const line = await lines.getById({ orderId: 1, lineNumber: 2 });
```

The same holds for active-record: `activeRecord(OrderLine, session).get({ orderId, lineNumber })`,
and `update`/`delete`/`reload` filter on the whole key.

!!! danger "A scalar for a composite key is an error, not half a key"

    ```ts
    await lines.getById(1);
    // Error: order_lines has a composite primary key (orderId, lineNumber);
    //        pass an object like { orderId, lineNumber } instead of a scalar.
    ```

    A scalar cannot say **which** key column it is. Before this threw, the filter went
    out with half the key (`WHERE orderId = 1`) and returned — or updated — the wrong
    row whenever the order had more than one line.

    An incomplete key (`{ orderId: 1 }`) throws too, naming the missing column.

A single-column key still takes the bare value (`getById(7)`) **and** the object
(`getById({ id: 7 })`).

## The methods beyond CRUD

| Method | What for |
| --- | --- |
| `existsExcluding(filters, key)` | uniqueness **on an update**: "does another row already use this e-mail?" |
| `bulkUpsert(rows, { conflictColumns, update? })` | batch `ON CONFLICT`; each row overwrites only the columns it carries |
| `bulkInsertIgnore(rows, { conflictColumns })` | batch insert that skips a repeated row, returning how many went in |
| `softDelete(key)` / `restore(key)` | the `withSoftDelete` mixin's other half |
| `deleteBatch(keys)` | `DELETE ... WHERE id IN (...)`, returning the count; a long list is split, in one transaction |
| `changesSince({ since, cursor, limit })` | delta sync for an offline client |

### `existsExcluding`

```ts
if (await users.existsExcluding({ email }, userId)) {
  throw new EmailTaken();
}
```

`exists({ email })` would find **the row being edited** and report a false conflict.

### `bulkUpsert`

```ts
await settings.bulkUpsert(rows, { conflictColumns: ["key"] });
```

Writing N rows, the new value cannot be a literal — each row has its own. So the `SET`
references the incoming row: `sql.excluded("col")`, which becomes `excluded."col"` on
PostgreSQL and SQLite and `VALUES(col)` on MySQL.

**Each row overwrites only the columns it carries.** The rows of a batch do not have to
share one shape:

```ts
await users.bulkUpsert(
  [
    { id: 1, name: "Ana" },   // writes the name; the age stays as it is
    { id: 2, age: 41 },       // writes the age; the name stays as it is
  ],
  { conflictColumns: ["id"] },
);
```

**The result is the one of writing the rows one by one, in the order you passed them.** When
a key comes more than once in the batch, the last row wins, column by column:

```ts
await users.bulkUpsert(
  [
    { id: 1, name: "Ana" },
    { id: 1, age: 41 },
    { id: 1, name: "Ana Lima" },
  ],
  { conflictColumns: ["id"] },
);
// one row stored: { id: 1, name: "Ana Lima", age: 41 }
```

Two keys are the same when the database stores the same value for both: `5` and `5n`,
`"1.5"` and `"1.50"`, two times of one day in a `date` column. A key with a `NULL` never
repeats. The list you get back has one row per row passed, in the same order, as it is once
the batch is written: in the example, all three are equal.

Underneath, one statement goes out per set of columns. A repeated key starts another one,
and so does the driver's parameter limit. More than one statement runs inside a transaction:
all of it is stored, or nothing.

!!! tip "A key only the database knows"

    A key written as a SQL expression, or left out with a default such as `sql.now()`, may
    equal any other, so its column does not count when rows are told apart. When it is the
    only conflict column, one statement goes out per row. Pass the value itself to go back
    to a few statements.

`update:` restricts which columns get overwritten, still within what each row carries.
Naming a column there that **no** row of the batch carries resets it to its default. A row
with nothing to overwrite comes back as it was stored.

### `bulkInsertIgnore`

```ts
const added = await messages.bulkInsertIgnore(rows, {
  conflictColumns: ["session", "messageId"],
});
```

For an importer or a webhook receiver, where seeing the same row twice is expected and the
first copy wins. The batch is split into statements that fit the driver's parameter limit,
inside one transaction when there is more than one: all of it is stored, or nothing.

!!! note "No signals"

    `preSave`/`postSave` do not fire here nor in `bulkUpsert`: the database is what skipped
    or overwrote each row, and the repository does not know which ones.

### A composed filter in any method

Every method that takes a filter accepts the object form **or** the result of
`and`/`or`/`not`/`col(...)`:

```ts
await users.count(or<UserRow>({ role: "admin" }, { age: { gt: 65 } }));
```

### `softDelete` / `restore`

They require the `deletedAt` column (from `withSoftDelete`). Without it they **throw**,
naming the mixin — rather than emitting SQL against a column that does not exist.

### `changesSince` — delta sync

```ts
let cursor: string | null = null;
let since = clientWatermark;             // null on the first sync
do {
  const page = await items.changesSince({ since, cursor, limit: 200 });
  apply(page.items);
  cursor = page.nextCursor;
  if (cursor === null) clientWatermark = page.serverTime;   // (1)!
} while (cursor !== null);
```

1. Persist **`serverTime`**, not the newest `updatedAt` you saw.

!!! danger "The watermark is `serverTime`, not the newest `updatedAt`"

    `updatedAt` says when the row was **written**; you only see it after the **commit**. A
    slow transaction commits rows with an old `updatedAt`, and using the newest value you
    received as the watermark would leave them in the gap between the two syncs — for good.

    `serverTime` is read **before** the first page and is the same on every page of the
    pull (the cursor carries it). On PostgreSQL it goes no further than the start of the
    oldest open transaction, so a row that one has yet to commit surfaces on the next pull.

!!! warning "Apply the rows as an upsert"

    A row can come in **more than one** pull; what does not happen is a row going missing.
    A transaction forgotten open on PostgreSQL holds the watermark back, and everything
    that changed since it started is sent again on every pull until it ends.

!!! note "How far the guarantee goes"

    - **PostgreSQL:** open transactions come from `pg_stat_activity`. An ordinary user only
      sees those of its own role; if other roles write to the table, grant yours
      `pg_read_all_stats`. A read replica does not show the primary's transactions: sync
      from the primary. Call it outside a `repeatable read` transaction, whose view of the
      data is older than the watermark.
    - **SQLite and MySQL:** the watermark is your process's clock. A transaction of
      **another** process that is open during the pull may commit rows older than it.
    - **SQLite with `DEFAULT CURRENT_TIMESTAMP`:** that text only has whole seconds. Rows of
      the same second as the watermark come back on the next pull, since there is no telling
      whether they are new. `sql.now()`, which `withTimestamps` uses, stores milliseconds.

!!! info "A deleted row comes back as a tombstone"

    With the soft-delete mixin, a deleted row **is returned**, with `deletedAt` set. That
    is how the client knows to drop its local copy; filtering deletions out would strand
    the row on the device forever.

!!! warning "`changesSince` wants an index"

    The query filters and orders by `updatedAt`. Without an index on that column every
    pull is a full scan.

## Multi-tenant: a scope you cannot forget

In a shared-schema database every row lives in the same table, and one forgotten
`WHERE tenantId = ?` leaks one customer's data to another. The problem is not the
predicate — it is that **every** query site has to remember it.

```ts
const docs = new TenantScopedRepository(Doc, session, {
  column: "tenantId",
  id: currentTenant,
});

await docs.list({ status: "open" });   // ... AND "tenantId" = ?
await docs.create({ title: "new" });   // tenantId filled in
```

The predicate joins **every** read — `list`, `first`, `exists`, `count`, `getById`,
`paginate`, `cursorPaginate`, `update`, `delete`, `bulkUpsert` — because those methods go through a
single scoping point (`scopeFilters`), not because each one remembers.

!!! danger "Another tenant's row is "not found", not "forbidden""

    `getById` of another customer's row raises `RecordNotFound` — the same as a row that
    does not exist. Telling the two apart would already be a leak: it would confirm that
    the id exists somewhere else.

!!! warning "Writing another tenant **throws**"

    ```ts
    await docs.create({ id: 5, tenantId: 2, title: "x" });
    // Error: Refusing to write docs.tenantId = 2 from a repository scoped to 1
    ```

    Silently overwriting it would turn a caller's bug into data that looks deliberate.
    `update` follows the same rule: `update({ id: 5 }, { tenantId: 2 })` throws, and the row
    does not change tenant.

!!! info "The filter is added to, never replaced"

    Passing `{ tenantId: other }` in a filter yields a contradiction that matches nothing
    — not a window into the other tenant.

A model without the tenant column makes the constructor throw: a scope that silently
matches nothing is worse than no scope at all.

## Recap

- `new BaseRepository(Model, session)` — typed CRUD + pagination.
- `getById` throws `RecordNotFound`; `list` returns `[]` (404 convention).
- Composite keys: `getById({ ... })` with the whole key; a scalar throws.
- `paginate` returns items + metadata, with a typed `orderBy`.
- `PaginationFilter`/`PaginationResult` aligned with `tempest-fastapi-sdk`.
