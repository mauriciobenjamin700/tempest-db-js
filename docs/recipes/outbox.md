# Outbox transacional

Um handler que **grava uma linha** e **publica um evento** não consegue fazer as duas
coisas com segurança como operações independentes:

- morreu depois do commit e antes do publish → o evento se perde;
- morreu depois do publish e antes do commit → evento fantasma apontando para uma linha
  que nunca existiu.

O outbox resolve escrevendo a linha de negócio **e** a linha de evento na **mesma
transação**. Ou as duas commitam, ou nenhuma. Um relay separado lê o que está pendente e
publica; o broker pode ficar minutos fora do ar que os eventos esperam na tabela.

## O model

```ts
import { outboxModel } from "tempest-db-js";

class OutboxEvent extends outboxModel("outbox") {}
```

Colunas: `id`, `topic`, `payload`, `status` (`pending`/`sending`/`sent`/`failed`),
`attempts`, `availableAt`, `createdAt`, `sentAt`, `lastError`.

## Escrevendo (o lado do handler)

```ts
await session.transaction(async () => {
  const order = await orders.create(data);
  await outbox.publish({ topic: "order.created", payload: { id: order.id } });
});
```

!!! info "A atomicidade vem do `transaction()`, não de um mecanismo novo"

    `publish()` **não** abre transação própria de propósito: os dois repositories usam a
    mesma session, e `transaction()` é re-entrante. Um método `saveWithOutbox` seria um
    segundo jeito de fazer a mesma coisa.

## Publicando (o lado do relay)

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

`claim` usa `FOR UPDATE SKIP LOCKED` sobre uma subquery: dois relays rodando ao mesmo
tempo pegam lotes **disjuntos** em vez de brigar pelas mesmas linhas. O contador
`attempts` é incrementado **no claim**, então a linha carrega o próprio histórico — é o
que uma política de dead-letter lê.

## O claim é um prazo

Um relay que morre com um lote na mão não chama `markSent` nem `markFailed`. Por isso o
claim vale por um tempo: passado o prazo (`leaseMs`, 5 minutos por padrão) sem resposta,
o evento volta a ser entregue pelo próximo `claim`.

```ts
await outbox.claim(50, { leaseMs: 60_000 });   // um minuto para o lote inteiro
```

!!! warning "O prazo cobre o lote, não o evento"

    Ele começa no `claim` e vale para todos os eventos dele. Escolha um valor maior que o
    tempo de publicar o lote inteiro: um relay que só está lento perde os eventos para
    outro, e eles saem duas vezes.

`markFailed` só altera evento em `pending` ou `sending` e devolve `0` nos outros casos.
Assim, a falha tardia de um relay que perdeu o prazo não ressuscita um evento que outro
já publicou.

!!! warning "`claim` não existe no SQLite"

    SQLite não tem lock de linha, então `forUpdate` lança lá — a política do projeto é
    erro explícito, não fallback silencioso. Num relay de processo único, use `pending()`
    e um `update` seu.

    `pending()` devolve **só** eventos em `pending`: sem `claim`, não há prazo que
    devolva o que ficou em `sending`. Quando o seu relay sobe, nada mais está sendo
    enviado, então é a hora de recuperar:

    ```ts
    await outbox.update({ status: "sending" }, { status: "pending" });
    ```

!!! danger "Publicar é *at least once*"

    O relay pode publicar e morrer antes do `markSent`. O evento sai de novo quando o
    prazo do claim vence. Consumidor precisa ser **idempotente** — isso é propriedade do padrão, não
    limitação desta implementação.

!!! tip "Backoff e dead letter"

    `markFailed(id, error, { retryInMs })` devolve a linha para `pending` só depois do
    prazo; `{ permanent: true }` marca `failed` e para de tentar. Com `attempts` na mão,
    um `WHERE attempts >= 10` é a sua fila de dead letter.

## Recapitulando

- `outboxModel(tabela)` dá o schema; `OutboxRepository` dá o relay.
- Escreva evento e linha de negócio no mesmo `transaction()`.
- `claim` → publique → `markSent`, ou `markFailed` com backoff.
- Dois relays concorrentes pegam lotes disjuntos (PostgreSQL).
- O claim vence depois de `leaseMs`, e o evento de um relay morto é entregue de novo. 🚀
