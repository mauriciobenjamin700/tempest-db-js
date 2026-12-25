# created_at / updated_at

**Problema:** quase toda tabela quer saber *quando* a linha foi criada e *quando* foi
atualizada pela última vez — mas setar isso na mão em todo `insert`/`update` é fácil de
esquecer e fácil de errar.

**Solução:** deixe o **banco** preencher, com defaults portáveis (`sql.now()`) e
`onUpdate(...)`. O tempest-db-js renderiza a SQL certa por dialeto (`strftime(...)` no
SQLite, `now()` no PostgreSQL).

## A teoria em uma frase

- `.default(sql.now())` → o valor é preenchido **no INSERT** se você não passar nada.
- `.onUpdate(sql.now())` → o valor é **reaplicado a cada UPDATE**, automaticamente —
  inclusive no `DO UPDATE` de um [upsert](upsert.md).

É o mesmo modelo do `server_default` + `onupdate` do SQLAlchemy.

!!! tip "Não escreva as duas colunas à mão"

    [`withTimestamps(Model)`](mixins.md) declara exatamente este par para você, e não
    deixa uma tabela ganhar `updatedAt` sem o `onUpdate`. Esta página explica o que o
    mixin faz por baixo.

## O modelo

```ts
import { Model, column, sql } from "tempest-db-js";

class Article extends Model {
  static tablename = "articles";
  id = column.integer().primaryKey();
  title = column.text().notNull();
  createdAt = column.datetime().notNull().default(sql.now());            // setado no insert
  updatedAt = column.datetime().notNull().default(sql.now()).onUpdate(sql.now()); // e a cada update
}
```

Como `createdAt` e `updatedAt` têm default, eles ficam **opcionais no insert** — o tipo
`InferInsert` reflete isso:

```ts
import { type InferInsert } from "tempest-db-js";

type ArticleInsert = InferInsert<typeof Article>;
// { title: string; id?: number; createdAt?: Date; updatedAt?: Date }
//   ^ você só precisa passar `title`
```

## Em uso

```ts
import { insert, update, select } from "tempest-db-js";

// INSERT — não passamos os timestamps; o banco preenche os dois
session.execute(insert(Article).values({ title: "Olá, mundo" }));

const [article] = session.execute(select(Article)).all();
console.log(article.createdAt); // Date — preenchido pelo banco
console.log(article.updatedAt); // Date — igual ao createdAt nesse momento

// UPDATE — não tocamos em updatedAt; o onUpdate cuida disso
session.execute(update(Article).set({ title: "Título novo" }).where({ id: article.id }));

const [fresh] = session.execute(select(Article)).all();
console.log(fresh.updatedAt > fresh.createdAt); // true — updatedAt avançou sozinho
```

!!! info "O default fica guardado na coluna"

    O valor de `.default()`/`.onUpdate()` fica em `Article.createdAt.defaultValue` —
    é exatamente o que alimenta o IR de migração. Ou seja: o mesmo modelo dirige tanto a
    execução quanto a geração de `CREATE TABLE`. Uma fonte da verdade só.

!!! warning "No PostgreSQL, prefira `{ timezone: true }`"

    `column.datetime()` vira `TIMESTAMP` sem fuso: guarda a hora de parede, e o que dá
    sentido a ela é o `TimeZone` da **sessão**. O pacote grava e lê por esse fuso, então o
    `Date` que volta é o que foi gravado, seja qual for o fuso do processo. Vale o fuso com
    que o pool abre: não use `SET TIME ZONE` numa sessão que grava essas colunas. Além disso,
    a hora
    repetida no fim do horário de verão é ambígua, e mudar o `TimeZone` do servidor muda o
    significado das linhas antigas. `column.datetime({ timezone: true })` (`TIMESTAMPTZ`)
    não tem nenhum dos dois problemas.

!!! info "No SQLite, uma data é um texto"

    O SQLite não tem tipo para data e hora: a coluna guarda o texto
    `2026-01-31T10:00:00.000Z`, e `sql.now()` grava nesse mesmo formato.
    `sql.currentDate()` grava o dia como uma coluna `date` o guarda,
    `2026-01-31T00:00:00.000Z`.

    Uma tabela criada fora do pacote costuma ter `DEFAULT CURRENT_TIMESTAMP`, que grava
    `2026-01-31 10:00:00`, em UTC. O pacote lê esse texto como UTC, e um filtro
    (`eq`, `gt`, `in`, `between`…) sobre a coluna acerta as linhas dos dois formatos,
    ainda usando o índice. O que o banco faz sozinho com o texto continua errado dentro
    do mesmo dia: `orderBy`, `min`/`max`, comparação entre duas colunas e SQL cru. Se a
    tabela mistura os dois formatos, converta as linhas antigas e troque o default:

    ```sql
    UPDATE articles
    SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%fZ', "createdAt")
    WHERE "createdAt" NOT LIKE '%T%';
    ```

## Datas gravadas pela 0.11 no SQLite

Até a 0.11.3, uma `column.date()` no SQLite guardava a hora do `Date` recebido:
`2026-01-31T15:30:00.000Z`. O pacote agora grava a meia-noite, e lê uma linha antiga como o
dia dela. Uma comparação (`eq`, `ne`, `in`, `lt`, `between`, um `join`…) encontra as linhas
dos dois tipos. Quem usa a coluna só como dia não tem nada a mudar nos filtros.

!!! danger "Se você filtrava pela hora, mude a coluna antes de atualizar"

    Uma linha antiga agora vale como a **meia-noite** do dia dela, e `lt`, `lte`, `gt`, `gte`
    e `between` podem escolher outras linhas. Com uma linha gravada em 31/01 às 15h,
    `delete({ day: { lt: new Date("2026-01-31T12:00:00Z") } })` não a apagava na 0.11 e a
    apaga agora. Se a hora importa, declare a coluna como `column.datetime()` antes de
    atualizar, e não rode o `UPDATE` abaixo: ele descarta a hora.

O que o SQLite faz sozinho com o texto ainda vê dois valores diferentes para o mesmo dia:

- uma **chave única**, e com ela o `bulkUpsert` e o `onConflictDoUpdate`: a linha antiga não
  é reconhecida como a mesma, e entra uma segunda;
- `groupBy`, `distinct` e a ordem de duas linhas do mesmo dia.

Se a coluna está em um desses casos, normalize-a uma vez, com um backup à mão:

```sql
UPDATE bookings
SET day = substr(day, 1, 10) || 'T00:00:00.000Z'
WHERE day NOT LIKE '%T00:00:00.000Z';
```

!!! tip "Indexe um dia que junta duas tabelas"

    No SQLite, um `join` compara duas colunas `date` por um intervalo, para encontrar as
    linhas dos dois tipos. O SQLite usa um índice da tabela para isso, mas não cria um
    temporário como faz com `=`. Se o dia é a **única** chave do join, crie um índice nele em
    uma das duas tabelas: sem nenhum, duas tabelas de 5.000 linhas levam segundos.

### Quando o UPDATE responde `UNIQUE constraint failed`

A tabela já tem duas linhas para o mesmo dia, distintas só pela hora. O `UPDATE` não muda
nada quando falha. Liste-as antes, aqui para uma chave única sobre `(room, day)`:

```sql
SELECT room, substr(day, 1, 10) AS day, group_concat(id) AS ids
FROM bookings
WHERE room IS NOT NULL AND day IS NOT NULL
GROUP BY room, substr(day, 1, 10)
HAVING count(*) > 1;
```

Qual delas fica é decisão da aplicação: junte nela o que importa e apague o resto. Para
ficar com a mais nova de cada dia, pelo `id`:

```sql
DELETE FROM bookings
WHERE room IS NOT NULL AND day IS NOT NULL
  AND id NOT IN (SELECT max(id) FROM bookings GROUP BY room, substr(day, 1, 10));
```

Depois rode o `UPDATE` de novo. Faça tudo em uma transação, e olhe o que o `SELECT` devolve
antes do `DELETE`: depois do commit não há como desfazer.

## Variações úteis

=== "Só created_at"

    ```ts
    createdAt = column.datetime().notNull().default(sql.now());
    ```

=== "UUID como PK"

    ```ts
    id = column.uuid().primaryKey().default(sql.uuidv4()); // gerado no banco
    ```

=== "Com timezone (PostgreSQL)"

    ```ts
    createdAt = column.datetime({ timezone: true }).notNull().default(sql.now());
    // → TIMESTAMP WITH TIME ZONE
    ```

## Recap

- `.default(sql.now())` preenche no INSERT; `.onUpdate(sql.now())` reaplica no UPDATE.
- Colunas com default viram **opcionais** em `InferInsert` — você não passa timestamp.
- Expressões portáveis (`sql.now()`, `sql.uuidv4()`, …) viram a SQL certa por dialeto.
- O mesmo default alimenta as migrações — schema e runtime nunca divergem.
