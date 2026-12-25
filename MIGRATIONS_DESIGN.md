# tempest-db-js — Design das Migrações (Fase 6)

> Design detalhado do sistema de migrações. Inspiração explícita: **Alembic**
> (SQLAlchemy). Anti-inspiração explícita: a "costura de SQL" do **drizzle-kit**.

## Decisões travadas

| Decisão | Escolha | Por quê |
|---|---|---|
| Migração é... | **Script TS com `up()`/`down()`** chamando uma API de operações tipadas | Nunca SQL string solto; reversível; data migration + DDL no mesmo arquivo. |
| Fonte do "estado atual" | **Híbrido**: replay das migrações → IR virtual (diff aqui) **+** introspecção do banco só pra detectar drift | Gera revision sem DB conectado; ainda alerta divergência. |
| Grafo de revisões | **DAG desde o início** (`down_revision` é lista) | Branch/merge entre devs sem colisão de head. |
| Reversibilidade | **`down()` autogerado e editável**; op irreversível emite `down()` com `throw` + TODO | Garante rollback de verdade (o que falta no Drizzle). |
| Render de SQL | **Por dialeto, na borda** (SQLite/Postgres), nunca pelo usuário | DDL correto por banco; SQLite ganha batch mode. |

## Anti-goals (o que NÃO queremos)

- ❌ Pasta de `.sql` crus que o dev edita na mão.
- ❌ Migração sem `down()` (rollback impossível).
- ❌ Rename de coluna virar `DROP` + `ADD` silencioso (perde dados).
- ❌ Snapshot opaco como única fonte (cego a drift).
- ❌ Lógica de DDL espalhada — SQL só nasce no renderer do dialeto.

---

## 1. Arquitetura em camadas

O segredo anti-Drizzle: **tudo flui por uma IR de schema + operações tipadas. SQL
só aparece na última borda.**

```text
┌─────────────────────────────────────────────────────────────────┐
│  FONTES DE ESTADO (cada uma produz a MESMA Schema IR)             │
│                                                                   │
│   Modelos (classes)  ──reflect──►  IR-alvo                        │
│   Migrações (replay) ──replay───►  IR-atual  ◄── fonte da verdade │
│   Banco real         ──introspect─► IR-banco  ── só drift check   │
└─────────────────────────────────────────────────────────────────┘
                 │ IR-alvo            │ IR-atual
                 ▼                    ▼
          ┌──────────────────────────────────┐
          │  DIFFER  (IR × IR → Operações[])  │
          └──────────────────────────────────┘
                 │ Operação[] (tipadas, reversíveis)
        ┌────────┴─────────┐
        ▼                  ▼
┌───────────────┐   ┌──────────────────────────────┐
│ AUTOGENERATOR │   │ RUNTIME EXECUTOR              │
│ Ops → script  │   │ up()/down() chamam op.* que   │
│ TS up()/down()│   │ → RENDERER do dialeto → SQL   │
└───────────────┘   └──────────────────────────────┘
```

Camadas e responsabilidades:

| Camada | Entrada | Saída | Onde mora |
|---|---|---|---|
| **Reflect** | Classes `Model` | `SchemaIR` | `migrations/reflect.ts` |
| **Replay** | Arquivos de migração | `SchemaIR` | `migrations/replay.ts` |
| **Introspect** | Conexão de banco | `SchemaIR` | `dialects/*/introspect.ts` |
| **Differ** | 2× `SchemaIR` | `Operation[]` | `migrations/diff.ts` |
| **Operations** | — | tipos + inverso | `migrations/operations.ts` |
| **Renderer** | `Operation` + dialeto | SQL parametrizado | `dialects/*/ddl.ts` |
| **Autogenerator** | `Operation[]` | arquivo `.ts` de migração | `migrations/codegen.ts` |
| **Graph** | Arquivos de migração | DAG + heads | `migrations/graph.ts` |
| **Runner** | DAG + DB | aplica/reverte + version table | `migrations/runner.ts` |
| **CLI** | argv | orquestra tudo | `cli/` |

---

## 2. Schema IR (a peça central)

A IR é a descrição **canônica e dialect-neutral** de um schema. As três fontes
(reflect, replay, introspect) produzem a mesma estrutura, então o differ compara
maçã com maçã. Reusa o `ColumnType` já existente em `src/index.ts`.

```ts
interface SchemaIR {
  readonly tables: Record<string, TableIR>; // chaveado por nome de tabela
}

interface TableIR {
  readonly name: string;
  readonly columns: Record<string, ColumnIR>;
  readonly primaryKey: readonly string[];        // colunas da PK (composta = N)
  readonly uniques: readonly UniqueIR[];
  readonly indexes: readonly IndexIR[];
  readonly foreignKeys: readonly ForeignKeyIR[];
  readonly checks: readonly CheckIR[];
}

interface ColumnIR {
  readonly name: string;
  readonly type: ColumnType;        // { kind, meta } — reusado do core
  readonly notNull: boolean;
  readonly default: DefaultIR | null;
}

// Default precisa distinguir literal de expressão SQL pra render correto e diff estável.
type DefaultIR =
  | { readonly kind: "literal"; readonly value: string | number | boolean | null }
  | { readonly kind: "expression"; readonly sql: string } // ex.: "now()", "gen_random_uuid()"
  | { readonly kind: "sequence" }                          // autoincrement / serial

interface ForeignKeyIR {
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
  readonly onDelete: FkAction;  // "cascade" | "restrict" | "set null" | "no action"
  readonly onUpdate: FkAction;
}
// UniqueIR, IndexIR, CheckIR análogos.
```

!!! nota
    A IR é **serializável** (JSON puro). Isso permite snapshot opcional em disco
    pra acelerar replay em históricos longos (cache), mas a fonte da verdade
    continua sendo o replay das migrações — o snapshot é só derivado/cacheado.

---

## 3. Catálogo de operações (tipadas + reversíveis)

Cada operação é um objeto tipado com um **inverso conhecido**. É isso que dá `down()`
autogerado e DDL por dialeto. Espelha o `op.*` do Alembic.

```ts
type Operation =
  | { kind: "create_table"; table: TableIR }
  | { kind: "drop_table"; table: TableIR }                 // guarda IR p/ inverter
  | { kind: "rename_table"; from: string; to: string }
  | { kind: "add_column"; table: string; column: ColumnIR }
  | { kind: "drop_column"; table: string; column: ColumnIR } // guarda ColumnIR p/ recriar
  | { kind: "alter_column"; table: string; name: string;
      from: ColumnIR; to: ColumnIR }                       // from/to → inverso trivial
  | { kind: "rename_column"; table: string; from: string; to: string }
  | { kind: "create_index"; table: string; index: IndexIR }
  | { kind: "drop_index"; table: string; index: IndexIR }
  | { kind: "add_constraint" | "drop_constraint"; table: string;
      constraint: NamedConstraint }                        // unique, FK ou check com nome
  | { kind: "alter_primary_key"; table: string;
      from: readonly string[]; to: readonly string[] }
  | { kind: "recreate_table"; from: TableIR; to: TableIR } // rebuild do SQLite
  | { kind: "repair"; table: string; fix: RepairFix }      // só PostgreSQL; veja §6
  | { kind: "execute"; up: string; down: string | null }   // escape hatch (data migration)
```

**Regra de inverso** (`invert(op): Operation`):

| Operação | Inverso |
|---|---|
| `create_table` | `drop_table` (mesma IR) |
| `drop_table` | `create_table` (IR guardada) |
| `add_column` | `drop_column` |
| `drop_column` | `add_column` (ColumnIR guardada) |
| `alter_column {from,to}` | `alter_column {from:to, to:from}` |
| `rename_*` | `rename_*` trocando from/to |
| `create_index` | `drop_index` (e vice-versa) |
| `add_constraint` | `drop_constraint` (e vice-versa) |
| `alter_primary_key` / `recreate_table` | a mesma, trocando `from`/`to` |
| `repair` | ela mesma: o schema que deixa é o que o histórico já tinha |
| `execute {up,down}` | `execute {up:down, down:up}`; se `down` for `null` → **irreversível** |

Como cada op carrega o necessário pra se inverter (a IR de uma tabela/coluna
dropada fica embutida), o `down()` autogerado é **completo**, não um stub.

---

## 4. Formato do arquivo de migração

Script TS, editável, com identidade no grafo. **Sem SQL string** no caso comum —
só chamadas `op.*`. O `op.execute()` existe pro caso de data migration.

```ts
// migrations/20260629_143000_add_role_to_users.ts
import type { Migration, Op } from "tempest-db-js/migrations";

export const revision = "7f3a9c2b";
export const downRevision: string[] = ["a1b2c3d4"]; // lista → suporta merge (DAG)
export const label = "add role to users";

export const up = (op: Op): void => {
  op.addColumn("users", {
    name: "role",
    type: { kind: "enum", meta: { values: ["admin", "user", "guest"] } },
    notNull: true,
    default: { kind: "literal", value: "user" },
  });
  op.createIndex("users", { name: "ix_users_role", columns: ["role"] });
};

export const down = (op: Op): void => {
  // autogerado invertendo up(), editável
  op.dropIndex("users", { name: "ix_users_role", columns: ["role"] });
  op.dropColumn("users", { name: "role", type: { kind: "enum", meta: { values: ["admin", "user", "guest"] } }, notNull: true, default: { kind: "literal", value: "user" } });
};
```

`Op` é a fachada que o runtime injeta: cada método empilha uma `Operation`, e o
runner a manda pro renderer do dialeto ativo. Em modo `--sql`, o SQL vira um script
para outra pessoa rodar (§9).

!!! danger "Operações irreversíveis"
    Quando o autogenerate não consegue inverter com segurança (ex.: `op.execute` de data
    migration sem `down`), o `down()` gerado **lança erro ao ser chamado**:
    ```ts
    export const down = (): void => {
      throw new Error("irreversible migration: execute() operation has no down SQL");
    };
    ```
    Lança dentro da função, e não no módulo: o arquivo precisa carregar, ou o histórico
    inteiro para. Drop de coluna **tem** inverso (a coluna volta, os dados não), e por
    isso o que ele faz é um aviso na geração.

---

## 5. Grafo de revisões (DAG)

`down_revision` é **lista de pais** → o histórico é um DAG, não uma corrente.

```text
a1 → b2 → c3 ─┐
              ├─ merge(e5) → f6
        d4 ───┘
```

- **`revision`**: id curto estável (hash, ex. `7f3a9c2b`). Não usar timestamp como
  id (timestamp vai no nome do arquivo só pra ordenação visual).
- **`downRevision: string[]`**: 0 pais = migração inicial; 1 pai = linear; 2+ =
  merge.
- **head(s)**: revisões sem filhos. Duas branches paralelas = 2 heads → `tempest-db-js
  merge` cria uma revisão de merge com os dois como pais.
- **Ordem de aplicação**: ordenação topológica do DAG. Empates resolvidos de forma
  determinística (por id) pra builds reprodutíveis.
- **Detecção de ciclo**: o loader valida que o grafo é acíclico; ciclo = erro.
- **Revisão repetida**: erro, com o label das duas. O id gerado leva em conta o conteúdo e
  o horário, então duas pessoas que escrevem "add users" sobre o mesmo pai não colidem.

!!! info "Por que DAG desde já"
    Dois devs criam migração ao mesmo tempo → duas branches a partir do mesmo
    pai → dois heads. Sem DAG, isso é colisão e merge manual de arquivo. Com DAG,
    `tempest-db-js merge` resolve. Modelar isso depois exigiria refactor do loader e do
    runner; a estrutura de dados (lista de pais) custa o mesmo agora.

---

## 6. Autogenerate (o algoritmo)

```text
1. IR-alvo   ← reflect(models)
2. IR-atual  ← replay(migrations até o head)        # NÃO precisa de DB
3. renames   ← ditos na linha de comando, ou detectSchemaRenames + confirmação
4. ops       ← planMigration(IR-atual, IR-alvo, dialeto, renames)
                 aplica os renames na IR-atual, compara o que sobrou,
                 e renderiza ida e volta para falhar já se o dialeto não faz
5. arquivo   ← codegen(revision, heads, ops, invert(ops))
```

O dialeto entra na comparação porque muda a forma do plano: no PostgreSQL cada mudança é
uma operação; no SQLite, uma tabela que precisa de rebuild vira **um** `recreate_table`.

O **diff** é puramente estrutural sobre a IR:

- Tabela em alvo e não em atual → `create_table`. O inverso popula `drop_table`.
- Coluna com `type`/`notNull`/`default` diferente → `alter_column {from, to}`.
- Índice/unique/FK/check: compara por forma normalizada.
- Mudança de PK → `alter_primary_key`. A ordem das colunas da PK não é diferença.
- Uma chave repetida (`.primaryKey().unique()`) é uma só, como no `CREATE TABLE`
  (`keys.ts`).
- Ordem no PostgreSQL: solta as FKs no caminho → solta constraints e índices → cria
  tabelas (pais antes) → colunas e PK → repõe constraints e índices → põe as FKs → apaga
  tabelas (filhos antes). Uma FK está no caminho quando ela muda, quando uma coluna dela
  muda de tipo ou quando a chave para onde aponta é trocada.
- Ciclo entre tabelas novas: a FK que fecha o ciclo entra depois, sozinha.

O diff escreve o arquivo na ordem certa, mas o runner não supõe isso (`order.ts`). A 0.11
escrevia tabela por tabela e pulava no Postgres as FKs e os `UNIQUE` de uma coluna
alterada; agora que toda operação roda, alguns desses arquivos pediriam uma FK para uma
tabela renomeada duas linhas abaixo. Cada regra diz que uma operação precisa de outra antes
(a tabela, a coluna ou a chave que uma FK acha; a FK que sai antes da chave que ela usa).
Uma ordem que não quebra nenhuma volta igual, e o fuzz confere isso em todo arquivo gerado.
`op.execute()` é uma barreira, porque ninguém sabe do que o SQL dele precisa.

### Rename: o ponto sensível

O diff puro vê rename como `drop` + `add` (igual Alembic e Drizzle). Para não perder
dados:

- **Heurística**: coluna sumiu e outra apareceu na mesma tabela com a **mesma forma** (tipo,
  obrigatoriedade, default, chaves), sem outro par possível → candidato a rename.
- **Confirmação interativa** no CLI: `Rename column "users.name" → "users.full_name"?
  [y/N]`, na saída de erro. Sim → `rename_column`; não → `drop`+`add`.
- **Modo não-interativo** (CI): nunca adivinha; sempre `drop`+`add`, com um **aviso** por
  tabela ou coluna apagada. `--autorename` aceita todos os candidatos, e
  `--rename-table`/`--rename-column` dizem um por um.

### Avisos: o que só se nota depois (`warnings.ts`)

Além do que apaga, o gerador avisa quando um tipo novo guarda menos que o antigo, e diz se
os valores são arredondados ou se a migração falha. E quando um default literal é uma data
criada neste processo: `.default(new Date())` lê como "agora", é uma constante diferente a
cada execução, e o `check` nunca passaria. Datas escritas no modelo são anteriores ao
início do processo, e por isso não são confundidas com ela.

### Repair: quando o histórico está certo e o banco não

O drift tem duas origens. Se alguém mexeu no banco à mão, os modelos ou uma migração nova
resolvem. Se uma versão antiga registrou uma mudança sem fazê-la, o replay já está no
estado certo e o diff sai vazio para sempre.

`revision --repair` compara o **banco** com o replay e emite operações `repair`, que o
replay ignora. Cada uma confere no catálogo antes de agir, porque o mesmo arquivo roda em
bancos que nunca estiveram errados. O que é para apagar é achado pela definição, e não
pelo nome: a constraint certa pode ter o mesmo nome da errada.

---

## 7. SQLite batch mode (ALTER fraco)

SQLite só faz `ADD COLUMN` e `RENAME`; não faz `DROP COLUMN` (em versões antigas),
`ALTER COLUMN`, mudar constraint. Alembic resolve com **batch mode**: recria a
tabela. Vamos copiar.

Quando o renderer SQLite recebe uma op não suportada nativamente, ele expande pra
sequência de **table-rebuild**:

```sql
-- alter_column / drop_column / mudar constraint em SQLite:
PRAGMA foreign_keys=off;          -- fora da transação, senão é ignorado
BEGIN IMMEDIATE;
CREATE TABLE __new_users ( ...schema novo... );
INSERT INTO __new_users (rowid, col_comuns) SELECT rowid, col_comuns FROM users; -- rowid só sem chave inteira
DROP TABLE users;
PRAGMA legacy_alter_table=ON;     -- senão uma view sobre users impede o rename
ALTER TABLE __new_users RENAME TO users;
PRAGMA legacy_alter_table=OFF;
-- recria índices e triggers
PRAGMA foreign_key_check;         -- órfão novo → ROLLBACK
EXPLAIN INSERT INTO users ...;    -- e UPDATE, DELETE: trigger que não compila → ROLLBACK
COMMIT;
PRAGMA foreign_keys=on;           -- volta ao valor anterior
```

Isso é transparente pro autor da migração — ele só escreveu `op.alterColumn(...)`.
O runner conhece a tabela inteira pelo replay do histórico (`lower.ts`) e troca a
operação por um `recreate_table`. Postgres recebe `ALTER TABLE ... ALTER COLUMN ...`
direto. **Mesma migração, dialetos diferentes** — o ponto-chave.

A tabela nova sai da IR, então o que a IR não sabe dizer sumiria: `AUTOINCREMENT`,
`COLLATE`, `CHECK` avulso, `STRICT`, `WITHOUT ROWID`, coluna gerada, `ON CONFLICT`,
`DEFERRABLE`, e o `UNIQUE`/`REFERENCES`/`DEFAULT`/`NOT NULL` que ninguém declarou.
`sqlite-definition.ts` lê o `CREATE TABLE` vivo e o que a IR escreveria (versão antiga e
nova) com o mesmo leitor, e a diferença é a perda. Havendo perda, o rebuild recusa. O aceite
é por item, no arquivo da migração (`mayLose`), porque o banco de produção pode ter algo que
o de desenvolvimento não tem. Preservar em vez de recusar foi descartado: a IR continuaria
sem saber, e o próximo `check` ou `replay` contaria outra história.

---

## 8. Version tracking

Tabela de controle no banco, criada na primeira execução:

```sql
CREATE TABLE tempest_db_js_migrations (
  revision     TEXT PRIMARY KEY,
  applied_at   TEXT NOT NULL,
  -- guarda o caminho aplicado p/ auditoria do DAG
  down_revision TEXT NOT NULL
);
```

`applied_at` é o texto ISO 8601 que o runner recebe, igual nos três dialetos (no MySQL
as colunas são `VARCHAR(255)`, porque lá `TEXT` não pode ser chave).

No Postgres a tabela é procurada **só** em `current_schema()` e depois sempre citada com o
schema (`findVersionTable`). Um nome sem schema passa pelo `search_path` inteiro: com
`tenant, public`, a tabela de `public` responderia por um tenant que ainda não tem nenhuma.

- `upgrade`: calcula a ordem topológica das revisões não aplicadas e roda cada `up()`
  numa transação **junto com a linha da tabela de versões**. MySQL não tem DDL
  transacional: lá cada comando faz commit sozinho.
- `downgrade [N]`: reverte as N últimas na ordem inversa da aplicação. A ordem vem de
  `applied_at`; revisões aplicadas juntas têm o mesmo valor, e entre elas (ou quando
  um valor não é data) vale o inverso da ordem topológica.
- **Lock**: `pg_try_advisory_xact_lock` no Postgres, `BEGIN IMMEDIATE` no SQLite. O
  conjunto aplicado é relido com a trava na mão; se mudou, a migração é preparada de
  novo. No Postgres a trava é pedida em intervalos, e não numa chamada que bloqueia:
  uma sessão bloqueada segura um snapshot, e o `CREATE INDEX CONCURRENTLY` de quem tem
  a trava espera por todos os snapshots.
- **Espera no SQLite**: no modo de journal padrão, qualquer comando pode achar o banco
  travado (um `COMMIT` espera os leitores; um `SELECT`, quem está fazendo commit). Cada um
  é pedido de novo por até 10 s (`effects.ts`), em vez de usar `PRAGMA busy_timeout`, que
  para o processo inteiro e, com a outra conexão no mesmo processo, nunca a deixaria
  terminar.
- **`transaction: false`**: para comandos que recusam transação. No Postgres a trava
  passa a ser de sessão; no SQLite não há trava que conviva com `VACUUM`.
- O SQL de `op.execute()` é lido antes de rodar (`sql-text.ts`): `BEGIN`/`COMMIT`
  próprios são recusados com explicação, o script é dividido em comandos no SQLite,
  `PRAGMA foreign_keys` é aplicado fora da transação, onde faz efeito, e os pragmas que
  uma transação ignora (`journal_mode`, `synchronous`, `auto_vacuum`, `page_size`) são
  recusados.
- `up()` e `down()` são síncronos. O que uma função `async` registra depois do primeiro
  `await` chega quando a migração já foi gravada como aplicada, então a promise é recusada
  (`AsyncMigration`) antes da primeira migração da rodada.
- As duas variantes do runner (sync e async) dirigem **o mesmo procedimento**, escrito
  como gerador em `apply.ts`.

---

## 9. CLI

Espelha o vocabulário do Alembic (familiaridade) com nomes claros:

| Comando | Faz |
|---|---|
| `tempest-db revision -m "msg"` | Imprime uma migração **vazia**. |
| `tempest-db revision -m "msg" --autogenerate` | Diff models × replay → migração preenchida. |
| … `--out <pasta>` | Escreve num arquivo novo da pasta em vez de imprimir. |
| … `--autorename` / `--rename-table` / `--rename-column` | Renomeações, sem perguntar. |
| `tempest-db revision -m "msg" --repair` | Diff banco × replay → operações `repair` (PostgreSQL). |
| `tempest-db upgrade` | Aplica todas as pendentes. |
| `tempest-db upgrade --sql` | Lê o banco e imprime o script, com transações e tabela de versões. |
| `tempest-db downgrade [N]` | Reverte as `N` últimas (padrão 1). `N` é um inteiro a partir de 1. |
| `tempest-db current` | Revisões aplicadas no banco. |
| `tempest-db history` | Histórico em ordem de aplicação. |
| `tempest-db heads` | Lista heads. |
| `tempest-db check` | Falha se banco, migrações e models divergem, se há migração pendente ou revisão registrada sem arquivo (gate de CI). |

`tempest-db check` no CI é o que impede "esqueci de gerar a migração": se o diff
models×replay não for vazio, falha o build.

- **O script do `--sql` não confia em quem o roda.** O `sqlite3` e o `psql` seguem em frente
  depois de um erro: uma cópia que falhava era seguida do `DROP TABLE` e do `COMMIT`. O
  script começa com `.bail on` / `\set ON_ERROR_STOP on`, e também se confere. No SQLite
  (`script-sqlite.ts`), a última coisa de cada transação é uma linha numa tabela temporária
  cujas colunas `NOT NULL` são as condições (`every_row_was_copied`,
  `no_row_lost_its_parent`…), e o registro da revisão lê o horário dela: sem a linha, é
  `NULL`, e o `INSERT OR ROLLBACK` desfaz tudo. Um `SAVEPOINT` antes de cada `DROP TABLE` de
  um rebuild abre uma transação quando um erro (disco cheio) já encerrou a que havia. No
  PostgreSQL (`script-postgres.ts`), que recusa sozinho o resto da transação, cada migração
  confere num `DO` se a anterior está registrada e se ninguém mais migra. Como as migrações
  pendentes ainda não rodaram, um rebuild do script parte do histórico e da tabela lida
  agora; os gatilhos e índices que ninguém declarou são seguidos pelos comandos do próprio
  script (`sqlite-tracker.ts`).
- **A pasta é a lista.** `migrations: "./migrations"` no config lê todo script da pasta
  (`files.ts`), a partir do arquivo de config. Uma lista mantida à mão esquecia arquivos, e
  um arquivo esquecido virava "nothing to upgrade", com código 0. `revision --out <pasta>`
  cria a pasta e escreve o arquivo pronto e numerado, na língua dos que já estão lá: com
  `> arquivo`, o shell cria um vazio antes de o comando ler a pasta.
- **TypeScript roda no que o projeto tiver** (`import-file.ts`): primeiro o próprio Node, e o
  `tsx` do projeto quando ele não dá conta. Sem nenhum dos dois, o erro diz o que instalar.
- **Argumento que o comando não conhece é erro**, com código 1, e nada roda. Não há `head`,
  `base`, `+1` nem `<rev>` como no Alembic: quando existiam só neste documento,
  `downgrade base` revertia uma migração e saía com 0.
- O resultado vai para a saída padrão; pergunta, aviso e erro, para a de erro.
- O `bin` fecha o driver do config no fim. O `runMigrationCli` não fecha: o driver é de
  quem o abriu.
- Não existem ainda: `merge` (uma revisão com dois pais é escrita à mão) e `stamp`.

---

## 10. Riscos / pontos abertos

- **Defaults como expressão** (`now()`, `gen_random_uuid()`) variam por dialeto —
  precisamos de um pequeno mapa de defaults-portáveis (ex.: `Default.now()` →
  `CURRENT_TIMESTAMP`/`now()`), senão o diff fica instável (string crua difere
  entre bancos).
- **Introspecção** é a parte mais chata por dialeto (catálogos `pg_catalog` vs
  `pragma table_info`). Como é só pra drift check (não bloqueia geração), pode vir
  depois do MVP da Fase 6.
- **Normalização de tipo** no diff: `varchar(255)` introspectado precisa bater com
  `column.varchar(255)`. Precisamos de uma forma canônica de `ColumnType` por
  dialeto pra comparar.
- **Enum no Postgres** é um tipo nomeado (`CREATE TYPE`) com migração própria (add
  value é especial); no SQLite vira `TEXT` + `CHECK`. Tratar enum como cidadão de
  primeira no renderer. O nome (`<tabela>_<coluna>`) só vale para criar: para mudar,
  renomear ou apagar, o tipo é achado pela coluna (`ddl-postgres-enum.ts`), porque a 0.11
  renomeava a tabela sem ele.
- **Nomes no Postgres** têm 63 bytes, e o que passa disso é cortado com um aviso, não com
  um erro: dois nomes gerados que começam igual viram um. Um nome longo é cortado aqui, com
  8 dígitos do hash no fim (`names.ts`). O nome só cortado, de um banco da 0.11, continua
  valendo para o `check` e para apagar.
- **`search_path` com vários schemas**: toda busca no catálogo usa `current_schema()`. Um
  `DROP TYPE IF EXISTS` ou um `'"t"'::regclass` sem schema acha o que é de outro.
- **Transação de DDL**: garantir rollback parcial coerente quando uma migração
  falha no meio.

---

## 11. Entrega faseada (dentro da Fase 6)

1. **6a — Núcleo offline**: Schema IR + reflect(models) + operations + differ +
   renderer SQLite/Postgres + autogenerator. `revision --autogenerate` e `upgrade
   --sql` funcionando **sem executar** (saída SQL). Testável 100% com snapshots.
2. **6b — Runtime**: runner + version table + `upgrade`/`downgrade` reais + lock.
3. **6c — DAG completo**: `merge`, `heads`, ordenação topológica, `history` ascii.
4. **6d — Drift + introspecção**: `introspect` por dialeto + `check` + aviso de
   drift.
5. **6e — Ergonomia**: rename interativo, batch mode SQLite polido, defaults
   portáveis, enum nomeado no Postgres.

Cada sub-fase entrega valor sozinha; 6a já substitui o drizzle-kit no fluxo
"mudei o model → gera migração", mas com `down()` e operações tipadas.
```
