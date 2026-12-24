# Insert, update, delete

Reading is half the story. Now let's **write** — and see how tempest-db-js uses the type
system to prevent a classic mistake: wiping a whole table by accident.

## INSERT

`insert(Model).values(...)` is typed by `InferInsert` (remember the
[Models](models.md) page: PK and defaults are optional):

```ts
import { insert } from "tempest-db-js";

insert(User).values({ name: "Ben", age: 30, nickname: null });
```

Missing a required column? Compile error:

```ts
// ❌ error: `age` is required
insert(User).values({ name: "Ben", nickname: null });
```

### Insert multiple rows

`values` accepts a single row or an array:

```ts
insert(User).values([
  { name: "Ana", age: 22, nickname: null },
  { name: "Beto", age: 41, nickname: "B" },
]);
```

### `undefined` is a column left out

A key whose value is `undefined` counts as **not given**, in `values()`, in `set()` and in
the patch of an [upsert](../recipes/upsert.md). That is what lets an optional field of a
request go straight in:

```ts
insert(User).values({ name: input.name, age: input.age, role: input.role });
// input.role is undefined → the column is not named, and takes its default

update(User).set({ name: input.name, nickname: input.nickname }).where({ id });
// input.nickname is undefined → the stored nickname stays
```

To write `NULL`, say `null`. A row with nothing given inserts a row of defaults
(`INSERT ... DEFAULT VALUES`); a `set()` with nothing given throws.

### `.returning()` — get back what was inserted

Without `returning`, the execution result is the **number of affected
rows**. With `returning`, it's the row (or a projection of it):

```ts
// full row
const full = insert(User)
  .values({ name: "x", age: 1, nickname: null })
  .returning();
// inferred result: UserRow

// only some columns
const onlyId = insert(User)
  .values({ name: "x", age: 1, nickname: null })
  .returning(["id"]);
// inferred result: { id: number }
```

## UPDATE — and the safety guard

`update(Model).set(...)` defines the columns to change (partial — only the ones you
pass get changed):

```ts
import { update } from "tempest-db-js";

update(User).set({ age: 31 }).where({ id: 1 });
```

`set` validates the columns:

```ts
// ❌ error: `bogus` is not a column
update(User).set({ bogus: 1 });
```

### The typed guard against full-table writes

Here's the important part. An `UPDATE` **without a `WHERE`** changes **all the rows**
— almost always an accident. tempest-db-js models this **in the type**: an update starts
in the `Guarded = false` state and only becomes **executable** after a `.where(...)`:

```ts
const safe = update(User).set({ age: 31 }).where({ id: 1 });
//    ^ Guarded = true  → session.execute accepts it

const unsafe = update(User).set({ age: 0 });
//    ^ Guarded = false → session.execute will REJECT it at compile time
```

Really need to update the whole table? Say so **explicitly** with `.unguarded()` —
it makes it obvious in code review that it was intentional:

```ts
const all = update(User).set({ age: 0 }).unguarded();
//    ^ Guarded = true  → allowed, but on purpose
```

!!! danger "Why this matters"

    `UPDATE users SET age = 0` without a `WHERE` zeroes out everyone's age. In other
    ORMs that compiles without complaint. In tempest-db-js, you either filter with
    `.where()` or declare `.unguarded()` out in the open — there's no silent path to
    disaster.

The compiler sees that a `where` is there, not what is in it. A filter built at runtime
can come out empty, and an empty filter matches every row — so that is caught when the
statement is compiled:

```ts
const filters: { id?: number } = {};
await session.execute(del(User).where(filters)).rowsAffected();
// ❌ throws: DELETE on "users": the where() given matches every row, …
```

`repo.update({}, …)` and `repo.delete({})` throw for the same reason. To clear a table,
say so: `session.execute(del(User).unguarded())`.

## DELETE — same guard

`del(Model)` (the name is `del` because `delete` is a reserved word in JS) follows
exactly the same rule:

```ts
import { del } from "tempest-db-js";

del(User).where({ id: 1 });        // ✅ guarded, safe
del(User).unguarded();             // ✅ deletes everything, but on purpose
del(User);                         // ⚠️ Guarded = false → execution rejected
```

`returning` also works on delete:

```ts
const removed = del(User).where({ id: 1 }).returning(["name"]);
// inferred result: { name: string }
```

## Writes that read another table

### `INSERT ... SELECT`

```ts
await session
  .execute(
    insert(ArchivedOrder).fromSelect(
      ["id", "total"],
      select(Order, ["id", "total"]).where({ createdAt: { lt: cutoff } }),
    ),
  )
  .rowsAffected();
```

The rows **never pass through the Node process**. Archiving a million orders is one
statement, not a million round trips.

Columns are paired **by name**, whatever order the query projects them in, and the query
has to project exactly the target columns. To fill a column from one with another name, or
from an expression, use `.compute()`:

```ts
insert(ArchivedOrder).fromSelect(
  ["id", "total", "archivedAt"],
  select(Order, ["id"]).compute({ total: col("amount"), archivedAt: val(new Date()) }),
);
```

It takes `.onConflictDoNothing()` and `.onConflictDoUpdate()` like any insert.

### `UPDATE ... FROM`

```ts
update(Order)
  .set({ tier: col("c.tier") })     // (1)!
  .from(Customer, "c")
  .where({ customerId: col("c.id") });   // (2)!
```

1. `set()` now takes a **column reference**, not only a value or `sql.raw`.
2. The join condition goes in `where`, where SQL wants it.

A bare name (`customerId`) is always a column of the table being written, even when the
other table has one with the same name; `.returning()` gives back that table's row only.

### `DELETE ... USING`

```ts
del(Order).using(Customer, "c").where({ customerId: col("c.id"), "c.banned": true });
```

!!! warning "Not every database has all three"

    | | PostgreSQL | SQLite | MySQL |
    | --- | --- | --- | --- |
    | `INSERT ... SELECT` | ✅ | ✅ | ✅ |
    | `UPDATE ... FROM` | ✅ | ✅ (3.33+) | **error** |
    | `DELETE ... USING` | ✅ | **error** | **error** |

    Where it does not exist the compiler **throws**, with the alternative in the message —
    on SQLite, `where({ id: { in: select(Other, ["id"]).asSubquery("id") } })`. Emitting
    the clause anyway would be a server error; dropping it would change **which rows** get
    written.

## Recap

- `insert(Model).values(...)` — typed by `InferInsert`; accepts 1 or N rows.
- `.returning()` → full row; `.returning([cols])` → `Pick`.
- `update(Model).set(...)` validates the columns; it's partial.
- **Typed guard**: `update`/`del` only execute after an explicit `.where()` or
  `.unguarded()` — an accidental full-table write becomes a compile error.
- `del` is `delete` (a reserved word).

Now that you know how to build every query, let's **execute them** against a real
database. 👉 **[Running queries](execution.md)**
