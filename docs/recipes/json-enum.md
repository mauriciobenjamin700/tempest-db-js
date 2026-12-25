# Colunas JSON e enum

**Problema:** nem todo dado cabe numa coluna escalar. Você quer guardar um **objeto**
(preferências, metadados) ou restringir uma coluna a um **conjunto fechado de valores**
(status, papel) — e quer que o TypeScript saiba o formato em vez de te entregar um
`any` ou uma `string` solta.

**Solução:** `column.json<T>()` carrega o tipo `T` do valor parseado; `column.enum(...)`
infere uma **união literal** dos valores que você passar.

## JSON tipado

Passe o tipo do conteúdo como parâmetro genérico — ele se propaga pra leitura e escrita:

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

Na leitura, o valor já vem **parseado e tipado**:

```ts
import { insert, select } from "tempest-db-js";

session.execute(insert(User).values({
  name: "Ana",
  prefs: { theme: "dark", notifications: true }, // checado contra Prefs
}));

const [user] = session.execute(select(User)).all();
user.prefs.theme;          // "light" | "dark" — autocomplete funciona
// user.prefs.bogus;       // ❌ erro: não existe em Prefs
```

!!! tip "JSONB no PostgreSQL"

    Use `column.jsonb<T>()` pra renderizar `JSONB` (binário, indexável) no PostgreSQL.
    A API e a inferência são idênticas — muda só o tipo SQL gerado.

## Qualquer valor JSON, não só objetos

Uma coluna JSON guarda uma string, um número, um booleano ou um array do mesmo jeito, e
devolve o valor que foi escrito — `"123"` continua string:

```ts
class Setting extends Model {
  static tablename = "settings";
  key = column.text().primaryKey();
  value = column.json<unknown>();
}

await session.execute(insert(Setting).values([
  { key: "greeting", value: "hello" },   // guardado como "hello", com as aspas
  { key: "code", value: "123" },         // lido de volta como "123", não como 123
  { key: "active", value: true },
])).rowsAffected();

select(Setting).where({ value: { eq: "hello" } });
```

Um operando é convertido do mesmo jeito, em `eq` e em `in`. Passe um objeto ao `eq`: sozinho,
um que tenha uma chave como `in` ou `contains` é lido como operadores.

!!! danger "Passe o valor, não o texto dele"

    `values({ value: JSON.stringify(settings) })` guarda uma **string** JSON com JSON
    dentro, e é essa string que volta na leitura. Entregue o objeto: quem escreve o texto é
    a biblioteca.

!!! note "`null` é a ausência de valor"

    `null` na própria coluna é o `NULL` do SQL, que o `isNull` encontra. Um `null` JSON vive
    dentro de um valor (`[null]`, `{ a: null }`).

??? info "Textos que uma versão antiga guardou no SQLite"

    Até a 0.11.3, uma string entrava numa coluna JSON do SQLite sem aspas. Um texto que não é
    JSON ainda é lido como essa string, e `eq`, `ne`, `in` e `notIn` a encontram nas duas
    formas. O mesmo vale para um número guardado como `42.0`. O que não dá para distinguir:
    um `123` ou `true` que era string é lido como número ou booleano, e `1.0` é lido como o
    número mesmo quando era `true` (`eq: true` o encontra, e `eq: 1` também). Para converter
    as strings que não são JSON:

    ```sql
    UPDATE settings SET value = json_quote(value) WHERE NOT json_valid(value);
    ```

## Enum: união literal

`column.enum(...)` aceita os valores como argumentos `const` e infere a união:

```ts
class Ticket extends Model {
  static tablename = "tickets";
  id = column.integer().primaryKey();
  status = column.enum("open", "pending", "closed").notNull();
}

type TicketRow = InferModel<typeof Ticket>;
// { id: number; status: "open" | "pending" | "closed" }
```

O tipo barra valores fora do conjunto **em tempo de compilação**:

```ts
session.execute(insert(Ticket).values({ status: "open" }));     // ✅
// session.execute(insert(Ticket).values({ status: "urgent" })); // ❌ não compila

// e no filtro também:
session.execute(select(Ticket).where({ status: { in: ["open", "pending"] } })).all();
```

!!! info "Enum nomeado no PostgreSQL"

    No SQLite o enum vira um `TEXT` com checagem no nível de tipo. No PostgreSQL, a
    migração gera um **`CREATE TYPE ... AS ENUM`** nomeado de verdade. Mesmo modelo,
    DDL idiomática por dialeto.

    Mudar os valores no modelo muda o tipo na próxima migração, e uma coluna `text` pode
    virar enum com as linhas que tem, desde que todas sejam valores dele.

    O tipo se chama `<tabela>_<coluna>` e é renomeado junto com elas. Quando ele já tem
    outro nome, a migração usa o tipo que a coluna tem, e o `check` avisa. Ao apagar a
    coluna ou a tabela, o tipo vai junto, a não ser que outra tabela o use.

## Coerção na serialização

`toJSON`/`fromDict` respeitam esses tipos: JSON é serializado/parseado, e o enum é
validado como string. Veja a [Referência](../reference.md#serializacao).

## Recap

- `column.json<T>()` (ou `jsonb<T>()`) carrega o tipo do conteúdo — leitura e escrita tipadas.
- String, número e booleano também são valores JSON, e voltam como entraram.
- `column.enum("a", "b")` infere a união literal `"a" | "b"`; valor fora não compila.
- Enum vira `CREATE TYPE` nomeado no PostgreSQL; `TEXT` checado no SQLite.
