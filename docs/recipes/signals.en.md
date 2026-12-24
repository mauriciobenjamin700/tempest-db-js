# Repository signals

React to persistence — bust a cache, enqueue an event, sync a search index, write an
audit row — without wrapping **every** call site by hand. The one call site somebody
forgets is the bug.

```ts
import { onSignal } from "tempest-db-js";

onSignal(User, "postSave", async ({ row, session }) => {
  await cache.del(`user:${row.id}`);
});
```

## The four points

| Signal | When | What `row` carries |
| --- | --- | --- |
| `preSave` | before the INSERT/UPDATE | what you passed (insert) or the row with the patch applied (update) |
| `postSave` | after | the **stored** row — generated id included |
| `preDelete` | before the DELETE | the row as it was; the last chance to see it |
| `postDelete` | after | the same image, for each row the DELETE removed |

They fire on `BaseRepository`'s `create`, `createMany`, `update` and `delete` — **per
row**, even in a batch.

## What changed: `previous`

On an `update`, the payload of `preSave` and `postSave` also carries `previous`: the row
as it was. Comparing the two sides needs no `SELECT` of your own:

```ts
onSignal(Order, "postSave", async ({ row, previous }) => {
  if (previous && previous.status !== row.status) {
    await notify(row.id, previous.status, row.status);
  }
});
```

`postSave` fires for the rows the `UPDATE` **wrote**, even when they no longer match the
filter: `update({ status: "open" }, { status: "closed" })` reports every closed order.

!!! note "When `previous` is missing"

    Inserts and deletes have none. On an update it is read by a `SELECT` before the write
    and paired by primary key — also when the key changes to a literal value. On
    `postSave` it is missing when the row only came to match the filter between the read
    and the write, or when the key was changed by a SQL expression.

## Vetoing a write

```ts
onSignal(Order, "preSave", ({ row }) => {
  if (row.total < 0) throw new ValidationError("negative total");
});
```

A handler that throws on `preSave`/`preDelete` **stops the write**: the error reaches the
caller. It is not a suggestion — a veto that could be swallowed would not be a veto.

## Handlers run inside your transaction

The payload carries the **same** session the write used, so a handler that writes commits
with it:

```ts
onSignal(Order, "postSave", async ({ row, session }) => {
  await new BaseRepository(OutboxEvent, session).create({ topic: "order.created", ... });
});

await session.transaction(async () => {
  await orders.create(order);   // row and event, or neither
});
```

!!! info "No handler, no cost"

    `update`/`delete` take a **filter**, not a row — handing the row to a handler means
    reading it first. That extra `SELECT` only happens when a handler is registered
    (`hasHandlers`), so code that does not use signals pays nothing. The "after" side
    comes from the write's own `RETURNING`; MySQL has none, so there the rows are read
    again by key.

!!! warning "`activeRecord` does not fire them"

    Signals live on `BaseRepository`'s path. `activeRecord` writes through the builders
    directly and does **not** fire them — if you mix the two, route the observable writes
    through the repository.

!!! tip "Clear between tests"

    A registered handler is global and lives until the process exits. `clearSignals()`
    (or `clearSignals(Model)`) in an `afterEach` keeps one test from seeing another's
    handler.

## Recap

- `onSignal(Model, signal, handler)` returns the function that unregisters it.
- `preSave`/`preDelete` throwing **vetoes** the write.
- On an update, `previous` is the row as it was.
- The handler gets the write's session, so it joins the transaction.
- `hasHandlers` is what keeps the cost at zero for everyone else. 🚀
