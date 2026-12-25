# Modelos

Toda tabela no tempest-db-js é uma **classe** que estende `Model`. Os campos da classe
são **colunas**, criadas pela fábrica `column`. Vamos modelar nossa primeira
tabela: usuários.

## Passo 1 — Declare a tabela

```ts
import { Model, column, sql } from "tempest-db-js";

class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  age = column.integer().notNull();
  nickname = column.text();                  // sem .notNull() → anulável
  createdAt = column.timestamp().default(sql.now());
}
```

Três coisas a notar:

1. **`static tablename`** define o nome da tabela no banco. É `static` porque
   pertence à tabela, não a uma linha.
2. **Cada coluna é um valor**, atribuído a um campo (`id = column.integer()`). Esse
   valor carrega tanto o tipo SQL (runtime) quanto o tipo estático (inferência).
3. **Modificadores encadeiam**: `.primaryKey()`, `.notNull()`, `.default(...)`.

!!! info "Por que `column.integer()` e não `id: number`?"

    O TypeScript apaga os tipos na compilação — `id: number` não existiria em
    runtime, então o tempest-db-js não teria como saber que `id` é uma coluna `INTEGER`.
    Fazendo a coluna ser um **valor** (`column.integer()`), a informação sobrevive
    em runtime **e** o tipo estático é inferido a partir dela. É o truque central
    do tempest-db-js. Veja [Arquitetura](../architecture.md) pra fundo.

## Passo 2 — Os tipos de coluna

A fábrica `column` cobre um catálogo rico de tipos, espelhando os tipos genéricos
do SQLAlchemy. Cada um é um **tipo SQL distinto** mapeado pro tipo TS certo:

| Builder | Tipo TS | Tipo SQL |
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
| `column.enum(...vals)` | união literal | `ENUM` |

!!! tip "`varchar` ≠ `text`, e por que `bigint`/`numeric` são especiais"

    - `varchar(n)` é limitado (`VARCHAR(n)`); `text` é ilimitado (`TEXT`) — tipos SQL
      distintos, como no SQLAlchemy.
    - `bigInteger` mapeia pra **`bigint`** (não `number`) pra preservar 64 bits sem
      perder precisão. Já uma coluna `integer` que guarda um valor além de 2^53 lança
      ao ser lida: um `number` só poderia arredondá-lo.
    - `numeric`/`decimal` mapeiam pra **`string`** — o JS não tem decimal exato, e
      stringificar preserva a precisão em vez de jogá-la num float. Declare a escala:
      veja [Decimais no SQLite](#decimais-no-sqlite).
    - `enum("admin", "user")` infere a **união literal** `"admin" | "user"`.

E os modificadores que mudam a **forma inferida** ou o comportamento:

| Modificador | Efeito |
| --- | --- |
| `.primaryKey()` | Marca como chave primária (e implica default). |
| `.notNull()` | Coluna não-anulável → o tipo perde o `| null`. |
| `.default(v)` | Default no insert → opcional no insert. Aceita valor ou expressão de {@link sql}. |
| `.onUpdate(v)` | Reaplica o valor a cada UPDATE (ex.: `updated_at`). |
| `.identity()` | O banco numera a coluna → não-anulável e opcional no insert. |

### Decimais no SQLite

O PostgreSQL e o MySQL guardam o decimal exato. O SQLite não tem esse tipo: ele guarda
`10.50` como o número `10.5`, com 15 dígitos significativos. O tempest-db-js cobre a
diferença em duas pontas:

```ts
class Product extends Model {
  static override tablename = "products";
  id = column.integer().primaryKey();
  price = column.numeric(10, 2);
}

await session.execute(insert(Product).values({ id: 1, price: "10.50" }));
(await session.execute(select(Product))).one().price; // "10.50"
```

- **Na leitura**, o valor sai com a escala declarada, arredondado para ela como o
  PostgreSQL faz ao gravar.
- **Na escrita**, um decimal com mais de 15 dígitos significativos lança
  `ValidationError`, em vez de ser arredondado em silêncio.

!!! warning "Sem escala, o SQLite perde os zeros à direita"

    `column.numeric()` não diz quantas casas mostrar: `"10.50"` volta como `"10.5"` no
    SQLite, e como `"10.50"` no PostgreSQL. No MySQL, `DECIMAL` sem escala não guarda
    casa nenhuma. Declare `column.numeric(10, 2)`.

### Uma `date` é um dia

`column.date()` guarda o **dia** do `Date`, em UTC, e o devolve como meia-noite UTC. A
hora que vier junto é descartada ao gravar, em todos os bancos:

```ts
const noon = new Date("2026-01-15T12:00:00Z");
await holidays.create({ id: 1, day: noon });

(await holidays.getById(1)).day;            // 2026-01-15T00:00:00.000Z
await holidays.list({ day: noon });         // encontra: igualdade compara o dia
await holidays.list({ day: { lt: noon } }); // encontra: a meia-noite vem antes do meio-dia
```

`eq`, `ne`, `in` e `notIn` perguntam pelo dia. `lt`, `lte`, `gt`, `gte` e `between`
consideram a hora do operando, então `{ lt: new Date() }` inclui hoje.

!!! info "Linhas antigas do SQLite com hora"

    Até a 0.11.3, o SQLite guardava também a hora. Essas linhas são lidas como o dia delas
    e encontradas por ele, em toda comparação. Quem precisa delas normalizadas é chave
    única, upsert, `orderBy` e agrupamento:
    [Datas gravadas pela 0.11](../recipes/timestamps.md#datas-gravadas-pela-011-no-sqlite).

### Coluna numerada pelo banco (`identity`)

Para uma sequência que **não** é a chave primária — a ordem de chegada de uma mensagem,
por exemplo:

```ts
class Message extends Model {
  static override tablename = "messages";
  id = column.uuid().primaryKey().default(sql.uuidv4());
  seq = column.bigInteger().identity().unique();
}
// "seq" BIGINT NOT NULL GENERATED BY DEFAULT AS IDENTITY UNIQUE
```

`.identity({ always: true })` recusa um valor enviado pela aplicação. A migração cria,
troca e remove o identity, e o `tempest-db check` aponta quando o banco difere do modelo.

!!! warning "Só no PostgreSQL"

    SQLite e MySQL só numeram a chave primária inteira. Em qualquer outra coluna o dialeto
    **lança** ao gerar o DDL, em vez de criar uma coluna que ficaria sem número.

### Defaults portáveis (`sql`)

Além de valores constantes, `.default()` aceita **expressões portáveis** do namespace
`sql` — o dialeto renderiza a SQL certa (`strftime(...)` no SQLite, `now()` no
Postgres). É o equivalente do `func.now()`/`server_default` do SQLAlchemy.

```ts
import { Model, column, sql } from "tempest-db-js";

class Post extends Model {
  static tablename = "posts";
  id = column.uuid().primaryKey().default(sql.uuidv4());     // gera UUID no banco
  title = column.varchar(120).notNull();
  views = column.integer().notNull().default(0);             // literal
  createdAt = column.datetime().notNull().default(sql.now());           // preenchido no insert
  updatedAt = column.datetime().notNull().default(sql.now()).onUpdate(sql.now()); // e a cada update
}
```

Expressões disponíveis: `sql.now()`, `sql.currentDate()`, `sql.currentTime()`,
`sql.uuidv4()` e `sql.raw("...")` (escape hatch). O default fica **guardado na
coluna** (`column.createdAt.defaultValue`) — é o que alimenta o IR de migração na
Fase 6.

!!! warning "`.default(new Date())` não é a hora do insert"

    O modelo é lido uma vez, quando o processo começa, e a data dele vale para todas as
    linhas. Ela também muda a cada processo, então cada `revision --autogenerate` acha um
    default diferente e o `check` nunca passa; os dois avisam. Use `sql.now()`.

## Passo 3 — Infira o tipo de linha (SELECT)

Aqui está o pagamento. Use `InferModel` pra extrair o formato de uma **linha lida**:

```ts
import { type InferModel } from "tempest-db-js";

type UserRow = InferModel<typeof User>;
// {
//   id: number;
//   name: string;
//   age: number;
//   nickname: string | null;   // anulável → vira `| null`
//   createdAt: Date | null;
// }
```

Repare na nullability: `name` e `age` têm `.notNull()`, então são `string`/`number`.
`nickname` e `createdAt` não — então o tempest-db-js infere `| null`, igual à semântica do
SQL (uma coluna sem `NOT NULL` pode conter `NULL`).

!!! check "Sem repetição"

    Você não escreveu nenhuma `interface User` à mão. O tipo `UserRow` **deriva**
    da classe. Mude uma coluna e o tipo muda junto — schema e tipo nunca divergem.

## Passo 4 — Infira o tipo de inserção (INSERT)

Inserir é diferente de ler. Uma coluna é **opcional** no insert quando o banco
sabe o que fazer sem você: ela tem **default** (ou é chave primária), **ou** ela
aceita `NULL`. Use `InferInsert`:

```ts
import { type InferInsert } from "tempest-db-js";

type UserInsert = InferInsert<typeof User>;
// {
//   name: string;              // obrigatório (notNull, sem default)
//   age: number;               // obrigatório (notNull, sem default)
//   id?: number;               // opcional (PK)
//   createdAt?: Date | null;   // opcional (tem default)
//   nickname?: string | null;  // opcional (anulável → NULL é o default do SQL)
// }
```

Só sobra obrigatório o que o banco **não** consegue preencher: coluna `notNull`
sem default.

!!! tip "Anulável é opcional porque o SQL já diz isso"

    Omitir uma coluna anulável sem `DEFAULT` grava `NULL` — exatamente o que
    `nickname: null` faria. Exigir o `null` escrito à mão só adiciona ruído que
    **lê como decisão deliberada de zerar a coluna**, quando é só preenchimento
    de tipo. E uma coluna nova adicionada por migration passaria a quebrar a
    compilação de todo insert existente sem ter nada a dizer.

    Passar `null` explicitamente continua válido — quem quer ser explícito, é.

!!! warning "Insert de várias linhas compartilha uma lista de colunas"

    Um `INSERT` só tem uma lista de colunas, então uma chave presente em algumas
    linhas e ausente em outras é gravada como `NULL` nas que a omitem. Para
    coluna anulável isso é o mesmo que omitir; para coluna **com default** não é,
    e aí o builder recusa em vez de gravar `NULL` no lugar do default:

    ```
    values: "tier" has a default but is missing from some rows of this
    multi-row insert — ...
    ```

    Dê a coluna em todas as linhas, ou insira separadamente.

## Recap

- Tabela = classe `extends Model` com `static tablename`.
- Coluna = **valor** criado por `column.*()`, com modificadores encadeáveis.
- `.notNull()` controla a nullability do tipo inferido.
- `InferModel<typeof T>` → forma de linha pra **leitura**.
- `InferInsert<typeof T>` → forma pra **inserção**: PK, default **e anuláveis**
  são opcionais; só `notNull` sem default é obrigatório.

Com o modelo no lugar, vamos consultá-lo. 👉 **[Consultas](queries.md)**
