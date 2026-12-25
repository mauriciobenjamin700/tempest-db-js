# Migrações

O tempest-db-js tem um sistema de migrações inspirado no **Alembic** (SQLAlchemy), e
**explicitamente diferente** da "costura de SQL" de outras ferramentas: tudo flui
por uma **Schema IR + operações tipadas**, e o SQL só nasce no renderer do dialeto.
Você nunca escreve nem versiona um `.sql` solto.

## Comece pela linha de comando

O dia a dia são três arquivos e três comandos. Num projeto com o `tempest-db-js` instalado,
o modelo:

```ts
// models.ts
import { Model, column, sql } from "tempest-db-js";

export class User extends Model {
  static tablename = "users";
  id = column.integer().primaryKey();
  email = column.text().notNull().unique();
  createdAt = column.timestamp().notNull().default(sql.now());
}
```

O config, na raiz do projeto. O `engine.driver` é a conexão, e `migrations` é a pasta:

```ts
// tempest-db.config.ts
import { createEngine } from "tempest-db-js";
import { defineMigrationConfig } from "tempest-db-js/migrations";
import { User } from "./models.ts";

const engine = createEngine(process.env.DATABASE_URL ?? "sqlite:///app.db");

export default defineMigrationConfig({
  driver: engine.driver,
  dialect: engine.dialect,
  migrations: "./migrations",
  models: [User],
});
```

E os comandos:

```bash
npm pkg set type=module   # o config é um módulo ES
npx tempest-db revision -m "create users" --autogenerate --out migrations
npx tempest-db upgrade
npx tempest-db check
```

O `revision --out` cria a pasta, numera o arquivo e só o escreve quando o conteúdo está
pronto: aqui, `migrations/0001_create_users.ts`. Leia, versione no git, e aplique. Mudou o
modelo? Rode `revision` de novo.

Para o PostgreSQL, instale o driver (`npm install postgres`) e aponte a `DATABASE_URL`. Nada
mais muda.

!!! info "Qual Node roda TypeScript"

    O 22.18 e os seguintes rodam sozinhos. Num mais antigo, instale o `tsx`
    (`npm install -D tsx`): o `tempest-db` o encontra e usa. Também o usa quando o Node não dá
    conta, como num `enum` ou num `./models.js` que quer dizer `models.ts`.

    Sem TypeScript, escreva `tempest-db.config.mjs` e `models.mjs`: a migração sai em
    JavaScript.

!!! warning "SQLite no Node 20"

    O `node:sqlite` não existe nele. Instale o `better-sqlite3` e passe
    `{ driver: "better-sqlite3" }` ao `createEngine`.

O resto desta página é o que acontece por baixo, e o que fazer quando o caso não é o comum.

### A pasta das migrações

Todo script da pasta é uma migração, com qualquer nome: a ordem vem do `downRevision` de
cada uma, e não do número. Ficam de fora subpastas, testes, `.d.ts`, `index.*` e nomes que
começam com `_` ou `.`. Um arquivo que não é migração, um vazio e duas revisões iguais são
erros, e não algo pulado em silêncio.

Se você mantém a lista à mão, `migrations: [m1, m2]` continua valendo. Para ler a pasta no
código, no início da aplicação por exemplo:

```ts
import { AsyncMigrationRunner, loadMigrations } from "tempest-db-js/migrations";

const migrations = await loadMigrations(new URL("./migrations", import.meta.url));
await new AsyncMigrationRunner(engine.driver, engine.dialect).upgrade(
  migrations,
  new Date().toISOString(),
);
```

## A API por baixo

Importe de `tempest-db-js/migrations`:

```ts
import {
  reflectSchema, planMigration, generateMigration,
  MigrationRunner, type Migration,
} from "tempest-db-js/migrations";
```

!!! success "Estado"

    Tudo nesta página roda contra SQLite (`node:sqlite`) e PostgreSQL reais na suíte de
    testes, que também gera schemas ao acaso e confere que migrar de A para B deixa o
    banco igual a criá-lo já em B. No MySQL, gerar e aplicar migrações funciona; ainda
    faltam a transação, a trava e o `check`.

## 1. Do modelo ao IR

`reflectSchema` lê suas classes e produz a **IR** — a descrição canônica,
independente de dialeto, do schema:

```ts
const target = reflectSchema([User, Post]);
// { tables: { users: { columns: {...}, primaryKey: ["id"] }, posts: {...} } }
```

## 2. Diff → operações tipadas

`planMigration(atual, alvo, { dialect })` compara dois IR e emite **operações** — nunca
SQL:

```ts
import { emptySchema } from "tempest-db-js/migrations";

const ops = planMigration(emptySchema(), target, { dialect: "sqlite" });
// [ { kind: "create_table", table: {...} }, { kind: "create_table", ... } ]
```

Cada operação tem um **inverso conhecido** (`invert`), o que dá `down()` automático.

O dialeto decide o caminho, porque os bancos não mudam uma tabela do mesmo jeito:

- no **PostgreSQL**, cada mudança vira o `ALTER` dela e nada mais. O que não mudou não é
  tocado, e por isso a numeração de uma chave não se perde;
- no **SQLite**, acrescentar ou apagar uma coluna simples usa o `ALTER TABLE` dele;
  qualquer outra coisa vira **um** `recreate_table` por tabela, por mais que ela mude.

A ordem é a que o banco aceita: a tabela referenciada nasce antes e morre depois, e a
chave estrangeira que fecha um ciclo entra quando as duas tabelas já existem.

!!! check "O que não dá para fazer falha aqui"

    O plano é renderizado, na ida e na volta, antes de virar arquivo. Um `identity()` no
    SQLite, por exemplo, é um erro com o nome da coluna enquanto você ainda está no
    editor, e não no meio de um deploy.

!!! info "`diffSchema`"

    É o comparador puro que o `planMigration` usa. Aceita o mesmo `{ dialect }`, mas não
    conhece renomeações e não confere se o dialeto consegue fazer o que foi pedido.

## 3. Autogenerate → arquivo de migração

`generateMigration` transforma as operações num arquivo TS **editável**, com `up()`
e um `down()` invertido:

```ts
const src = generateMigration({
  revision: "a1b2c3",
  downRevision: [],
  label: "create users",
  operations: ops,
});
// string TS: export const up/down, operações embutidas como dados
```

O arquivo compila em modo `strict` e guarda cada default com o tipo que ele tem:
`bigint`, `Date` e bytes incluídos. Se alguma operação não tem volta, o arquivo carrega
normalmente e o `down()` dele lança um erro dizendo qual é.

### Renomear

Uma coluna que some e outra igual que aparece podem ser uma renomeação ou uma troca. O
comparador não adivinha: sem ninguém dizer, ele apaga uma e cria a outra, **e os dados
vão junto**.

```ts
import { detectSchemaRenames } from "tempest-db-js/migrations";

const current = replaySchema(migrations);
const renames = detectSchemaRenames(current, target);           // (1)!
const ops = planMigration(current, target, { dialect: "postgresql", renames });
```

1. Só aparece aqui o par sem ambiguidade. Se duas colunas do mesmo tipo sumiram, nenhuma
   é sugerida.

O que a renomeação arrasta entra no mesmo plano: a restrição com nome derivado da coluna,
a chave estrangeira de outra tabela, o tipo do enum. Gerar de novo em seguida não
encontra nada.

## 4. Aplicar / reverter

`MigrationRunner` renderiza as operações pro dialeto e executa via driver,
rastreando revisões aplicadas na tabela `tempest_db_js_migrations`:

```ts
import { NodeSqliteDriver } from "tempest-db-js";

const driver = NodeSqliteDriver.open("app.db");
const runner = new MigrationRunner(driver, "sqlite");

runner.upgrade(migrations, new Date().toISOString()); // aplica pendentes (ordem do DAG)
runner.downgrade(migrations, 1);                       // reverte a última
```

Migração escrita à mão usa a fachada `Op`:

```ts
const migration: Migration = {
  revision: "m1",
  downRevision: [],
  up: (op) => op.createTable(reflectTable(User)),
  down: (op) => op.dropTable(reflectTable(User)),
};
```

### Tudo ou nada, e uma vez só

Cada migração roda **em uma transação**, junto com a linha que a registra como
aplicada. Se um comando falha no meio, o banco volta a ser o que era antes dela, e as
anteriores continuam aplicadas:

```ts
import { MigrationFailed } from "tempest-db-js/migrations";

try {
  await runner.upgrade(migrations, new Date().toISOString());
} catch (error) {
  if (error instanceof MigrationFailed) {
    error.revision;  // qual falhou
    error.state;     // "rolled back" | "untouched" | "partly applied"
    error.sql;       // o comando que falhou
    error.completed; // as que esta execução já tinha aplicado
    error.cause;     // o erro do driver
  }
}
```

Dois processos que sobem juntos não rodam a mesma migração duas vezes: o segundo
espera a trava, relê o que está aplicado e segue.

| Banco | Transação | Trava |
| --- | --- | --- |
| PostgreSQL | sim | *advisory lock*, uma por schema |
| SQLite | sim | `BEGIN IMMEDIATE` (espera até 10 s) |
| MySQL | não: cada DDL já faz commit | não |

!!! warning "O SQL da migração não leva `BEGIN` nem `COMMIT`"

    Um `COMMIT` dentro de `op.execute()` encerraria a transação que registra a
    migração. O runner reconhece isso **antes** de rodar qualquer coisa e explica o
    que mudar.

!!! info "Um banco com vários schemas (PostgreSQL)"

    Tudo acontece no `current_schema()`, o primeiro schema do `search_path` que existe:
    a tabela de versões, a trava, o que `check` lê. Com `search_path = tenant, public`, o
    histórico de `public` não vale para `tenant`, que começa vazio e recebe todas as
    migrações.

### Quando o comando não aceita transação

`CREATE INDEX CONCURRENTLY` e `VACUUM` se recusam a rodar dentro de uma transação. No
SQLite, `PRAGMA journal_mode`, `synchronous`, `auto_vacuum` e `page_size` não têm efeito
nela, e o runner os recusa em vez de registrar uma migração que não mudou nada.
Coloque o comando numa migração só dele e desligue a transação:

```ts
const migration: Migration = {
  revision: "m2",
  downRevision: ["m1"],
  transaction: false,                     // (1)!
  up: (op) =>
    op.execute(
      "CREATE INDEX CONCURRENTLY ix_users_name ON users (name)",
      "DROP INDEX CONCURRENTLY ix_users_name",
    ),
  down: () => undefined,                  // (2)!
};
```

1. Em um arquivo gerado, acrescente `transaction: false` ao objeto exportado.
2. Um `down()` que não registra nada recebe o inverso do `up()`.

No PostgreSQL ela continua sob uma trava, agora de sessão. No SQLite não há trava
nesse modo: rode essa migração a partir de um processo só.

!!! danger "Sem transação, uma falha deixa o que já rodou"

    O erro chega com `state: "partly applied"`, e a migração não fica registrada. Um
    `CREATE INDEX CONCURRENTLY` que falha deixa um índice inválido: apague-o antes de
    tentar de novo.

### Reverter

`downgrade(migrations, n)` reverte as `n` últimas, da mais nova para a mais antiga.
`n` é um inteiro a partir de 1; qualquer outra coisa é um `RangeError`.

Num histórico com branches, "a última" é a que foi aplicada por último, segundo o
horário gravado na tabela de versões. Revisões aplicadas juntas têm o mesmo horário, e
entre elas vale a ordem do grafo.

Se o `down()` lança um erro, a reversão para ali e nada muda. É assim que uma migração
diz que não tem volta:

```ts
down: () => {
  throw new Error("os valores antigos foram apagados");
},
```

### SQL escrito à mão

`op.execute()` aceita um script com vários comandos. No SQLite cada comando é
preparado em separado, então o script é dividido, respeitando aspas, comentários e o
corpo de um `CREATE TRIGGER`:

```ts
op.execute(`
  -- preenche a coluna nova
  UPDATE users SET slug = lower(name);
  CREATE INDEX ix_users_slug ON users (slug);
`);
```

Para trazer o SQL de um arquivo, leia-o no topo da migração. `up()` e `down()` são
síncronos: o runner olha o que eles registraram assim que retornam, e recusa uma função
`async` antes de rodar qualquer migração.

```ts
import { readFile } from "node:fs/promises";
import type { Migration } from "tempest-db-js/migrations";

const sql = await readFile(new URL("./slugs.sql", import.meta.url), "utf8");

export default {
  revision: "m3",
  downRevision: ["m2"],
  up: (op) => op.execute(sql),
  down: (op) => op.execute("DROP INDEX ix_users_slug"),
} satisfies Migration;
```

!!! info "A ordem das operações no PostgreSQL"

    As operações rodam na ordem do arquivo. Quando uma precisa de outra escrita mais
    abaixo (a chave estrangeira para o nome novo de uma tabela, o `UNIQUE` que uma chave
    estrangeira ainda usa), o runner adianta só essa. Um `op.execute()` é uma barreira:
    nada passa de um lado para o outro dele.

## 5. Grafo de revisões (DAG)

`downRevision` é uma **lista de pais** — o histórico é um DAG, não uma corrente.
Suporta branches paralelas e merge. `topoOrder` ordena pra aplicar (pais antes de
filhos, determinístico); `heads` mostra as pontas:

```ts
import { topoOrder, heads } from "tempest-db-js/migrations";

topoOrder(migrations); // ordem de aplicação
heads(migrations);      // revisões sem filhos (avisa se > 1)
```

Duas migrações com o mesmo `revision` param tudo com `DuplicateRevision`, que diz quais
são. Só uma delas poderia ficar registrada, e a outra nunca rodaria.

## 6. Mudanças de coluna no SQLite (batch-mode)

O SQLite não faz `ALTER COLUMN`. O tempest-db-js resolve com **table-rebuild** (igual ao
batch mode do Alembic): a operação `recreate_table` cria uma tabela nova com o
schema-alvo, copia as colunas comuns, e troca os nomes — **preservando os dados**.
No PostgreSQL a mesma operação vira só o que mudou: `ALTER/ADD/DROP` de coluna,
restrição e índice.

```ts
// numa migração:
up: (op) => op.recreateTable(reflectTable(UserOld), reflectTable(UserNew)),
```

Uma migração que registra `alter_column`, `add_constraint` ou `drop_constraint`
também roda no SQLite: o runner conhece a tabela pelo histórico e a reconstrói.

O que o rebuild cuida por você:

- as **linhas que apontam para a tabela** ficam: as chaves estrangeiras são desligadas
  fora da transação e voltam ao valor que tinham;
- as **views** continuam funcionando, e os **triggers** e os índices criados à mão são
  recriados;
- o **rowid** é copiado quando a chave não é um inteiro. Um índice FTS5 com
  `content='docs'` aponta para ele;
- antes do commit, `PRAGMA foreign_key_check` procura órfãos **novos**, e cada trigger é
  compilado com um `EXPLAIN` de `INSERT`, `UPDATE` e `DELETE`. Se algo quebrou, a migração
  falha e é desfeita;
- uma cópia `__new_<tabela>` deixada por uma execução interrompida é removida. Se ela tem
  linhas que a tabela não tem, o rebuild para e diz quantas são;
- **toda linha é mantida**, mesmo quando nenhuma coluna permanece. Uma chave inteira nova
  recebe o número que a linha tinha, e as outras colunas recebem o default delas.

!!! warning "Coluna obrigatória sem valor"

    Se uma coluna nova é obrigatória, não tem default e a tabela tem linhas, a migração para
    e nada muda. Trocar `id` por um `uid` de texto é o caso comum. Se é só um nome novo, gere
    a migração de novo com `--rename-column`. Senão, dê um default à coluna, preencha-a numa
    migração anterior, ou apague as linhas com `op.execute()` antes da mudança.

!!! warning "Coluna que as migrações não conhecem"

    Se a tabela tem uma coluna criada fora das migrações, o rebuild a apagaria. Ele
    para e diz qual é: declare-a no modelo, ou apague-a numa migração.

### O que o rebuild não conhece

A tabela nova é escrita a partir das migrações. Se a que está no banco tem algo que elas
não dizem (`AUTOINCREMENT`, `COLLATE`, um `CHECK` escrito à mão, `STRICT`,
`WITHOUT ROWID`, uma coluna gerada, um `UNIQUE` ou um `DEFAULT` que ninguém declarou), o
rebuild levaria isso embora. A migração para antes de mudar qualquer coisa e lista o que
seria perdido:

```text
table users has to be rebuilt, and the new one would not have what the migrations do not
know about it: AUTOINCREMENT; COLLATE NOCASE on email. Declare it in the model where
there is a way to, or say in the migration that it may go:
mayLose: { "users": ["AUTOINCREMENT","COLLATE NOCASE on email"] }.
```

Um `CHECK` ou um `UNIQUE` você declara no modelo, e ele deixa de ser uma perda. Para o
resto, aceite no arquivo da migração:

```ts
export default {
  revision: "m4",
  downRevision: ["m3"],
  mayLose: { users: ["AUTOINCREMENT", "COLLATE NOCASE on email"] }, // (1)!
  up: (op) => op.recreateTable(before, after),
  down: (op) => op.recreateTable(after, before),
} satisfies Migration;
```

1. Só o que está na lista pode ir. Se o banco de produção tem algo que o seu não tem, a
   migração para lá também.

## 7. Drift: o banco diverge dos modelos?

`checkDriftAsync` lê o schema vivo e compara com os modelos. Devolve uma lista de
divergências; vazia quer dizer que está tudo igual:

```ts
import { checkDriftAsync } from "tempest-db-js/migrations";

const issues = await checkDriftAsync(driver, "postgresql", [User, Post]);
if (issues.length > 0) {
  console.error("schema drift:", issues); // ótimo como gate de CI
}
```

No SQLite com driver síncrono, `checkDrift(driver, models)` responde sem `await`.

| O que é comparado | PostgreSQL | SQLite |
| --- | --- | --- |
| Tabelas e colunas, faltando ou sobrando | ✅ | ✅ |
| Tipo | com tamanho, precisão, fuso, `json`/`jsonb`, valores do enum e elemento do array | por afinidade: `varchar` e `TEXT` são o mesmo |
| Obrigatoriedade e chave primária | ✅ | ✅ |
| Numeração (`identity()` e a da chave) | ✅ | — |
| `UNIQUE` e chave estrangeira, com `ON DELETE`/`ON UPDATE` | ✅ | ✅ |
| Índice: nome, colunas, unicidade e se é parcial | ✅ | ✅ |
| `CHECK` | só o nome | — |

No PostgreSQL vale o schema em que o nome sem prefixo resolve (`public`, a não ser que o
`search_path` diga outra coisa).

!!! info "O que fica de fora"

    O texto de um `CHECK`, o do predicado de um índice parcial e o de um default voltam do
    banco reescritos, e compará-los com o modelo acusaria cada diferença de grafia. Um
    índice sobre uma expressão (`lower(email)`) não pode ser declarado no modelo, então
    também não é cobrado.

## 8. CLI (programática)

`runMigrationCli(argv, config)` despacha comandos estilo Alembic e devolve linhas +
exit code (testável; um `bin` fino só liga em `process.argv`/`process.exit`). É
**async**, e aceita driver sync (SQLite) ou async (PostgreSQL, MySQL):

```ts
import { runMigrationCli } from "tempest-db-js/migrations";

const config = { driver, dialect: "sqlite" as const, migrations, models: [User, Post] };
await runMigrationCli(["upgrade"], config);                 // aplica pendentes
await runMigrationCli(["upgrade", "--sql"], config);        // imprime SQL (offline)
await runMigrationCli(["downgrade"], config);               // reverte a última
await runMigrationCli(["downgrade", "3"], config);          // reverte as três últimas
await runMigrationCli(["current"], config);                 // revisões aplicadas
await runMigrationCli(["history"], config);                 // DAG
await runMigrationCli(["heads"], config);                   // pontas
await runMigrationCli(["check"], config);                   // drift + diff (gate de CI)
await runMigrationCli(["revision", "-m", "x", "--autogenerate"], config);
```

`replaySchema(migrations)` reconstrói a IR "atual" sem banco — é o que o
`--autogenerate` compara com os modelos.

| Comando | Faz |
| --- | --- |
| `current` | Lista as revisões aplicadas. |
| `history` / `heads` | Mostra o histórico, com ✓ no que já rodou / as pontas dele. |
| `upgrade` | Aplica as pendentes. |
| `upgrade --sql` | Imprime o script e não muda nada. |
| `downgrade [N]` | Reverte as `N` últimas; sem `N`, uma. |
| `check` | Compara banco, migrações e modelos. Sai com 1 se algo difere, se há migração pendente ou se o banco tem uma revisão que nenhum arquivo tem. |
| `revision -m <msg>` | Imprime uma migração vazia. |
| … `--out <pasta>` | Escreve num arquivo novo da pasta, em vez de imprimir. |
| … `--autogenerate` | Preenche com a diferença entre as migrações e os modelos. |
| … `--autorename` | Trata como renomeação todo par sem ambiguidade. |
| … `--rename-table <de>:<para>` | Diz uma renomeação de tabela. Pode repetir. |
| … `--rename-column <tabela>.<de>:<para>` | Diz uma renomeação de coluna. Pode repetir. |
| … `--repair` | Preenche com o que falta no banco segundo as próprias migrações. |

!!! danger "Argumento desconhecido é erro, e nada roda"

    Estes comandos mudam e apagam dados de produção, então nada é ignorado em silêncio.
    `downgrade base`, `downgrade -1`, `upgrade head` e um `--sql` com erro de digitação
    saem com código 1 e não tocam no banco.

O `tempest-db --help` (ou `-h`) lista os comandos e o `tempest-db --version` diz a versão;
nenhum dos dois precisa de config.

!!! note "O config errado para antes do banco"

    Um `dialect` que não existe (`"postgres"` em vez de `"postgresql"`) e dois modelos com
    o mesmo `tablename` são erros, com código de saída 1.

O executável `tempest-db` faz o mesmo com o config do diretório (ou de `--config`),
**fecha o driver** no fim e termina sozinho. O `runMigrationCli` deixa o driver aberto,
porque quem o abriu ainda pode precisar dele.

```bash
npx tempest-db revision -m "add role" --autogenerate --out migrations
```

Sem o `--out`, a migração vai para a saída padrão, em TypeScript. As perguntas sobre renomeação e os avisos vão para a
de erro, e cada tabela ou coluna que a migração apaga ganha um aviso com o comando que a
transformaria em renomeação. Também há aviso quando o tipo novo guarda menos que o antigo
(`numeric` para `integer`, `timestamp` para `date`, um `varchar` mais curto), com o que
acontece aos valores.

### O script do `--sql`

É o que o `upgrade` faria, completo: cria a tabela de versões, põe cada migração na sua
transação e registra a revisão. Quem o roda à mão pode seguir com o `upgrade` depois.

=== "SQLite"

    ```bash
    npx tempest-db upgrade --sql > pendentes.sql
    sqlite3 app.db < pendentes.sql
    ```

=== "PostgreSQL"

    ```bash
    npx tempest-db upgrade --sql > pendentes.sql
    psql "$DATABASE_URL" -f pendentes.sql
    ```

Os dois clientes seguem em frente depois de um erro, por padrão. As primeiras linhas do
script mandam parar no primeiro (`.bail on` e `\set ON_ERROR_STOP on`), e então o código de
saída diz se deu certo.

O script vale para o banco que o comando leu, no estado em que estava: ele lê sem mudar
nada, e recusa o que o `upgrade` recusaria. Rodar o mesmo script duas vezes, ou com uma
migração no meio, dá erro e não muda nada.

!!! warning "Em outro cliente, apague as linhas que começam com `.` ou `\`"

    Elas são comandos do `sqlite3` e do `psql`. Configure o seu cliente para parar no
    primeiro erro e para usar uma conexão só.

    Se ele não parar, o script ainda se protege: cada transação confere no fim se as
    migrações anteriores estão lá, se todas as linhas foram copiadas e se nenhuma ficou sem
    a linha que referencia, e se desfaz inteira quando algo falta. O erro diz o que foi:
    `NOT NULL constraint failed: tempest_db_js_checks.every_row_was_copied`. O que ele não
    vê é a falha de um `op.execute()` no SQLite, ou de qualquer comando de uma migração com
    `transaction: false`.

### Consertar um banco que não é o que as migrações dizem

Versões até a 0.11 registravam no PostgreSQL algumas mudanças sem fazê-las: uma coluna
que virou enum ficava `TEXT`, uma chave perdia a numeração, e um `UNIQUE` ou uma chave
estrangeira mudados numa coluna existente não mudavam. Uma tabela renomeada deixava o tipo
do enum com o nome antigo (`accounts_role` numa coluna de `users`). As migrações estão certas e o
banco não, então o `--autogenerate` não vê nada. O `check` vê, e avisa:

```bash
npx tempest-db check
npx tempest-db revision -m "repair" --repair --out migrations
npx tempest-db upgrade
```

O `--repair` compara o banco com o histórico, e por isso pede que não haja migração
pendente. Cada operação confere antes de agir: a mesma migração não faz nada num banco
que está certo, e reverter também não.

!!! warning "Leia a migração antes de aplicar"

    Uma restrição que nenhuma migração declara é apagada, e pode ter sido criada à mão de
    propósito. Cada uma aparece num aviso ao gerar.

!!! info "Sync e async pelo mesmo caminho"

    O CLI roda tudo no `AsyncMigrationRunner`, que aceita os dois tipos de
    driver. Um driver sync e um async têm a mesma forma — a diferença só aparece
    no valor de retorno, e `await` normaliza os dois. Por isso não existe flag
    `async` no config para você errar.

!!! warning "`check` por dialeto"

    `checkDriftAsync` roteia: **SQLite** pelos `PRAGMA`s, **PostgreSQL** pelo
    `pg_catalog`, e **MySQL** devolve uma mensagem explícita de "não implementado" — a
    introspecção MySQL ainda não existe.

## 9. Backup e restore

O passo que todo runbook pede **antes** de rodar migração em produção:

```bash
tempest-db backup out/app-2026-09-05.dump --url "$DATABASE_URL"
tempest-db restore out/app-2026-09-05.dump --url "$DATABASE_URL"
```

Sem `--url`, usa `DATABASE_URL`. Também dá para chamar programaticamente
(`backupDatabase(url, file)` / `restoreDatabase(url, file)`).

| Banco | Backup | Restore |
| --- | --- | --- |
| PostgreSQL (`.dump`) | `pg_dump --format=custom` | `pg_restore` |
| PostgreSQL (`.sql`) | `pg_dump` plano | `psql --single-transaction` |
| SQLite | `VACUUM INTO` | cópia do arquivo |

A **extensão** escolhe o formato, então os dois comandos não podem discordar sobre o
arquivo.

O restore não mexe no que já existe, a não ser que você peça com `--force`
(`{ force: true }`):

| Restore | Sem `--force` | Com `--force` |
| --- | --- | --- |
| SQLite | recusa um arquivo que já existe | troca o arquivo de uma vez; se algo falhar, o antigo fica inteiro, com o que estava no `-wal` dele. Recusa um backup vazio |
| `.dump` | falha nas tabelas que já existem, sem duplicar as linhas delas | apaga cada objeto antes de recriar |
| `.sql` | restaura tudo ou nada: para no primeiro erro e desfaz | igual; só acontece o que está escrito no arquivo |

!!! warning "Pare a aplicação antes de restaurar um SQLite"

    Uma conexão já aberta continua lendo e gravando no arquivo antigo, que não tem mais
    nome. Reinicie o serviço depois do restore.

!!! danger "No SQLite, copiar o arquivo **não** é backup"

    Com WAL ligado, o `.db` sozinho não é o banco inteiro — parte dos dados está no
    `-wal`. `VACUUM INTO` produz um arquivo consistente **mesmo com outra conexão
    escrevendo**, e é por isso que ele é usado aqui em vez de `cp`.

!!! info "A senha vai por `PGPASSWORD`, nunca em `argv`"

    Qualquer processo da máquina lê a linha de comando alheia. A senha da URL é passada
    por variável de ambiente ao processo filho, venha ela antes do host ou em
    `?password=`, e não aparece no erro de um comando que falha.

!!! tip "Sufixo de driver é removido"

    `postgresql+asyncpg://…` é URL de serviço Python; o `pg_dump` não conhece esse
    esquema. O sufixo sai antes de montar o comando.

Ferramenta ausente no PATH vira erro nomeado (`BackupToolMissing`), não stack trace de
spawn. `backup`/`restore` são despachados **antes** do carregamento do config: um banco
que ainda não migra é exatamente o que alguém precisa dumpar.

## Recap

- `reflectSchema(models)` → IR; `planMigration(atual, alvo, { dialect, renames })` →
  operações tipadas, só do que mudou.
- `generateMigration(...)` → arquivo TS editável com `up()`/`down()` invertido.
- `MigrationRunner.upgrade/downgrade` aplica/reverte de verdade, com version table;
  o CLI usa o `AsyncMigrationRunner` e roda nos 3 bancos.
- Cada migração é **uma transação sob uma trava** (PostgreSQL e SQLite); quem não
  aceita transação declara `transaction: false`.
- `check` compara banco, migrações e modelos; `revision --repair` conserta um banco que
  não é o que as migrações dizem.
- Argumento desconhecido no CLI é erro, e nada roda.
- Grafo **DAG** (`topoOrder`/`heads`) suporta branch/merge.
- **SQL só no renderer do dialeto** — nunca um `.sql` solto.
