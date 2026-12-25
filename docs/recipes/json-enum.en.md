# JSON and enum columns

**Problem:** not every piece of data fits in a scalar column. You want to store an
**object** (preferences, metadata) or restrict a column to a **closed set of values**
(status, role) — and you want TypeScript to know the shape instead of handing you back an
`any` or a loose `string`.

**Solution:** `column.json<T>()` carries the type `T` of the parsed value; `column.enum(...)`
infers a **literal union** from the values you pass.

## Typed JSON

Pass the content type as a generic parameter — it propagates to reads and writes:

```ts
import { Model, column, type InferModel } from "tempest-db-js";

interface Prefs {
  theme: "light" | "dark";
  notifications: boolean;
}

class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  prefs = column.json<Prefs>().notNull();   // JSON → Prefs
}

type UserRow = InferModel<typeof User>;
// { id: number; name: string; prefs: Prefs }
```

On read, the value comes back already **parsed and typed**:

```ts
import { insert, select } from "tempest-db-js";

session.execute(insert(User).values({
  name: "Ann",
  prefs: { theme: "dark", notifications: true }, // checked against Prefs
}));

const [user] = session.execute(select(User)).all();
user.prefs.theme;          // "light" | "dark" — autocomplete works
// user.prefs.bogus;       // ❌ error: doesn't exist in Prefs
```

!!! tip "JSONB on PostgreSQL"

    Use `column.jsonb<T>()` to render `JSONB` (binary, indexable) on PostgreSQL.
    The API and the inference are identical — only the generated SQL type changes.

## Any JSON value, not only objects

A JSON column holds a string, a number, a boolean or an array just as well, and gives back
the value that was written — `"123"` stays a string:

```ts
class Setting extends Model {
  static tablename = "settings";
  key = column.text().primaryKey();
  value = column.json<unknown>();
}

await session.execute(insert(Setting).values([
  { key: "greeting", value: "hello" },   // stored as "hello", with the quotes
  { key: "code", value: "123" },         // read back as "123", not as 123
  { key: "active", value: true },
])).rowsAffected();

select(Setting).where({ value: { eq: "hello" } });
```

An operand is converted the same way, `eq` and `in` included. Pass an object to `eq`: on its
own, one with a key such as `in` or `contains` reads as operators.

!!! danger "Pass the value, not its text"

    `values({ value: JSON.stringify(settings) })` stores a JSON **string** that has JSON
    inside, and reads back as that string. Hand over the object: the library writes the
    text.

!!! note "`null` is the absence of a value"

    `null` in the column itself is SQL's `NULL`, which `isNull` finds. A JSON `null` lives
    inside a value (`[null]`, `{ a: null }`).

??? info "Texts an older version stored on SQLite"

    Up to 0.11.3, a string went into a SQLite JSON column without quotes. A text that is not
    JSON is still read as that string, and `eq`, `ne`, `in` and `notIn` find it in either
    form. The same goes for a number stored as `42.0`. What cannot be told apart: a stored
    `123` or `true` that was a string reads as a number or a boolean, and `1.0` reads as the
    number even when it was `true` (`eq: true` finds it, and so does `eq: 1`). To convert
    the strings that are not JSON:

    ```sql
    UPDATE settings SET value = json_quote(value) WHERE NOT json_valid(value);
    ```

## Enum: literal union

`column.enum(...)` accepts the values as `const` arguments and infers the union:

```ts
class Ticket extends Model {
  static tablename = "tickets";
  id = column.integer().primaryKey();
  status = column.enum("open", "pending", "closed").notNull();
}

type TicketRow = InferModel<typeof Ticket>;
// { id: number; status: "open" | "pending" | "closed" }
```

The type blocks values outside the set **at compile time**:

```ts
session.execute(insert(Ticket).values({ status: "open" }));     // ✅
// session.execute(insert(Ticket).values({ status: "urgent" })); // ❌ won't compile

// and in the filter too:
session.execute(select(Ticket).where({ status: { in: ["open", "pending"] } })).all();
```

!!! info "Named enum on PostgreSQL"

    On SQLite the enum becomes a `TEXT` checked at the type level. On PostgreSQL, the
    migration generates a real named **`CREATE TYPE ... AS ENUM`**. Same model, idiomatic
    DDL per dialect.

    Changing the values in the model changes the type in the next migration, and a `text`
    column can become an enum with the rows it has, as long as each one is a value of it.

    The type is called `<table>_<column>` and is renamed along with them. When it already
    has another name, a migration uses the type the column has, and `check` says so.
    Dropping the column or the table drops the type too, unless another table uses it.

## Coercion on serialization

`toJSON`/`fromDict` respect these types: JSON is serialized/parsed, and the enum is
validated as a string. See the [Reference](../reference.en.md#serialization).

## Recap

- `column.json<T>()` (or `jsonb<T>()`) carries the content type — typed reads and writes.
- Strings, numbers and booleans are JSON values too, and come back as they went in.
- `column.enum("a", "b")` infers the literal union `"a" | "b"`; an out-of-set value won't compile.
- Enum becomes a named `CREATE TYPE` on PostgreSQL; checked `TEXT` on SQLite.
