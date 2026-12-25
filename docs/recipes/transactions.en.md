# Transactions and savepoints

**Problem:** some operations only make sense **together** — debiting one account and
crediting another, creating an order and decrementing stock. If the second one fails, the
first **cannot** be left standing.

**Solution:** `engine.transaction(fn)` runs your block inside a transaction: **commit** if
everything succeeds, automatic **rollback** if anything throws. For a partial rollback,
there's `beginNested` (savepoints).

## The theory in one sentence

`transaction(fn)` does `BEGIN`, runs `fn`, and then `COMMIT` — but if `fn` throws, it does
`ROLLBACK` and re-throws the error. You never have to remember to close the transaction by
hand.

## All or nothing

```ts
import { createEngine, insert, update } from "tempest-db-js";

const engine = createEngine("sqlite:///bank.db");

await engine.transaction(async (tx) => {
  await tx.execute(update(Account).set({ balance: 90 }).where({ id: 1 }));
  await tx.execute(update(Account).set({ balance: 110 }).where({ id: 2 }));
  // reached here without throwing → automatic COMMIT
});
```

If the second line throws (insufficient balance, constraint violation, etc.), the
**first one is undone** — both accounts return to their previous state.

!!! danger "Don't silently swallow the error inside the block"

    The rollback is triggered by the **exception propagating out** of `fn`. If you
    `try/catch` everything in there and swallow the error, `transaction` thinks it
    succeeded and does a **commit**. Let the error bubble up (or re-throw it) when you
    want to abort.

    On **PostgreSQL** there is nothing to commit: after the first statement that fails
    the server refuses the rest, and answers `COMMIT` with a rollback. `transaction()`
    then throws `TransactionError`, with that first error as its `cause`. To carry on
    after a failure you expect, run the statement inside `beginNested`.

    **SQLite** and **MySQL** end a transaction on their own too: for a deadlock, a full
    disk, an `INSERT OR ROLLBACK`. Whatever ran next would be saved by itself, so the
    block refuses every statement after that with `TransactionError`, and the failure that
    ended the transaction comes in `cause`. To try again, run the whole block.

## Savepoints: partial rollback

`beginNested` creates a **savepoint** — a sub-transaction that can roll back on its own
without taking down the outer transaction. Useful for "try this; if it fails, carry on
without it":

```ts
await engine.transaction(async (tx) => {
  await tx.execute(insert(Order).values({ userId: 1, total: "100.00" }));

  try {
    await tx.beginNested(async (sp) => {
      await sp.execute(insert(Coupon).values({ orderId: 1, code: "INVALID" }));
      // if this violates a constraint, only THIS savepoint rolls back
    });
  } catch {
    // the coupon failed, but the order is still standing — we carry on without a discount
  }

  await tx.execute(update(Order).set({ status: "confirmed" }).where({ id: 1 }));
  // COMMIT: order created + confirmed; coupon discarded
});
```

### Several savepoints at once

```ts
await engine.transaction(async (tx) => {
  const saves = lines.map((line) =>
    tx.beginNested((sp) => sp.execute(insert(Item).values(line)).one()),
  );
  const outcomes = await Promise.allSettled(saves); // (1)!
  await report(tx, outcomes);
});
```

1. `allSettled`, not `all`: with `all`, the first failure moves on while the other lines
   are still running.

The savepoints of a connection are a **stack**: undoing one undoes everything that ran
after it was opened, whoever ran it. So they run **one after another**, in the order they
were asked for, and only the one that failed is undone. For the same reason, while a
savepoint is open:

| Statement | What happens |
| --- | --- |
| from the body of the savepoint, through any session of the transaction | runs right away |
| asked on `sp`, wherever it comes from | runs right away |
| from the rest of the transaction | waits for the savepoint to end |

!!! danger "A savepoint cannot wait for work from outside of it"

    A statement started **outside** of the savepoint is in line, waiting for it to end. If
    the body of the savepoint `await`s it, each one waits for the other forever. It shows
    up with a query batcher (such as DataLoader) shared by the code inside and the code
    outside: the batched query belongs to whoever started it. Create the batcher inside
    the savepoint, or await the query before opening it.

!!! warning "Await every `beginNested`"

    If the transaction, or the savepoint around, ends with a savepoint still running, it
    is undone and throws `TransactionError`: half of it cannot be saved. `sp` stops
    working when the savepoint ends, like `tx`.

    When a savepoint **cannot** be undone (the connection dropped, for example), the whole
    transaction is not saved either: the commit throws `TransactionError`, with the reason
    in `cause`.

!!! info "Sync has transactions too"

    On synchronous SQLite (`createSyncEngine`), `engine.transaction((tx) => { ... })`
    works the same way — without `await`. Great for seeds and scripts.

    ```ts
    sync.transaction((tx) => {
      tx.execute(insert(User).values({ name: "seed", age: 1, nickname: null }));
    });
    ```

    Giving it an `async` function throws `TransactionError` and undoes the block: the
    commit would happen at the first `await`, with half of the work still to do.

## Nested blocks: a single COMMIT

`transaction()` is **re-entrant**. A block opened inside another one, on the same
session, joins the outer one: one `BEGIN`, one `COMMIT`, and an inner failure takes the
whole thing down.

```ts
const session = engine.session();
const orders = new BaseRepository(Order, session);
const items = new BaseRepository(Item, session);

await session.transaction(async () => {
  await orders.create({ id: 1, total: 10 });   // no COMMIT here
  await items.createMany(lines);               // nor here
});                                            // one COMMIT at the end
```

That is what makes a service orchestrating several repositories work: they all hold the
**same session**, so they all see the same open block. Without re-entrancy, the second
`transaction()` would issue a `BEGIN` inside another one.

```ts
session.transactionDepth;   // 0 outside, 1 in the block, 2 when nested
session.inTransaction;      // boolean
```

!!! danger "Nested is not recoverable — a savepoint is"

    A failure in a nested block **takes the whole block down**, including the outer
    work. To recover from an inner failure without discarding the rest, use
    `beginNested`, which is a real `SAVEPOINT`:

    ```ts
    await session.transaction(async (tx) => {
      await orders.create(order);                       // survives
      await tx.beginNested(async (sp) => {
        await risky(sp);                                // only this rolls back
      }).catch(logAndContinue);
      await audit.create(entry);                        // keeps running
    });
    ```

    `beginNested` needs an open block: outside of a transaction it throws
    `TransactionError`, on every database.

## Who takes part in the block

The block belongs to **the code it calls**, not to the `session` object. Everything `fn`
runs, however deep, uses the block's connection when it goes through the session the
block was opened on: a repository, an outbox, the audit log, a signal handler.

Two requests can share one session at the same time. Each opens its own block, and the
rollback of one does not touch the work of the other.

| Inside the block you use | What happens |
| --- | --- |
| `tx`, the session you received | runs in the block |
| the session the block was opened on | runs in the block |
| another session, on PostgreSQL or MySQL | runs **outside**, on another pooled connection |
| another session, on SQLite | runs in the block: there is a single connection |

!!! warning "`tx` only works inside the block"

    Keeping `tx` and using it after the end throws `TransactionError`. The usual case is
    a `Promise.all` where one part fails: the block rolls back right away, and the part
    still running gets the error on its next statement instead of writing outside of the
    transaction. Await everything the block starts.

!!! info "On async SQLite, one block at a time"

    There is a single connection, so the block holds it until it ends, and whoever is
    outside waits in line, in order of arrival. Nobody waits inside the block. The one
    thing you cannot do there is open a second, **independent** transaction
    (`engine.transaction` inside `engine.transaction`): it would wait for itself, so it
    throws `TransactionError`. Use `tx.transaction` to join, or `tx.beginNested` for a
    savepoint.

    For the same reason, do not make the block wait for work another request does on the
    same engine: that request is in line, waiting for the block. The same goes for a
    savepoint and the rest of its transaction, on
    [every database](#several-savepoints-at-once).

## Isolation level

The level is requested on the block, not on the engine:

```ts
await session.transaction(
  async (tx) => {
    await claimBatch(tx);
  },
  { isolation: "serializable" },
);
```

| Level | PostgreSQL | SQLite | MySQL |
| --- | --- | --- | --- |
| `read uncommitted` | accepted (behaves as `read committed`) | **error** | accepted |
| `read committed` | default | **error** | accepted |
| `repeatable read` | accepted | **error** | default |
| `serializable` | accepted | the only one it has | accepted |

SQLite runs one writer at a time, so the only level it has **is** serializable — there
is no syntax to ask for another and no weaker level to fall back to. Asking for one
**throws**, because a caller who wrote `repeatable read` was reasoning about a
guarantee.

### Read-only blocks

```ts
await session.transaction(async (tx) => report(tx), { readOnly: true });
```

`BEGIN ... READ ONLY` on PostgreSQL, `START TRANSACTION READ ONLY` on MySQL: the
**database** refuses the write, not the application. SQLite throws — `PRAGMA query_only`
is per connection, not per transaction.

!!! danger "Serializable returns errors, and the error is normal"

    Under `serializable` PostgreSQL aborts one of two concurrent transactions with
    `could not serialize access` (SQLSTATE `40001`). That is not a bug: it is the
    database saying the pair would violate serializability. **The caller must retry** —
    without a retry, `serializable` only trades wrong data for an error.

!!! warning "Characteristics belong to the outermost block"

    Isolation is fixed when the transaction opens. Requesting it on a nested block
    (which joins the outer one) throws, rather than pretending it was applied.

## Recap

- `engine.transaction(fn)` → `COMMIT` on success, `ROLLBACK` if `fn` throws.
- Let the error **propagate** to abort — swallowing the error causes an unwanted commit.
- `tx.beginNested(fn)` → savepoint; rolls back only the sub-transaction.
- Savepoints asked for together run one after another; the rest of the transaction waits.
- Repositories on the outer session take part in the block; another request does not.
- Once the block ended, `tx` stops working.
- Works for async (`createEngine`) and sync (`createSyncEngine`).
