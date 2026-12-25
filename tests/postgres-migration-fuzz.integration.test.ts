/**
 * Random migrations on a real PostgreSQL: `migrated(A → B)` is `created(B)`.
 *
 * Gated on `TEST_DATABASE_URL`. `MIGRATION_FUZZ_SEED` and `MIGRATION_FUZZ_RUNS` start
 * it elsewhere and make it longer; every failure names the seed that brings it back.
 */
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AsyncDriver, type AsyncEngine, createEngine } from "../src/index.js";
import { type Playground, series } from "./support/migration-round-trip.js";

const url = process.env.TEST_DATABASE_URL;
const FIRST = Number(process.env.MIGRATION_FUZZ_SEED ?? 1);
const RUNS = Number(process.env.MIGRATION_FUZZ_RUNS ?? 60);
const DATABASE = `tempest_db_js_fuzz_test_${process.pid}`;

/** What a catalog query leaves out: the table migrations are recorded in. */
const MINE = "c.relnamespace = 'public'::regnamespace AND c.relname NOT LIKE '%tempest%'";

/**
 * The catalog, one line for each thing.
 *
 * What PostgreSQL named by itself — the sequence of a numbered key, `<table>_pkey` — is
 * described and not named: renaming the table does not rename it, and nothing in the
 * library goes by it.
 */
const CATALOG: readonly string[] = [
  `SELECT format('column %s.%s %s null=%s identity=%s default=%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, a.attidentity, regexp_replace(pg_get_expr(d.adbin, d.adrelid), 'nextval.*', 'nextval')) AS line
     FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relkind = 'r' AND ${MINE}`,
  `SELECT format('constraint %s.%s %s', c.relname, regexp_replace(k.conname, '^.*_(pkey|key|fkey)\\d*$', '\\1'), pg_get_constraintdef(k.oid)) AS line
     FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE ${MINE}`,
  `SELECT pg_get_indexdef(x.indexrelid) AS line FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid
    WHERE ${MINE} AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid AND k.contype IN ('p', 'u'))`,
  `SELECT format('enum %s (%s)', t.typname, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder)) AS line
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY t.typname`,
  `SELECT format('sequence for %s.%s as %s', c.relname, a.attname, format_type(q.seqtypid, NULL)) AS line
     FROM pg_sequence q
     LEFT JOIN pg_depend p ON p.objid = q.seqrelid AND p.classid = 'pg_class'::regclass AND p.deptype IN ('a', 'i')
     LEFT JOIN pg_class c ON c.oid = p.refobjid
     LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = p.refobjsubid`,
];

/**
 * Spell an `IN` over a varchar one way.
 *
 * PostgreSQL prints a condition, reads its own text back when `ALTER TYPE` rebuilds the
 * index or the CHECK, and prints it differently from then on: the cast moves from the
 * array to its elements. It does that without a migration in sight.
 *
 * @param line A line of the catalog.
 * @returns The line with the cast on the array.
 */
function withArrayCast(line: string): string {
  return line.replace(
    /ARRAY\[((?:\('(?:[^']|'')*'::character varying\)::text(?:, )?)+)\]/g,
    (_, items: string) =>
      `(ARRAY[${items.replace(/\(('(?:[^']|'')*'::character varying)\)::text/g, "$1")}])::text[]`,
  );
}

/** Run one statement on the server's default database, then disconnect. */
async function onAdminConnection(statement: string): Promise<void> {
  const admin = createEngine(url as string);
  try {
    await admin.session().raw(statement).rowsAffected();
  } finally {
    await admin.close();
  }
}

describe.skipIf(!url)("random migrations on PostgreSQL", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let script: postgres.Sql;

  const playground: Playground = {
    dialect: "postgresql",
    async empty() {
      await driver.execute("DROP SCHEMA public CASCADE", []);
      await driver.execute("CREATE SCHEMA public", []);
      return driver;
    },
    async load(statements) {
      await driver.execute(
        `DO $load$ BEGIN PERFORM set_config('session_replication_role', 'replica', true); ${statements.join("; ")}; END $load$`,
        [],
      );
    },
    send: (sql) => script.unsafe(sql).simple(),
    async catalog() {
      const lines: string[] = [];
      for (const query of CATALOG) {
        const { rows } = await driver.execute(query, []);
        lines.push(
          ...rows.map((row) => withArrayCast(String((row as { line: unknown }).line))),
        );
      }
      return lines;
    },
  };

  beforeAll(async () => {
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await onAdminConnection(`CREATE DATABASE ${DATABASE}`);
    const target = new URL(url as string);
    target.pathname = `/${DATABASE}`;
    engine = createEngine(target.toString());
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    script = postgres(target.toString(), { max: 1, onnotice: () => undefined });
  });
  afterAll(async () => {
    await script?.end();
    await engine?.close();
    await onAdminConnection(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  it(
    "leave the database as if it had been created that way, and go back",
    async () => {
      const result = await series(playground, FIRST, RUNS);
      if (RUNS > 60) console.log(RUNS, "pairs", result.withRowsUp, result.withRowsDown);
      expect(result.failures).toEqual([]);
      expect(result.withRowsDown).toBeGreaterThan(RUNS / 5);
    },
    2_000 * Math.max(60, RUNS),
  );
});
