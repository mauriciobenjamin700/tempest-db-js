# Unit of work e identity map (opt-in)

O padrão do pacote continua o mesmo: **linha é objeto simples**, e a escrita acontece
quando você pede. Isto aqui é o outro modelo, para o código que prefere: carregue,
mutacione, e deixe **um** `flush()` descobrir os statements.

```ts
const uow = session.unitOfWork();

const ana = await uow.get(User, 1);
const mesma = await uow.get(User, 1);   // (1)!

ana.visits += 1;
uow.add(Post, { id: 10, userId: 1, title: "novo" });

await uow.flush();                       // (2)!
```

1. **A mesma instância** — e sem segunda query.
2. Uma transação: inserts, depois updates, depois deletes.

## O que ele resolve

| | Sem unit of work | Com |
| --- | --- | --- |
| Carregar a mesma linha duas vezes | dois objetos que podem divergir | **um** objeto |
| Dez mutações | dez round trips | os statements que as mudanças exigem, num commit |
| Update | você escolhe as colunas | só o que mudou de fato |

## `Tracked<Row>` no tipo

`get()` devolve `Tracked<Row>` — a mesma forma da linha, com uma marca. Uma função que
exige `Tracked<Row>` não aceita um objeto solto que ninguém vai dar flush:

```ts
function agendar(row: Tracked<UserRow>): void { /* ... */ }
agendar(await uow.get(User, 1));      // ok
agendar(await users.getById(1));      // ❌ erro de compilação
```

!!! info "Diff por valor, não por referência"

    Cada coluna é comparada pelo que ela **grava**: reatribuir a mesma data não conta como
    mudança, e mexer num objeto por dentro (`doc.meta.tags.push("x")`,
    `doc.seenAt.setTime(0)`) conta. Vale também para `customType`, comparado pelo valor
    do `toDb`.

## Depois do flush, o objeto tem o que o banco gravou

As colunas que você não informou aparecem preenchidas: default do banco num insert,
`updatedAt` renovado num update, o resultado de uma expressão SQL.

```ts
const post = uow.add(Post, { id: 10, userId: 1, title: "novo" });
await uow.flush();
post.createdAt;                          // o default do banco

post.views = sql.raw("views + 1") as never;
await uow.flush();
post.views;                              // 1, não a expressão
```

O que será escrito é decidido **quando o `flush()` começa**. O que você mudar enquanto
ele roda fica no objeto e sai no próximo. Um segundo `flush()` da mesma unit of work
antes de o primeiro terminar lança, e também um segundo `add` com uma chave que ainda
espera ser gravada: uma das duas linhas se perderia.

## Mudar a chave primária

Funciona como qualquer coluna: o `UPDATE` procura a linha pela chave com que ela foi
carregada, e depois do flush `get()` a encontra pela nova.

```ts
ana.id = 7;
await uow.flush();                       // UPDATE ... SET id = 7 WHERE id = 1
await uow.get(User, 7) === ana;          // true
```

Para trocar uma linha por outra de mesma chave, use `remove()` da antiga e `add()` da
nova: o flush apaga antes de inserir.

!!! warning "A ordem é inserts → updates → deletes, não uma ordenação topológica"

    É a ordem que mantém uma FK satisfeita quando um pai novo e seus filhos vão juntos.
    **Não** é um sort por dependência: um grafo que precisa disso deve ser dado em
    estágios — `flush()` no meio.

!!! danger "Falha no meio derruba o flush inteiro"

    Tudo roda numa transação. Um statement que falha faz rollback do conjunto, e o estado
    rastreado fica **intacto** — dá para corrigir e chamar `flush()` de novo.

!!! warning "Rollback depois do flush"

    Um `flush()` dentro de um `transaction()` seu entra nessa transação. Se ela sofrer
    rollback **depois** do flush, os objetos ficam à frente do banco: chame `clear()` e
    carregue de novo.

!!! tip "Escopo explícito"

    Um `unitOfWork()` por request, por job, por caso de uso. Nada global; nada
    compartilhado entre requests. `clear()` esquece tudo sem escrever.

## Recapitulando

- `session.unitOfWork()` → identity map + change log.
- `get`/`track`/`add`/`remove`, e um `flush()` numa transação.
- Update escreve **só** o que mudou; nada mudou ⇒ nenhum statement.
- Depois do flush, o objeto tem os valores gravados, defaults incluídos.
- O caminho padrão de objeto simples não muda em nada. 🚀
