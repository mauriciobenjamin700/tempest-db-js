/**
 * Random `bulkUpsert` batches against a plain JavaScript model of the promise: the
 * result is the one of applying the rows in the order given, one at a time.
 *
 * Each batch repeats keys, spells the same key in different ways, leaves columns out
 * and mixes shapes. `UPSERT_FUZZ_SEED` and `UPSERT_FUZZ_RUNS` start it elsewhere and
 * make it longer; every failure names the seed that brings it back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  type Column,
  Model,
  type ModelClass,
  TenantScopedRepository,
  column,
  createEngine,
  customType,
  sql,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";
import { Random } from "./support/schema-fuzz.js";

const FIRST = Number(process.env.UPSERT_FUZZ_SEED ?? 1);
const RUNS = Number(process.env.UPSERT_FUZZ_RUNS ?? 15);

/** Room for a long run, and for a busy machine. */
const TIMEOUT: number = 1_000 * Math.max(60, RUNS);

type Row = Record<string, unknown>;

/** One value of a key column, and the ways to write it. */
type Spellings = readonly unknown[];

/** A kind of key, and values of it that the database tells apart. */
interface KeyKind {
  readonly name: string;
  // biome-ignore lint/suspicious/noExplicitAny: a column of any type.
  readonly make: () => Column<any, any>;
  readonly values: readonly Spellings[];
  /** Spellings only PostgreSQL reads as the same value. */
  readonly postgresOnly?: boolean;
}

/** An e-mail address, compared without its case. */
const address = customType<{ readonly text: string }, string>({
  base: () => column.text(),
  toDb: ({ text }) => text.toLowerCase(),
  fromDb: (text) => ({ text }),
});

const at = (iso: string): Date => new Date(iso);

const KINDS: readonly KeyKind[] = [
  {
    name: "integer",
    make: () => column.integer(),
    values: [[1, 1n], [2], [3, 3n], [-4], [0, -0, 0n]],
  },
  {
    name: "bigint",
    make: () => column.bigInteger(),
    values: [[1n, 1], [2n], [2n ** 60n], [2n ** 60n + 1n], [9_007_199_254_740_993n]],
  },
  {
    name: "numeric",
    make: () => column.numeric(10, 2),
    values: [
      ["1.5", "1.50", "01.500"],
      ["-2", "-2.00"],
      ["0", "0.0", "-0"],
      ["10", "10.00"],
    ],
  },
  {
    name: "rounded",
    make: () => column.numeric(10, 2),
    values: [
      ["1.005", "1.01", "1.0149"],
      ["-1.005", "-1.01"],
      ["2.004", "2"],
    ],
    postgresOnly: true,
  },
  {
    name: "double",
    make: () => column.double(),
    values: [[0.1], [0.2], [0, -0], [1.5]],
  },
  {
    name: "text",
    make: () => column.text(),
    values: [["a"], ["A"], ["a "], [""], ["null"], ["1,2"]],
  },
  {
    name: "datetime",
    make: () => column.datetime({ timezone: true }),
    values: [
      [at("2024-05-01T10:00:00.000Z"), at("2024-05-01T12:00:00.000+02:00")],
      [at("2024-05-01T10:00:00.001Z")],
      [at("2024-05-02T10:00:00.000Z")],
    ],
  },
  {
    name: "date",
    make: () => column.date(),
    values: [
      [
        at("2024-05-01T00:00:00Z"),
        at("2024-05-01T10:30:00Z"),
        at("2024-05-01T23:59:59Z"),
      ],
      [at("2024-05-02T00:00:00Z"), at("2024-05-02T09:00:00Z")],
      [at("1969-12-31T00:00:00Z"), at("1969-12-31T18:00:00Z")],
    ],
  },
  {
    name: "blob",
    make: () => column.blob(),
    values: [
      [
        new Uint8Array([1, 2]),
        Buffer.from([1, 2]),
        new Uint8Array([0, 1, 2]).subarray(1),
      ],
      [new Uint8Array([1])],
      [new Uint8Array([])],
    ],
  },
  {
    name: "boolean",
    make: () => column.boolean(),
    values: [[true], [false]],
  },
  {
    name: "uuid",
    make: () => column.uuid(),
    values: [
      [
        "7f1d6ef4-2c5b-4d5c-9d9c-0d6f6ad0a001",
        "7F1D6EF4-2C5B-4D5C-9D9C-0D6F6AD0A001",
        "7f1d6ef42c5b4d5c9d9c0d6f6ad0a001",
      ],
      ["7f1d6ef4-2c5b-4d5c-9d9c-0d6f6ad0a002"],
    ],
    postgresOnly: true,
  },
  {
    name: "time",
    make: () => column.time(),
    values: [["09:00", "09:00:00", "09:00:00.000"], ["09:00:01"], ["10:00:00"]],
    postgresOnly: true,
  },
  {
    name: "custom",
    make: () => address(),
    values: [[{ text: "Ana@x" }, { text: "ana@X" }], [{ text: "beto@x" }]],
  },
];

const targets = [
  { name: "node:sqlite", url: "sqlite://:memory:", dialect: "sqlite" as const },
  {
    name: "better-sqlite3",
    url: "sqlite://:memory:",
    dialect: "sqlite" as const,
    driver: "better-sqlite3" as const,
  },
  ...(process.env.TEST_DATABASE_URL
    ? [
        {
          name: "PostgreSQL",
          url: process.env.TEST_DATABASE_URL,
          dialect: "postgresql" as const,
        },
      ]
    : []),
];

/** What the columns that are not in the key hold when a row leaves them out. */
const DEFAULTS: Row = { a: null, b: null, c: "new" };

const DATA = Object.keys(DEFAULTS);

/** The stored rows, by the identity of their key, as plain JavaScript keeps them. */
class Oracle {
  readonly rows = new Map<unknown, Row>();

  /**
   * Apply one row.
   *
   * @param key What identifies it; a fresh symbol for a key that never repeats.
   * @param values The columns the row carries, the key left out.
   * @param update The columns to overwrite, out of all of them.
   */
  apply(key: unknown, values: Row, update: readonly string[]): void {
    const stored = this.rows.get(key);
    if (!stored) {
      this.rows.set(key, { ...DEFAULTS, ...values });
      return;
    }
    for (const name of update) {
      stored[name] = name in values ? values[name] : DEFAULTS[name];
    }
  }
}

/** Some of the data columns, with values. */
function dataOf(random: Random): Row {
  const values: Row = {};
  if (random.chance(0.6)) values.a = Math.floor(random.next() * 100);
  if (random.chance(0.4)) values.b = random.chance(0.2) ? null : random.pick([7, 8, 9]);
  if (random.chance(0.3)) values.c = random.pick(["x", "y"]);
  return values;
}

/** The `update` option of a batch, or `undefined` to overwrite what a row carries. */
function updateOf(random: Random): string[] | undefined {
  if (random.chance(0.6)) return undefined;
  return random.shuffle(DATA).slice(0, random.pick([1, 2, 3]));
}

/** The columns a conflicting row takes over. */
function overwritten(
  values: Row,
  update: string[] | undefined,
  carried: ReadonlySet<string>,
): string[] {
  if (!update) return Object.keys(values);
  return update.filter((name) => name in values || !carried.has(name));
}

/** A row's data columns. */
const dataIn = (row: Row | undefined): Row =>
  Object.fromEntries(DATA.map((name) => [name, row?.[name]]));

describe.each(targets)(
  "random upserts on $name",
  { timeout: TIMEOUT },
  ({ url, dialect, driver }) => {
    let engine: AsyncEngine;
    let session: AsyncSession;

    beforeAll(() => {
      engine = createEngine(url, { ...(driver ? { driver } : {}) });
      session = engine.session();
    });

    afterAll(async () => {
      await engine.close();
    });

    /** Start over with an empty table. */
    async function create(model: ModelClass): Promise<void> {
      await session.raw(`DROP TABLE IF EXISTS ${model.tablename}`).all();
      for (const statement of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        dialect,
      )) {
        await session.raw(statement).all();
      }
    }

    const kinds = KINDS.filter((kind) => !kind.postgresOnly || dialect === "postgresql");

    it.each(kinds)("apply in order, keyed by $name", async ({ name, make, values }) => {
      class Entry extends Model {
        static override tablename = `upsert_fuzz_${name}`;
        id = column.integer().primaryKey();
        k = make().unique();
        a = column.integer();
        b = column.integer();
        c = column.text().default("new");
      }
      const repo = new BaseRepository(Entry, session);
      const failures: string[] = [];
      for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
        const random = new Random(seed);
        await create(Entry);
        const oracle = new Oracle();
        for (let batch = 0; batch < 3; batch += 1) {
          const count = random.pick([1, 2, 3, 5, 8, 20]);
          const given: { key: unknown; values: Row; row: Row }[] = [];
          for (let index = 0; index < count; index += 1) {
            const data = dataOf(random);
            if (random.chance(0.1)) {
              const omitted: boolean = Object.keys(data).length > 0 && random.chance(0.5);
              const absent: Row = { k: omitted ? undefined : null };
              given.push({
                key: Symbol("null"),
                values: data,
                row: { ...absent, ...data },
              });
              continue;
            }
            const place = Math.floor(random.next() * values.length);
            const k = random.pick(values[place] as Spellings);
            given.push({ key: place, values: data, row: { ...data, k } });
          }
          const update = updateOf(random);
          const carried = new Set(given.flatMap((one) => Object.keys(one.values)));
          for (const one of given) {
            oracle.apply(one.key, one.values, overwritten(one.values, update, carried));
          }
          const options = { conflictColumns: ["k"], ...(update ? { update } : {}) };
          try {
            const written = (await repo.bulkUpsert(
              given.map(({ row }) => row) as never,
              options as never,
            )) as unknown as Row[];
            const table = (await repo.list()) as unknown as Row[];
            const byId = new Map(table.map((row) => [row.id, row]));
            expect(table.length).toBe(oracle.rows.size);
            expect(written.map(dataIn)).toEqual(
              given.map(({ key }) => oracle.rows.get(key)),
            );
            expect(written).toEqual(written.map(({ id }) => byId.get(id)));
          } catch (error) {
            failures.push(`seed ${seed}, batch ${batch}: ${(error as Error).message}`);
            break;
          }
        }
      }
      await session.raw(`DROP TABLE ${Entry.tablename}`).all();
      expect(failures.slice(0, 3)).toEqual([]);
    });

    it("apply in order with a composite key, a default in it, and a tenant", async () => {
      class Part extends Model {
        static override tablename = "upsert_fuzz_parts";
        id = column.integer().primaryKey();
        tenant = column.integer().notNull();
        area = column.integer().notNull().default(7);
        day = column.date();
        a = column.integer();
        b = column.integer();
        c = column.text().default("new");
        static override tableArgs = () => [
          { kind: "unique" as const, columns: ["area", "day"] },
        ];
      }
      const failures: string[] = [];
      for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
        const random = new Random(seed);
        await create(Part);
        const oracle = new Oracle();
        const owners = new Map<unknown, number>();
        for (let batch = 0; batch < 4; batch += 1) {
          const tenant = random.pick([1, 2]);
          const repo = new TenantScopedRepository(Part, session, {
            column: "tenant",
            id: tenant,
          });
          const given = Array.from({ length: random.pick([2, 4, 12]) }, () => {
            const area = random.pick([undefined, 7, 7n, 8]);
            const day = random.pick([null, 1, 1, 2, 3]);
            const hour = random.pick([0, 9, 23]);
            const data = dataOf(random);
            const key: unknown =
              day === null ? Symbol("null") : `${Number(area ?? 7)}/${day}`;
            const row: Row = {
              ...data,
              ...(area === undefined ? {} : { area }),
              day: day === null ? null : new Date(Date.UTC(2024, 1, day, hour)),
            };
            return { key, values: data, row };
          });
          const update = updateOf(random);
          const carried = new Set(given.flatMap((one) => Object.keys(one.values)));
          for (const { key, values } of given) {
            if ((owners.get(key) ?? tenant) !== tenant) continue;
            owners.set(key, tenant);
            oracle.apply(key, values, overwritten(values, update, carried));
          }
          const options = {
            conflictColumns: ["area", "day"],
            ...(update ? { update } : {}),
          };
          try {
            const written = (await repo.bulkUpsert(
              given.map(({ row }) => row) as never,
              options as never,
            )) as unknown as Row[];
            const table = (await new BaseRepository(Part, session).list()) as Row[];
            expect(table.length).toBe(oracle.rows.size);
            expect(written.map(dataIn)).toEqual(
              given
                .filter(({ key }) => owners.get(key) === tenant)
                .map(({ key }) => oracle.rows.get(key)),
            );
            const byId = new Map(table.map((row) => [row.id, row]));
            expect(written).toEqual(written.map(({ id }) => byId.get(id)));
          } catch (error) {
            failures.push(`seed ${seed}, batch ${batch}: ${(error as Error).message}`);
            break;
          }
        }
      }
      await session.raw(`DROP TABLE ${Part.tablename}`).all();
      expect(failures.slice(0, 3)).toEqual([]);
    });

    it("apply in order when only the database knows a key", async () => {
      class Keyed extends Model {
        static override tablename = "upsert_fuzz_keyed";
        id = column.integer().primaryKey();
        k = column.integer().unique().default(sql.raw("(2 + 1)"));
        a = column.integer();
        b = column.integer();
        c = column.text().default("new");
      }
      const repo = new BaseRepository(Keyed, session);
      for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
        const random = new Random(seed);
        await create(Keyed);
        const oracle = new Oracle();
        const given = Array.from({ length: random.pick([2, 4, 10]) }, () => {
          const values: Row = { a: 0, ...dataOf(random) };
          const key = random.pick([1, 2, 3]);
          const spelled = random.pick([key, key, sql.raw(`(${key - 1} + 1)`)]);
          const omitted: boolean = key === 3 && random.chance(0.5);
          return { key, values, row: omitted ? values : { ...values, k: spelled } };
        });
        for (const { key, values } of given) {
          oracle.apply(key, values, Object.keys(values));
        }
        const written = (await repo.bulkUpsert(given.map(({ row }) => row) as never, {
          conflictColumns: ["k"],
        })) as unknown as Row[];
        expect(written.map(dataIn), `seed ${seed}`).toEqual(
          given.map(({ key }) => oracle.rows.get(key)),
        );
      }
      await session.raw(`DROP TABLE ${Keyed.tablename}`).all();
    });

    it("store whatever another unique column allows in that order", async () => {
      class Badge extends Model {
        static override tablename = "upsert_fuzz_badges";
        k = column.integer().primaryKey();
        code = column.text().unique();
        a = column.integer();
        b = column.integer();
        c = column.text().default("new");
      }
      const repo = new BaseRepository(Badge, session);
      let allowed = 0;
      for (let seed = FIRST; seed < FIRST + RUNS * 2; seed += 1) {
        const random = new Random(seed);
        await create(Badge);
        const holders = new Map<number, unknown>([
          [1, "A"],
          [2, "B"],
        ]);
        const oracle = new Oracle();
        await repo.createMany([...holders].map(([k, code]) => ({ k, code })) as never);
        for (const k of holders.keys()) oracle.apply(k, {}, []);
        const given = Array.from({ length: random.pick([3, 4, 6]) }, () => {
          const k = random.pick([1, 2, 3, 4]);
          const code = random.pick([undefined, null, "A", "B", "C", "D"]);
          const values = dataOf(random);
          return { k, code, values };
        });
        const refused = given.some(({ k, code, values }) => {
          const taken: boolean = [...holders].some(
            ([other, held]) => other !== k && held === code && typeof code === "string",
          );
          if (taken) return true;
          if (code !== undefined || !holders.has(k)) holders.set(k, code ?? null);
          oracle.apply(k, values, Object.keys(values));
          return false;
        });
        if (refused) continue;
        allowed += 1;
        const written = (await repo.bulkUpsert(
          given.map(({ k, code, values }) => ({ k, code, ...values })) as never,
          { conflictColumns: ["k"] },
        )) as unknown as Row[];
        expect(
          written.map((row) => ({ ...dataIn(row), code: row.code })),
          `seed ${seed}`,
        ).toEqual(
          given.map(({ k }) => ({ ...oracle.rows.get(k), code: holders.get(k) })),
        );
      }
      await session.raw(`DROP TABLE ${Badge.tablename}`).all();
      expect(allowed).toBeGreaterThan(RUNS / 4);
    });
  },
);
