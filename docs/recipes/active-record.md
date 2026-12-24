# Active-record (opt-in)

Métodos de instância (`save`/`update`/`delete`/`reload`) numa linha — quando você
prefere esse estilo.

!!! info "Opt-in, não o padrão"

    O retorno padrão do tempest-db-js é um **objeto plano** inferido (decisão de
    projeto). O active-record é uma camada **explícita** por cima — você a usa
    quando quer, sem mudar o comportamento default de nenhuma query.

## O básico

```ts
import { Model, column, activeRecord, createEngine, sql } from "tempest-db-js";

class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  name = column.text().notNull();
  age = column.integer().notNull();
  createdAt = column.datetime().notNull().default(sql.now());
}

const session = createEngine("sqlite:///app.db").session();
const users = activeRecord(User, session);

// Criar (ainda não salvo) → salvar
const u = users.create({ id: 1, name: "Ana", age: 30 });
await u.save();          // INSERT; u.data agora tem a linha completa (RETURNING)

// Atualizar
await u.update({ age: 31 });   // UPDATE ... WHERE id = 1; o que foi gravado entra em u.data

// Recarregar do banco
await u.reload();        // re-fetch por PK; lança se sumiu

// Deletar
await u.delete();        // DELETE ... WHERE id = 1 → nº de linhas afetadas
```

## `.data` é a linha plana

Os campos vivem em `.data` — um objeto plano, tipado por `InferModel`:

```ts
u.data.name;   // string
u.data.age;    // number
```

Nada de proxy mágico: você lê/escreve `.data` e os métodos persistem. Isso mantém
a linha honesta com o resto da lib (o mesmo shape que um `select` devolve).

## `update()` traz de volta o que o banco gravou

`update(patch)` espera o `UPDATE` terminar e só então mexe em `.data` — com os valores
**armazenados** (via `RETURNING`), não com o patch que você passou:

```ts
await u.update({ age: sql.raw("age + 1") });
u.data.age;        // 32 — o resultado, não a expressão
u.data.updatedAt;  // o valor novo, se a coluna tem .onUpdate()
```

As outras colunas de `.data` ficam como estão, inclusive o que você editou e ainda não
salvou. Se o banco recusar a escrita, a promise rejeita e `.data` não muda. Se a linha
não existe mais, `update()` lança, igual ao `reload()`.

## O manager

`activeRecord(Model, session)` devolve um pequeno factory:

| Método | O que faz |
|---|---|
| `create(data)` | Cria um AR **não salvo** a partir de dados de insert. |
| `wrap(row)` | Embrulha uma linha **já carregada** como AR. |
| `get(id)` | Busca por PK e embrulha, ou `null` se não existe. |

```ts
const found = await users.get(1);   // ActiveRecord<User> | null
if (found) await found.update({ age: 40 });
```

## `save()` faz upsert

`save()` insere; se a PK já existe, sobrescreve (via `ON CONFLICT DO UPDATE`).
Só as colunas **presentes** em `.data` são sobrescritas — uma coluna ausente não
vira `null` nem apaga um default do banco.

!!! info "`updatedAt` não volta no tempo"

    Uma coluna com `.onUpdate()` (o `updatedAt` do `withTimestamps`) que ainda tem o
    valor com que a linha foi carregada fica **fora** da sobrescrita: esse valor não foi
    escolha sua, e regravá-lo desfaria a atualização da coluna. Se você atribuir outro
    valor a ela em `.data`, ele é gravado.

## Quando usar

- **Use** quando o fluxo é centrado em uma entidade carregada (editar → salvar).
- **Prefira o `BaseRepository`** para CRUD/paginação em lote e consultas.
- **Prefira o builder puro** (`select`/`insert`/...) para queries complexas.

## Recap

- `activeRecord(Model, session)` → `create`/`wrap`/`get`.
- `ActiveRecord`: `save` (upsert), `update`, `delete`, `reload`; campos em `.data`.
- Depois de `save`/`update`, `.data` tem o que o banco armazenou.
- Camada opt-in — o retorno plano default não muda.
