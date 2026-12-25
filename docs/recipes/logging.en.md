# Query logging and errors with context

See the SQL that runs, and know exactly which query failed.

## Logging every query

Pass `onQuery` in the engine options — it's called per statement, with the SQL
and the bound params:

```ts
import { createEngine } from "tempest-db-js";

const engine = createEngine("sqlite:///app.db", {
  onQuery: ({ sql, params }) => {
    console.debug(sql, params);
  },
});
```

The hook fires for **every** session statement: `execute`, `stream`, and the
`BEGIN`/`COMMIT`/`SAVEPOINT` of transactions.

!!! warning "The logger never breaks a query"

    If your `onQuery` throws, or is `async` and rejects, the error is **swallowed** —
    logging never brings execution down. Don't rely on it for business logic.

!!! tip "Tracing / metrics"

    `onQuery` is the place to measure latency (stamp time, correlate by SQL),
    count queries per request, or feed a tracer.

## Duration: `onQueryEnd`

`onQuery` fires **before** the statement runs, so it cannot time anything. Its other
half is `onQueryEnd`, which fires afterwards with what the driver took:

```ts
const engine = createEngine("postgresql://app@localhost/app", {
  onQueryEnd: ({ sql, durationMs, rowCount, error }) => {
    metrics.histogram("db.query.ms", durationMs, { failed: error !== undefined });
    if (durationMs > 200) logger.warn({ sql, durationMs, rowCount }, "slow query");
  },
});
```

| Field | What it carries |
| --- | --- |
| `sql` / `params` | the same ones `onQuery` announced |
| `durationMs` | the driver's wall-clock time |
| `rowCount` | rows returned (SELECT/`RETURNING`) or affected (writes) |
| `error` | the driver's error, when the statement failed |

### A slow-query log in one line

```ts
createEngine(url, {
  slowQueryMs: 200,
  onQueryEnd: ({ sql, durationMs }) => logger.warn({ sql, durationMs }, "slow query"),
});
```

With `slowQueryMs` the hook is called only for statements crossing the threshold — the
cheapest slow-query log there is, with no APM agent.

!!! info "It fires on failure too"

    A failing statement calls `onQueryEnd` with `error` set and `rowCount: 0`. The slow
    statement that **also fails** is exactly the interesting one, and a hook that only
    saw the happy path would miss it.

!!! tip "`stream()` is measured until the iteration ends"

    For a stream, the time spans from compilation to the last row consumed — which is
    what answers "why is this page slow". `rowCount` carries how many rows came out.

Like `onQuery`, an error thrown inside `onQueryEnd` is swallowed: logging never breaks
the query.

## Errors carry the failing SQL

When the driver rejects a statement, tempest-db-js throws `QueryExecutionError` —
with the SQL and params attached, instead of an opaque driver message:

```ts
import { QueryExecutionError, insert } from "tempest-db-js";

try {
  session.execute(insert(User).values({ id: 1, name: "dup" }));
  session.execute(insert(User).values({ id: 1, name: "dup" })); // duplicate PK
} catch (err) {
  if (err instanceof QueryExecutionError) {
    console.error(err.message); // includes "SQL: INSERT INTO ... parameters: 2"
    err.sql;    // the exact SQL that failed
    err.params; // the bound params, in order
    err.cause;  // the original driver error
  }
}
```

The `message` has the SQL and how many parameters it took, never their values: it is
what reaches the log and the error tracker, and the parameters of a sign-up are an email
and a password hash. The `params` prop has them, for you to log only what you may.

!!! warning "What the driver writes"
    The database's own message comes first in `message`, and some of them quote a value:
    MySQL answers a duplicate with `Duplicate entry 'ana@example.com' for key ...`.

## Server-side notices (`onNotice`)

PostgreSQL emits a `NOTICE` for perfectly ordinary things — `CREATE TABLE IF NOT
EXISTS` on a table that exists, `DROP ... IF EXISTS` on one that does not, a
constraint whose index it creates for you. Every migration runner hits this.

The `postgres.js` driver prints those notices with `console.log` by default, which
drops a nine-line object into **your service's stdout**, in the middle of its
structured log, on every boot. tempest-db-js **silences** them by default and
gives you the hook:

```ts
const engine = createEngine(url, {
  onNotice: (notice) => logger.debug({ pg: notice }, "postgres notice"),
});
```

!!! info "Silence is the default on purpose"

    Writing to the host process's stdout is the application's decision, not a
    library's. Without `onNotice` the notice is dropped; with it, you choose the
    level, the shape and the destination.

An error thrown inside `onNotice` is swallowed, like `onQuery`.

## Driver options (`driverOptions`)

For what the typed layer does not model — postgres.js's `connection`, `types`,
`transform`, `ssl`, mysql2's own settings, `node:sqlite`'s `readOnly`:

```ts
const engine = createEngine(url, {
  pool: { size: 10 },
  driverOptions: { ssl: "require", transform: { undefined: null } },
});
```

`driverOptions` is applied **last** and wins over everything the library derives
(`pool` and `onNotice` included) — it is an escape hatch, so it gets the last
word.

## Why is this query slow? `engine.explain`

Timing says **that** it is slow; the plan says **why**. Instead of copying SQL out of a
log into psql — and hoping the parameters match — wrap the block:

```ts
const report = await engine.explain(async (session) => {
  await new BaseRepository(Order, session).paginate({ filters: { status: "open" }, page: 3 });
});

console.log(report.summary());
for (const plan of report.plans) {
  console.log(plan.sql, plan.params, plan.summary());
}
```

The block gets a **recording** session: the plans come from the statements and the
parameters the code actually used. `transaction()` in there works as usual; `BEGIN`,
`COMMIT` and savepoints have no plan and are left out of the report.

| | PostgreSQL | SQLite |
| --- | --- | --- |
| Prefix | `EXPLAIN (FORMAT JSON)` | `EXPLAIN QUERY PLAN` |
| `analyze: true` | `EXPLAIN (FORMAT JSON, ANALYZE)` | **error** — it does not exist |

!!! danger "`analyze: true` **executes** the statement"

    That is how it measures. Which is why it is refused for anything that is not a read —
    analyzing an `UPDATE` would apply it a second time. An `INSERT`, `UPDATE`, `DELETE` or
    `MERGE` inside a `WITH` counts, and so does `SELECT … INTO`.

    The measuring happens in a read-only transaction, so the server refuses what the text
    does not show, such as a function that writes. The exception is a statement with
    `FOR UPDATE`/`FOR SHARE`, which a read-only transaction does not allow: there, only the
    text is checked.

    To explain only the reads of a mixed block, pass `{ filter: isReadOnlyStatement }`.

!!! warning "A development tool"

    The block runs **and** each statement gets an `EXPLAIN` afterwards — twice the round
    trips. Use it in a test, in an investigation, on a debug endpoint; never on the hot
    path.

## Recap

- `createEngine(url, { onQuery })` → per-statement `{ sql, params }` hook.
- `{ onNotice }` → server-side notices; **without it, nothing is printed**.
- A throwing logger is swallowed — never breaks the query.
- Driver failure → `QueryExecutionError` with `sql`, `params`, `cause`.
- `{ driverOptions }` passes through what the library does not model, applied last.
