# Models

Every table in tempest-db-js is a **class** that extends `Model`. The class fields are
**columns**, created by the `column` factory. Let's model our first table: users.

## Step 1 — Declare the table

```ts
import { Model, column, sql } from "tempest-db-js";

class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  age = column.integer().notNull();
  nickname = column.text();                  // no .notNull() → nullable
  createdAt = column.timestamp().default(sql.now());
}
```

Three things to notice:

1. **`static tablename`** sets the table name in the database. It's `static`
   because it belongs to the table, not to a row.
2. **Each column is a value**, assigned to a field (`id = column.integer()`). That
   value carries both the SQL type (runtime) and the static type (inference).
3. **Modifiers chain**: `.primaryKey()`, `.notNull()`, `.default(...)`.

!!! info "Why `column.integer()` and not `id: number`?"

    TypeScript erases types at compile time — `id: number` wouldn't exist at
    runtime, so tempest-db-js would have no way to know that `id` is an `INTEGER`
    column. By making the column a **value** (`column.integer()`), the information
    survives at runtime **and** the static type is inferred from it. It's the core
    trick of tempest-db-js. See [Architecture](../architecture.md) for the background.

## Step 2 — The column types

The `column` factory covers a rich catalog of types, mirroring SQLAlchemy's
generic types. Each one is a **distinct SQL type** mapped to the right TS type:

| Builder | TS type | SQL type |
| --- | --- | --- |
| `column.smallInteger()` | `number` | `SMALLINT` |
| `column.integer()` | `number` | `INTEGER` |
| `column.bigInteger()` | `bigint` | `BIGINT` |
| `column.numeric(p, s)` / `column.decimal(p, s)` | `string` | `NUMERIC(p,s)` |
| `column.real()` | `number` | `REAL` |
| `column.double()` | `number` | `DOUBLE PRECISION` |
| `column.varchar(n)` / `column.string(n)` | `string` | `VARCHAR(n)` |
| `column.char(n)` | `string` | `CHAR(n)` |
| `column.text()` | `string` | `TEXT` |
| `column.boolean()` | `boolean` | `BOOLEAN` |
| `column.date()` | `Date` | `DATE` |
| `column.time({ timezone })` | `string` | `TIME` |
| `column.datetime({ timezone })` | `Date` | `DATETIME`/`TIMESTAMP` |
| `column.timestamp({ timezone })` | `Date` | `TIMESTAMP` |
| `column.blob()` | `Uint8Array` | `BLOB`/`BYTEA` |
| `column.json<T>()` | `T` | `JSON` |
| `column.jsonb<T>()` | `T` | `JSONB` |
| `column.uuid()` | `string` | `UUID` |
| `column.enum(...vals)` | literal union | `ENUM` |

!!! tip "`varchar` ≠ `text`, and why `bigint`/`numeric` are special"

    - `varchar(n)` is bounded (`VARCHAR(n)`); `text` is unbounded (`TEXT`) — distinct
      SQL types, just like in SQLAlchemy.
    - `bigInteger` maps to **`bigint`** (not `number`) to preserve 64 bits without
      losing precision. An `integer` column that holds a value beyond 2^53 throws when
      read: a `number` could only round it.
    - `numeric`/`decimal` map to **`string`** — JS has no exact decimal, and
      stringifying preserves precision instead of throwing it into a float. Declare the
      scale: see [Decimals on SQLite](#decimals-on-sqlite).
    - `enum("admin", "user")` infers the **literal union** `"admin" | "user"`.

And the modifiers that change the **inferred shape** or the behavior:

| Modifier | Effect |
| --- | --- |
| `.primaryKey()` | Marks it as the primary key (and implies a default). |
| `.notNull()` | Non-nullable column → the type drops the `| null`. |
| `.default(v)` | Default on insert → optional on insert. Accepts a value or a {@link sql} expression. |
| `.onUpdate(v)` | Reapplies the value on every UPDATE (e.g. `updated_at`). |
| `.identity()` | The database numbers the column → non-nullable and optional on insert. |

### Decimals on SQLite

PostgreSQL and MySQL store the exact decimal. SQLite has no such type: it stores `10.50`
as the number `10.5`, with 15 significant digits. tempest-db-js covers the difference at
both ends:

```ts
class Product extends Model {
  static override tablename = "products";
  id = column.integer().primaryKey();
  price = column.numeric(10, 2);
}

await session.execute(insert(Product).values({ id: 1, price: "10.50" }));
(await session.execute(select(Product))).one().price; // "10.50"
```

- **On read**, the value comes out with the declared scale, rounded to it the way
  PostgreSQL does when it stores one.
- **On write**, a decimal with more than 15 significant digits throws
  `ValidationError` instead of being silently rounded.

!!! warning "Without a scale, SQLite loses the trailing zeros"

    `column.numeric()` does not say how many decimals to show: `"10.50"` comes back as
    `"10.5"` on SQLite, and as `"10.50"` on PostgreSQL. On MySQL, `DECIMAL` without a
    scale keeps no decimals at all. Declare `column.numeric(10, 2)`.

### A `date` is a day

`column.date()` stores the **day** of the `Date`, in UTC, and gives it back as midnight
UTC. A time that comes with it is dropped on write, on every database:

```ts
const noon = new Date("2026-01-15T12:00:00Z");
await holidays.create({ id: 1, day: noon });

(await holidays.getById(1)).day;            // 2026-01-15T00:00:00.000Z
await holidays.list({ day: noon });         // finds it: an equality compares the day
await holidays.list({ day: { lt: noon } }); // finds it: midnight comes before noon
```

`eq`, `ne`, `in` and `notIn` ask for the day. `lt`, `lte`, `gt`, `gte` and `between` take
the time of the operand into account, so `{ lt: new Date() }` includes today.

!!! info "Older SQLite rows with a time"

    Up to 0.11.3, SQLite stored the time as well. Those rows are read as their day and
    found by it, in every comparison. What needs them normalized is a unique key, an
    upsert, `orderBy` and grouping:
    [Dates written by 0.11](../recipes/timestamps.en.md#dates-written-by-011-on-sqlite).

### A column the database numbers (`identity`)

For a sequence that is **not** the primary key — a message's order of arrival, for
instance:

```ts
class Message extends Model {
  static override tablename = "messages";
  id = column.uuid().primaryKey().default(sql.uuidv4());
  seq = column.bigInteger().identity().unique();
}
// "seq" BIGINT NOT NULL GENERATED BY DEFAULT AS IDENTITY UNIQUE
```

`.identity({ always: true })` refuses a value sent by the application. A migration adds,
changes and drops the identity, and `tempest-db check` reports a database that differs from
the model.

!!! warning "PostgreSQL only"

    SQLite and MySQL only number the integer primary key. On any other column the dialect
    **throws** while generating the DDL, instead of creating a column nobody would number.

### Portable defaults (`sql`)

Beyond constant values, `.default()` accepts **portable expressions** from the
`sql` namespace — the dialect renders the right SQL (`strftime(...)` on SQLite,
`now()` on Postgres). It's the equivalent of SQLAlchemy's `func.now()`/`server_default`.

```ts
import { Model, column, sql } from "tempest-db-js";

class Post extends Model {
  static tablename = "posts";
  id = column.uuid().primaryKey().default(sql.uuidv4());     // generates the UUID in the DB
  title = column.varchar(120).notNull();
  views = column.integer().notNull().default(0);             // literal
  createdAt = column.datetime().notNull().default(sql.now());           // filled on insert
  updatedAt = column.datetime().notNull().default(sql.now()).onUpdate(sql.now()); // and on every update
}
```

Available expressions: `sql.now()`, `sql.currentDate()`, `sql.currentTime()`,
`sql.uuidv4()`, and `sql.raw("...")` (escape hatch). The default is **stored on the
column** (`column.createdAt.defaultValue`) — it's what feeds the migration IR in
Phase 6.

!!! warning "`.default(new Date())` is not the time of the insert"

    The model is read once, when the process starts, and its date goes into every row. It is
    also another one in every process, so each `revision --autogenerate` finds a different
    default and `check` never passes; both warn about it. Use `sql.now()`.

## Step 3 — Infer the row type (SELECT)

Here's the payoff. Use `InferModel` to extract the shape of a **read row**:

```ts
import { type InferModel } from "tempest-db-js";

type UserRow = InferModel<typeof User>;
// {
//   id: number;
//   name: string;
//   age: number;
//   nickname: string | null;   // nullable → becomes `| null`
//   createdAt: Date | null;
// }
```

Notice the nullability: `name` and `age` have `.notNull()`, so they are
`string`/`number`. `nickname` and `createdAt` don't — so tempest-db-js infers `| null`,
matching SQL semantics (a column without `NOT NULL` can hold `NULL`).

!!! check "No repetition"

    You didn't write any `interface User` by hand. The `UserRow` type **derives**
    from the class. Change a column and the type changes with it — schema and type
    never drift apart.

## Step 4 — Infer the insert type (INSERT)

Inserting is different from reading. A column is **optional** on insert when the
database knows what to do without you: it has a **default** (or is a primary
key), **or** it accepts `NULL`. Use `InferInsert`:

```ts
import { type InferInsert } from "tempest-db-js";

type UserInsert = InferInsert<typeof User>;
// {
//   name: string;              // required (notNull, no default)
//   age: number;               // required (notNull, no default)
//   id?: number;               // optional (PK)
//   createdAt?: Date | null;   // optional (has a default)
//   nickname?: string | null;  // optional (nullable → NULL is SQL's default)
// }
```

The only thing left required is what the database **cannot** fill in: a `notNull`
column with no default.

!!! tip "Nullable is optional because SQL already says so"

    Omitting a nullable column with no `DEFAULT` writes `NULL` — exactly what
    `nickname: null` would do. Requiring the hand-written `null` only adds noise
    that **reads like a deliberate decision to blank the column**, when it is
    just filling in a type. And a new column added by a migration would break
    every existing insert at compile time while having nothing to say about it.

    Passing `null` explicitly is still valid — be explicit if you want to be.

!!! warning "A multi-row insert shares one column list"

    One `INSERT` has one column list, so a key present in some rows and absent in
    others is written as `NULL` for the rows that omit it. For a nullable column
    that is the same as omitting it; for a column **with a default** it is not, so
    the builder refuses rather than writing `NULL` in place of the default:

    ```
    values: "tier" has a default but is missing from some rows of this
    multi-row insert — ...
    ```

    Give the column in every row, or insert them separately.

## Recap

- Table = a class `extends Model` with `static tablename`.
- Column = a **value** created by `column.*()`, with chainable modifiers.
- `.notNull()` controls the nullability of the inferred type.
- `InferModel<typeof T>` → the row shape for **reading**.
- `InferInsert<typeof T>` → the shape for **inserting**: PK, defaulted **and
  nullable** columns are optional; only `notNull` without a default is required.

With the model in place, let's query it. 👉 **[Queries](queries.md)**
