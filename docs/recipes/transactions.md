# Transações e savepoints

**Problema:** algumas operações só fazem sentido **juntas** — debitar de uma conta e
creditar em outra, criar um pedido e baixar o estoque. Se a segunda falha, a primeira
**não pode** ficar de pé.

**Solução:** `engine.transaction(fn)` roda seu bloco numa transação: **commit** se tudo
der certo, **rollback** automático se qualquer coisa lançar. Pra rollback parcial, há
`beginNested` (savepoints).

## A teoria em uma frase

`transaction(fn)` faz `BEGIN`, roda `fn`, e então `COMMIT` — mas se `fn` lança, faz
`ROLLBACK` e re-lança o erro. Você nunca precisa lembrar de fechar a transação na mão.

## Tudo ou nada

```ts
import { createEngine, insert, update } from "tempest-db-js";

const engine = createEngine("sqlite:///bank.db");

await engine.transaction(async (tx) => {
  await tx.execute(update(Account).set({ balance: 90 }).where({ id: 1 }));
  await tx.execute(update(Account).set({ balance: 110 }).where({ id: 2 }));
  // chegou aqui sem lançar → COMMIT automático
});
```

Se a segunda linha lançar (saldo insuficiente, violação de constraint, etc.), a
**primeira é desfeita** — as duas contas voltam ao estado anterior.

!!! danger "Não capture o erro silenciosamente dentro do bloco"

    O rollback é disparado pela **exceção propagando pra fora** de `fn`. Se você
    `try/catch` tudo lá dentro e engole o erro, o `transaction` acha que deu certo e
    faz **commit**. Deixe o erro subir (ou re-lance) quando quiser abortar.

    No **PostgreSQL** não há o que commitar: depois da primeira instrução que falha o
    servidor recusa o resto e responde ao `COMMIT` com um rollback. O `transaction()`
    então lança `TransactionError`, com aquele primeiro erro em `cause`. Para seguir
    depois de uma falha esperada, rode a instrução dentro de `beginNested`.

    O **SQLite** e o **MySQL** também encerram uma transação sozinhos: por um deadlock,
    por disco cheio, por `INSERT OR ROLLBACK`. O que rodasse depois seria gravado sozinho,
    então o bloco recusa toda instrução seguinte com `TransactionError`, e a falha que
    encerrou a transação vem em `cause`. Para tentar de novo, rode o bloco inteiro.

## Savepoints: rollback parcial

`beginNested` cria um **savepoint** — uma sub-transação que pode reverter sozinha sem
derrubar a transação externa. Útil pra "tente isso; se falhar, siga sem ele":

```ts
await engine.transaction(async (tx) => {
  await tx.execute(insert(Order).values({ userId: 1, total: "100.00" }));

  try {
    await tx.beginNested(async (sp) => {
      await sp.execute(insert(Coupon).values({ orderId: 1, code: "INVALIDO" }));
      // se isso violar uma constraint, só ESTE savepoint reverte
    });
  } catch {
    // o cupom falhou, mas o pedido continua de pé — seguimos sem desconto
  }

  await tx.execute(update(Order).set({ status: "confirmado" }).where({ id: 1 }));
  // COMMIT: pedido criado + confirmado; cupom descartado
});
```

### Vários savepoints ao mesmo tempo

```ts
await engine.transaction(async (tx) => {
  const saves = lines.map((line) =>
    tx.beginNested((sp) => sp.execute(insert(Item).values(line)).one()),
  );
  const outcomes = await Promise.allSettled(saves); // (1)!
  await report(tx, outcomes);
});
```

1. `allSettled`, e não `all`: com `all`, a primeira falha segue adiante enquanto as
   outras linhas ainda estão rodando.

Os savepoints de uma conexão são uma **pilha**: desfazer um desfaz tudo o que rodou
depois que ele abriu, não importa quem rodou. Por isso eles rodam **um depois do outro**,
na ordem em que foram pedidos, e só o que falhou é desfeito. Pelo mesmo motivo, enquanto
um savepoint está aberto:

| Instrução | O que acontece |
| --- | --- |
| vinda do corpo do savepoint, por qualquer sessão da transação | roda na hora |
| pedida no `sp`, venha de onde vier | roda na hora |
| do resto da transação | espera o savepoint terminar |

!!! danger "O savepoint não pode esperar por trabalho de fora dele"

    Uma instrução começada **fora** do savepoint está na fila, esperando ele terminar. Se
    o corpo do savepoint fizer `await` nela, um espera pelo outro para sempre. Aparece
    com um agrupador de consultas (como o DataLoader) dividido entre o código de dentro e
    o de fora: a consulta agrupada pertence a quem a começou. Crie o agrupador dentro do
    savepoint, ou espere a consulta antes de abri-lo.

!!! warning "Espere todo `beginNested`"

    Se a transação, ou o savepoint de fora, terminar com um savepoint ainda rodando, ela
    é desfeita e lança `TransactionError`: não há como gravar metade dele. O `sp` deixa
    de funcionar quando o savepoint termina, como o `tx`.

    Quando um savepoint **não pode** ser desfeito (a conexão caiu, por exemplo), a
    transação inteira também não é gravada: o commit lança `TransactionError`, com o
    motivo em `cause`.

!!! info "Sync também tem transação"

    Em SQLite síncrono (`createSyncEngine`), `engine.transaction((tx) => { ... })`
    funciona igual — sem `await`. Ótimo pra seeds e scripts.

    ```ts
    sync.transaction((tx) => {
      tx.execute(insert(User).values({ name: "seed", age: 1, nickname: null }));
    });
    ```

    Passar uma função `async` a ele lança `TransactionError` e desfaz o bloco: o commit
    aconteceria no primeiro `await`, com metade do trabalho por fazer.

## Blocos aninhados: um COMMIT só

`transaction()` é **re-entrante**. Um bloco aberto dentro de outro, na mesma sessão,
adere ao de fora: um `BEGIN`, um `COMMIT`, e a falha interna derruba tudo.

```ts
const session = engine.session();
const orders = new BaseRepository(Order, session);
const items = new BaseRepository(Item, session);

await session.transaction(async () => {
  await orders.create({ id: 1, total: 10 });   // sem COMMIT aqui
  await items.createMany(lines);               // nem aqui
});                                            // um COMMIT no fim
```

Isso é o que faz um service que orquestra vários repositories funcionar: todos seguram
a **mesma sessão**, então todos enxergam o mesmo bloco aberto. Sem re-entrância, o
segundo `transaction()` emitiria um `BEGIN` dentro de outro.

```ts
session.transactionDepth;   // 0 fora, 1 no bloco, 2 no aninhado
session.inTransaction;      // boolean
```

!!! danger "Aninhado não é recuperável — savepoint é"

    Falha em bloco aninhado **derruba o bloco inteiro**, inclusive o trabalho de fora.
    Para recuperar de uma falha interna sem descartar o resto, use `beginNested`, que é
    `SAVEPOINT` de verdade:

    ```ts
    await session.transaction(async (tx) => {
      await orders.create(order);                       // fica
      await tx.beginNested(async (sp) => {
        await risky(sp);                                // se falhar, só isto volta
      }).catch(logAndContinue);
      await audit.create(entry);                        // continua rodando
    });
    ```

    `beginNested` precisa de um bloco aberto: fora de uma transação ele lança
    `TransactionError`, em qualquer banco.

## Quem participa do bloco

O bloco pertence ao **código que ele chama**, não ao objeto `session`. Tudo o que `fn`
executa, por mais fundo que esteja, roda na conexão do bloco ao usar a sessão onde ele
foi aberto: repository, outbox, auditoria, handler de signal.

Duas requisições podem dividir a mesma sessão ao mesmo tempo. Cada uma abre o próprio
bloco, e o rollback de uma não toca no trabalho da outra.

| Dentro do bloco você usa | O que acontece |
| --- | --- |
| `tx`, a sessão recebida | roda no bloco |
| a sessão onde o bloco foi aberto | roda no bloco |
| outra sessão, no PostgreSQL ou no MySQL | roda **fora**, em outra conexão do pool |
| outra sessão, no SQLite | roda no bloco: a conexão é uma só |

!!! warning "O `tx` só vale dentro do bloco"

    Guardar o `tx` e usá-lo depois do fim lança `TransactionError`. O caso comum é um
    `Promise.all` em que uma parte falha: o bloco faz rollback na hora, e a parte que
    ainda estava rodando recebe o erro na próxima instrução, em vez de gravar fora da
    transação. Espere tudo o que o bloco começa.

!!! info "No SQLite assíncrono, um bloco por vez"

    A conexão é uma só, então o bloco a segura até terminar, e quem está fora espera a
    vez, em ordem de chegada. Dentro do bloco ninguém espera. Só não dá para abrir uma
    segunda transação **independente** ali (`engine.transaction` dentro de
    `engine.transaction`): ela esperaria por si mesma, então lança `TransactionError`.
    Use `tx.transaction` para aderir ou `tx.beginNested` para um savepoint.

    Pelo mesmo motivo, não deixe o bloco esperar por trabalho que outra requisição faz
    no mesmo engine: essa outra está na fila, esperando o bloco. Vale também para um
    savepoint e o resto da transação dele, em
    [qualquer banco](#varios-savepoints-ao-mesmo-tempo).

## Nível de isolamento

O nível é pedido no bloco, não no engine:

```ts
await session.transaction(
  async (tx) => {
    await claimBatch(tx);
  },
  { isolation: "serializable" },
);
```

| Nível | PostgreSQL | SQLite | MySQL |
| --- | --- | --- | --- |
| `read uncommitted` | aceita (age como `read committed`) | **erro** | aceita |
| `read committed` | default | **erro** | aceita |
| `repeatable read` | aceita | **erro** | default |
| `serializable` | aceita | único que existe | aceita |

O SQLite roda um escritor por vez, então o único nível que ele tem **é** serializable —
não há sintaxe para pedir outro nem nível mais fraco para onde cair. Pedir outro
**lança**, porque quem escreveu `repeatable read` estava raciocinando sobre uma
garantia.

### Bloco somente-leitura

```ts
await session.transaction(async (tx) => report(tx), { readOnly: true });
```

`BEGIN ... READ ONLY` no PostgreSQL, `START TRANSACTION READ ONLY` no MySQL: o **banco**
recusa a escrita, não a aplicação. No SQLite lança — `PRAGMA query_only` é por conexão,
não por transação.

!!! danger "Serializable devolve erro, e o erro é normal"

    Sob `serializable` o PostgreSQL aborta uma das transações concorrentes com
    `could not serialize access` (SQLSTATE `40001`). Isso não é bug: é o banco dizendo
    que as duas juntas violariam a serialização. **O chamador precisa repetir** a
    transação — sem retry, `serializable` só troca dado errado por erro.

!!! warning "Característica só no bloco mais externo"

    Isolamento é fixado quando a transação abre. Pedir num bloco aninhado (que adere ao
    de fora) lança, em vez de fingir que foi aplicado.

## Recap

- `engine.transaction(fn)` → `COMMIT` no sucesso, `ROLLBACK` se `fn` lançar.
- Deixe o erro **propagar** pra abortar — engolir o erro causa commit indevido.
- `tx.beginNested(fn)` → savepoint; reverte só a sub-transação.
- Savepoints pedidos juntos rodam um depois do outro; o resto da transação espera.
- Repositories na sessão de fora participam do bloco; outra requisição, não.
- Terminou o bloco, o `tx` deixa de funcionar.
- Vale pra async (`createEngine`) e sync (`createSyncEngine`).
