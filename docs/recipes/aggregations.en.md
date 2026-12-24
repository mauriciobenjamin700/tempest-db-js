# Aggregations, GROUP BY and DISTINCT

Count, sum and group — typed, without writing SQL.

## The problem

You want "how many orders per status" or "total revenue per region". That's
`GROUP BY` + aggregate functions. tempest-db-js exposes it with strong types: the
result is a row with the **group columns** (typed from the model) plus one field
per **aggregate alias**.

## Counting rows

```ts
import { Model, column, select, count, createSyncEngine } from "tempest-db-js";

class Order extends Model {
  static tablename = "orders";
  id = column.integer().primaryKey();
  status = column.text().notNull();
  amount = column.integer().notNull();
}

const session = createSyncEngine("sqlite:///shop.db").session();

// Whole-table aggregate: pass [] as groupBy.
const total = session.execute(select(Order).aggregate([], { n: count() })).scalar();
// total: number
```

!!! tip "`.scalar()` for a single number"

    A whole-table aggregate returns **one** row. `.scalar()` grabs its first
    value — perfect for a standalone `COUNT`.

## Grouping

```ts
import { count, sum } from "tempest-db-js";

const rows = session
  .execute(
    select(Order)
      .aggregate(["status"], { n: count(), total: sum("amount") })
      .orderBy("status"),
  )
  .all();
// rows: { status: string; n: number; total: number | null }[]
```

The row has `status` (a group column, typed from the model) + `n` and `total`
(the aliases). `count()` is always `number`; `sum`/`avg` are `number | null` (null when
the group has no values); `min`/`max` have the type **of the column**.

## Filtering before grouping

`where` comes **before** `GROUP BY` — it filters the rows that enter the groups:

```ts
select(Order)
  .where({ amount: { gt: 0 } })
  .aggregate(["status"], { total: sum("amount") });
// SELECT "status", SUM("amount") AS "total" FROM "orders" WHERE "amount" > ? GROUP BY "status"
```

## The aggregators

| Helper | SQL | Result type |
|---|---|---|
| `count()` | `COUNT(*)` | `number` |
| `sum("col")` | `SUM(col)` | `number \| null` |
| `avg("col")` | `AVG(col)` | `number \| null` |
| `min("col")` | `MIN(col)` | the column's type `\| null` |
| `max("col")` | `MAX(col)` | the column's type `\| null` |
| `firstOf("col", { orderBy })` | value in the group's first row | the column's type `\| null` |

!!! info "The same type on every database"

    PostgreSQL answers `COUNT`, `SUM` and `AVG` with a string (they are `bigint` and
    `numeric` there); SQLite with a number. The result is converted to the declared type:
    `count()` is a `number` on both, and `max("createdAt")` is a `Date` on both.

!!! tip "A sum that does not fit a `number`"

    `sum` returns a `number`, which loses precision above 2^53. For an exact total, sum in
    the database as text: `session.raw("SELECT SUM(cents)::text AS total ...")`.

## Several counts in a single read

`.filter()` narrows **one** aggregate and leaves its neighbours alone:

```ts
select(Order).aggregate(["region"], {
  all: count(),
  paid: count().filter({ status: "paid" }),
  revenue: sum("amount").filter({ status: "paid" }),
});
// COUNT(*) AS "all", COUNT(*) FILTER (WHERE "status" = $1) AS "paid", ...
```

The table is read once, not once per condition. PostgreSQL and SQLite; MySQL has no
`FILTER` and its dialect throws — use `sum(caseWhen(...))` there.

## The value in each group's latest row

`max("name")` answers the **alphabetically last name**. The name a person uses **today**
is the one in their latest row:

```ts
import { firstOf, max, select } from "tempest-db-js";

select(Message).aggregate(["author"], {
  name: firstOf("authorName", { orderBy: [["sentAt", "desc"]] }),
  lastAt: max("sentAt"),
});
// rows: { author: string; name: string | null; lastAt: Date | null }[]
```

!!! tip "Skipping rows without a value"

    If the latest row has a null `authorName`, the result is null. For the last **known**
    name, filter:

    ```ts
    firstOf("authorName", { orderBy: [["sentAt", "desc"]] })
      .filter({ authorName: { isNull: false } });
    ```

!!! note "Where it works"

    PostgreSQL and SQLite 3.44+ (the first version with `ORDER BY` inside an aggregate). On
    SQLite the value travels through JSON — every digit of a `real` included — so the
    database refuses a `blob` column. On MySQL the dialect throws.

## HAVING — filtering by the aggregate result

`where` filters **rows**, before grouping. To filter **groups**, by what the
aggregation produced, use `.having()`:

```ts
const heavy = session
  .execute(
    select(Order)
      .where({ status: "open" })          // (1)!
      .aggregate(["customer"], { n: count(), total: sum("amount") })
      .having({ n: { gt: 10 } }),         // (2)!
  )
  .all();
// SELECT "customer", COUNT(*) AS "n", SUM("amount") AS "total" FROM "orders"
//  WHERE "status" = $1 GROUP BY "customer" HAVING COUNT(*) > $2
```

1. Filters the rows that enter the grouping.
2. Filters the groups that come out of it. The keys are the aliases you named,
   plus the `groupBy` columns.

!!! check "`.having()` without `.aggregate()` is a compile error"

    The builder only gains the method after grouping, so the wrong order fails the
    type-check instead of becoming invalid SQL at runtime.

!!! info "Why the SQL carries the expression, not the alias"

    PostgreSQL does **not** accept a `SELECT` alias in `HAVING` — `HAVING n > 10`
    fails. The compiler re-emits the expression (`COUNT(*) > $2`), which works on
    all three dialects. You still write the alias.

### Ordering by the alias

`ORDER BY`, unlike `HAVING`, accepts the alias on every dialect — and the builder
emits it as written:

```ts
select(Order).aggregate(["customer"], { n: count() }).orderBy("n", "desc");
// ... GROUP BY "customer" ORDER BY "n" DESC
```

## DISTINCT

To drop duplicate rows, `.distinct()`:

```ts
const statuses = session
  .execute(select(Order, ["status"]).distinct().orderBy("status"))
  .all();
// SELECT DISTINCT "status" FROM "orders" ORDER BY "status"
```

## Recap

- `.aggregate(groupBy, spec)` → row = group columns + aggregate aliases.
- `count` → `number`; `sum/avg` → `number | null`; `min/max/firstOf` → the column's type.
- `.filter()` narrows one aggregate; `firstOf` reads the group's first row.
- `where` filters before `GROUP BY`; `.having()` filters after, by alias; `[]` as
  groupBy aggregates the whole table.
- `.orderBy(alias)` orders by the aggregate result.
- `.distinct()` emits `SELECT DISTINCT`.
