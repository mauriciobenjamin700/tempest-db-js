# Unit of work and identity map (opt-in)

The package's default stays what it was: **a row is a plain object**, and a write happens
when you ask. This is the other model, for code that prefers it: load, mutate, and let a
single `flush()` work out the statements.

```ts
const uow = session.unitOfWork();

const ana = await uow.get(User, 1);
const same = await uow.get(User, 1);    // (1)!

ana.visits += 1;
uow.add(Post, { id: 10, userId: 1, title: "new" });

await uow.flush();                       // (2)!
```

1. **The same instance** — and no second query.
2. One transaction: inserts, then updates, then deletes.

## What it buys

| | Without a unit of work | With |
| --- | --- | --- |
| Loading a row twice | two objects that can drift apart | **one** object |
| Ten mutations | ten round trips | the statements the changes require, in one commit |
| Updates | you pick the columns | only what actually changed |

## `Tracked<Row>` in the type

`get()` returns `Tracked<Row>` — the row's own shape, plus a brand. A function requiring
`Tracked<Row>` will not take a loose object that nothing will ever flush:

```ts
function scheduleLater(row: Tracked<UserRow>): void { /* ... */ }
scheduleLater(await uow.get(User, 1));   // ok
scheduleLater(await users.getById(1));   // ❌ compile error
```

!!! info "The diff is by value, not by reference"

    Each column is compared by what it **stores**: reassigning the same instant is not a
    change, and changing an object from the inside (`doc.meta.tags.push("x")`,
    `doc.seenAt.setTime(0)`) is one. The same goes for a `customType`, compared by the
    value of its `toDb`.

## After a flush, the object holds what the database stored

The columns you did not give are filled in: the database's default on an insert, a
refreshed `updatedAt` on an update, the result of a SQL expression.

```ts
const post = uow.add(Post, { id: 10, userId: 1, title: "new" });
await uow.flush();
post.createdAt;                          // the database's default

post.views = sql.raw("views + 1") as never;
await uow.flush();
post.views;                              // 1, not the expression
```

What gets written is decided **when `flush()` starts**. Whatever you change while it runs
stays on the object and goes out with the next one. A second `flush()` of the same unit
of work before the first one ends throws, and so does a second `add` under a key that is
still waiting to be written: one of the two rows would be lost.

## Changing the primary key

It works like any column: the `UPDATE` finds the row by the key it was loaded with, and
after the flush `get()` finds it by the new one.

```ts
ana.id = 7;
await uow.flush();                       // UPDATE ... SET id = 7 WHERE id = 1
await uow.get(User, 7) === ana;          // true
```

To swap a row for another one under the same key, `remove()` the old one and `add()` the
new one: the flush deletes before it inserts.

!!! warning "The order is inserts → updates → deletes, not a topological sort"

    That order keeps a foreign key satisfied when a new parent and its children are
    flushed together. It is **not** a dependency sort: a graph that needs one should be
    flushed in stages.

!!! danger "A failure mid-flush takes the whole flush with it"

    Everything runs in one transaction. A failing statement rolls the set back, and the
    tracked state is left **untouched** — fix it and call `flush()` again.

!!! warning "A rollback after the flush"

    A `flush()` inside a `transaction()` of yours joins it. If that transaction rolls back
    **after** the flush, the objects are ahead of the database: call `clear()` and load
    them again.

!!! tip "Explicit scope"

    One `unitOfWork()` per request, per job, per use case. Nothing global, nothing shared
    between requests. `clear()` forgets everything without writing.

## Recap

- `session.unitOfWork()` → an identity map plus a change log.
- `get`/`track`/`add`/`remove`, and one `flush()` in a transaction.
- An update writes **only** what changed; nothing changed ⇒ no statement.
- After a flush, the object holds the stored values, defaults included.
- The plain-object default path is untouched. 🚀
