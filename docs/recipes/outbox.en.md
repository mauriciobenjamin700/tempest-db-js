# Transactional outbox

A handler that **writes a row** and **publishes an event** cannot do both safely as two
independent operations:

- die after the commit and before the publish → the event is lost;
- die after the publish and before the commit → a phantom event pointing at a row that
  never existed.

The outbox fixes it by writing the business row **and** an event row in the **same
transaction**. Either both commit or neither does. A separate relay reads what is pending
and publishes it; the broker can be down for minutes and the events wait in the table.

## The model

```ts
import { outboxModel } from "tempest-db-js";

class OutboxEvent extends outboxModel("outbox") {}
```

Columns: `id`, `topic`, `payload`, `status` (`pending`/`sending`/`sent`/`failed`),
`attempts`, `availableAt`, `createdAt`, `sentAt`, `lastError`.

## Writing (the handler's side)

```ts
await session.transaction(async () => {
  const order = await orders.create(data);
  await outbox.publish({ topic: "order.created", payload: { id: order.id } });
});
```

!!! info "Atomicity comes from `transaction()`, not from a new mechanism"

    `publish()` deliberately does **not** open its own transaction: both repositories use
    the same session, and `transaction()` is re-entrant. A `saveWithOutbox` method would
    be a second way to do the same thing.

## Publishing (the relay's side)

```ts
const batch = await session.transaction(async (tx) =>
  new OutboxRepository(OutboxEvent, tx).claim(50),
);

for (const event of batch) {
  try {
    await broker.publish(event.topic, event.payload);
    await outbox.markSent([event.id]);
  } catch (error) {
    await outbox.markFailed(event.id, error, { retryInMs: 30_000 });
  }
}
```

`claim` uses `FOR UPDATE SKIP LOCKED` over a subquery: two relays running at once take
**disjoint** batches instead of fighting over the same rows. The `attempts` counter is
incremented **on claim**, so a row carries its own history — which is what a dead-letter
policy reads.

## A claim is a lease

A relay that dies with a batch in hand calls neither `markSent` nor `markFailed`. So a
claim holds for a while: once the lease (`leaseMs`, 5 minutes by default) runs out with
no answer, the next `claim` hands the event out again.

```ts
await outbox.claim(50, { leaseMs: 60_000 });   // one minute for the whole batch
```

!!! warning "The lease covers the batch, not the event"

    It starts at the `claim` and holds for all of its events. Pick a value longer than
    publishing the whole batch takes: a relay that is merely slow loses its events to
    another one, and they go out twice.

`markFailed` only changes an event in `pending` or `sending`, and returns `0` otherwise.
A late failure from a relay that lost its lease therefore does not bring back an event
another relay has already published.

!!! warning "`claim` does not exist on SQLite"

    SQLite has no row locking, so `forUpdate` throws there — the project's policy is an
    explicit error, not a silent fallback. In a single-process relay, use `pending()` and
    your own `update`.

    `pending()` returns **only** `pending` events: without `claim` there is no lease to
    bring back what was left in `sending`. When your relay starts, nothing else is being
    sent, so that is the moment to recover it:

    ```ts
    await outbox.update({ status: "sending" }, { status: "pending" });
    ```

!!! danger "Publishing is *at least once*"

    The relay can publish and die before `markSent`. The event goes out again when the
    lease runs out. Consumers must be **idempotent** — that is a property of the pattern, not a
    limitation of this implementation.

!!! tip "Backoff and dead letters"

    `markFailed(id, error, { retryInMs })` returns the row to `pending` only after the
    delay; `{ permanent: true }` marks it `failed` and stops retrying. With `attempts` on
    the row, `WHERE attempts >= 10` is your dead-letter queue.

## Recap

- `outboxModel(table)` gives the schema; `OutboxRepository` gives the relay.
- Write the event and the business row in the same `transaction()`.
- `claim` → publish → `markSent`, or `markFailed` with backoff.
- Two concurrent relays take disjoint batches (PostgreSQL).
- A claim runs out after `leaseMs`, and a dead relay's event is handed out again. 🚀
