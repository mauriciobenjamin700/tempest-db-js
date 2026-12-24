/**
 * MySQL integration for the layers above the builder.
 *
 * MySQL has no `RETURNING` on an UPDATE or a DELETE, so whoever hands back the
 * stored row reads it again by its key there. These are the paths no other
 * database takes. Gated on `TEST_MYSQL_URL`, with its own tables.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AsyncDriver,
  type AsyncEngine,
  type AsyncSession,
  BaseRepository,
  Model,
  type ModelClass,
  activeRecord,
  clearSignals,
  column,
  createEngine,
  onSignal,
  sql,
} from "../src/index.js";
import { reflectTable, renderOperation } from "../src/migrations/index.js";

const url = process.env.TEST_MYSQL_URL;

class Part extends Model {
  static override tablename = "layer_parts";
  id = column.integer().primaryKey();
  label = column.varchar(40).notNull();
  qty = column.integer().notNull().default(7);
}

class Slot extends Model {
  static override tablename = "layer_slots";
  shelf = column.integer().primaryKey();
  place = column.integer().primaryKey();
  label = column.varchar(40);
}

describe.skipIf(!url)("MySQL — repository, active record and unit of work", () => {
  let engine: AsyncEngine;
  let driver: AsyncDriver;
  let session: AsyncSession;
  let parts: BaseRepository<typeof Part>;
  const models: readonly ModelClass[] = [Part, Slot];

  beforeAll(async () => {
    engine = createEngine(url as string);
    driver = (engine as unknown as { driver: AsyncDriver }).driver;
    for (const model of models) {
      await driver.execute(`DROP TABLE IF EXISTS \`${model.tablename}\``, []);
      for (const stmt of renderOperation(
        { kind: "create_table", table: reflectTable(model) },
        "mysql",
      )) {
        await driver.execute(stmt, []);
      }
    }
    session = engine.session();
    parts = new BaseRepository(Part, session);
  });

  beforeEach(async () => {
    clearSignals();
    for (const { tablename } of models) {
      await driver.execute(`DELETE FROM \`${tablename}\``, []);
    }
    await parts.create({ id: 1, label: "open", qty: 1 });
    await parts.create({ id: 2, label: "open", qty: 2 });
  });

  afterAll(async () => {
    clearSignals();
    for (const { tablename } of models) {
      await driver.execute(`DROP TABLE IF EXISTS \`${tablename}\``, []);
    }
    await engine.close();
  });

  it("active record holds what the update stored, also under a new key", async () => {
    const part = await activeRecord(Part, session).get(1);
    await part?.update({ id: 9, qty: sql.raw("qty + 1") as never });
    expect(part?.data).toEqual({ id: 9, label: "open", qty: 2 });
    await part?.update({ label: "open" });
    expect(part?.data.label).toBe("open");
    await part?.delete();
    await expect(part?.update({ label: "gone" })).rejects.toThrow(/not found on update/);
  });

  it("fires postSave and postDelete with the row as it was", async () => {
    const seen: unknown[] = [];
    onSignal(Part, "postSave", ({ row, previous }) => {
      seen.push([row.id, previous?.label, row.label]);
    });
    onSignal(Part, "postDelete", ({ row }) => {
      seen.push([row.id, "deleted"]);
    });
    expect(await parts.update({ label: "open" }, { label: "closed" })).toBe(2);
    expect(await parts.update({ id: 1 }, { id: 5 })).toBe(1);
    expect(await parts.delete({ id: 5 })).toBe(1);
    expect(seen).toEqual([
      [1, "open", "closed"],
      [2, "open", "closed"],
      [5, "closed", "closed"],
      [5, "deleted"],
    ]);
  });

  it("follows the rows of a composite key", async () => {
    const slots = new BaseRepository(Slot, session);
    for (const place of [1, 2]) {
      await driver.execute(
        "INSERT INTO layer_slots (shelf, place, label) VALUES (1, ?, 'a')",
        [place],
      );
    }
    const seen: unknown[] = [];
    onSignal(Slot, "postSave", ({ row, previous }) => {
      seen.push([row.place, previous?.label, row.label]);
    });
    expect(await slots.update({ label: "a" }, { label: "b" })).toBe(2);
    expect(seen).toEqual([
      [1, "a", "b"],
      [2, "a", "b"],
    ]);
  });

  it("flushes a unit of work and reads back what was stored", async () => {
    const uow = session.unitOfWork();
    const part = await uow.get(Part, 1);
    const added = uow.add(Part, { id: 3, label: "new" });
    if (!part) throw new Error("missing fixture");
    part.qty = sql.raw("qty + 10") as never;
    part.id = 8;
    expect(await uow.flush()).toEqual({ inserted: 1, updated: 1, deleted: 0 });
    expect([part.qty, added.qty]).toEqual([11, 7]);
    expect(await uow.get(Part, 8)).toBe(part);
    expect(await uow.flush()).toEqual({ inserted: 0, updated: 0, deleted: 0 });
  });

  it("paginates by key, upserts without overwriting, and deletes a batch", async () => {
    const page = await parts.paginate({ orderBy: "label", pageSize: Number.NaN });
    expect(page.items.map((row) => row.id)).toEqual([1, 2]);
    const kept = await parts.bulkUpsert([{ id: 1, label: "ignored" }], {
      conflictColumns: ["id"],
      update: [],
    });
    expect(kept).toEqual([{ id: 1, label: "open", qty: 1 }]);
    expect(await parts.deleteBatch([1, 2])).toBe(2);
  });
});
