/**
 * tempest-db-js — PostgreSQL statements that repair what an earlier version left out.
 *
 * Each one looks before it acts, so a migration made of them does nothing on a
 * database that is right.
 */

import type { FkAction } from "../index.js";
import {
  quoteList,
  quoteLiteral,
  renderForeignKey,
  renderIdentity,
} from "./ddl-common.js";
import { repairEnum } from "./ddl-postgres-enum.js";
import {
  addNumbering,
  catchUpSequence,
  constrainedColumns,
  ownedSequence,
  retypeSequence,
  sortedNames,
} from "./ddl-postgres.js";
import type { ColumnIR, ForeignKeyIR } from "./ir.js";
import { postgresName } from "./names.js";
import type { RepairFix } from "./operations.js";
import { block, id, regclass } from "./postgres-sql.js";

const DIALECT = "postgresql" as const;

/** How `pg_constraint` spells a referential action. */
const ACTION_CODES: Readonly<Record<FkAction, string>> = {
  "no action": "a",
  restrict: "r",
  cascade: "c",
  "set null": "n",
  "set default": "d",
};

/**
 * Give a column the identity it should have, or take away the one it should not.
 *
 * A default that numbers it already goes first: PostgreSQL takes one or the other.
 */
function repairIdentity(table: string, col: ColumnIR): string[] {
  const column = `ALTER TABLE ${id(table)} ALTER COLUMN ${id(col.name)}`;
  if (!col.identity) return [`${column} DROP IDENTITY IF EXISTS`];
  const always: boolean = col.identity === "always";
  return [
    block(
      `found "char" := (SELECT a.attidentity FROM pg_attribute a WHERE a.attrelid = ${regclass(table)} AND a.attname = ${quoteLiteral(col.name)}); seq text;`,
      `IF found = '' THEN ${column} DROP DEFAULT; ${column} ADD ${renderIdentity(col, DIALECT)}; seq := ${ownedSequence(table, col.name)}; ${catchUpSequence(table, col.name, "seq")} ELSIF found <> '${always ? "a" : "d"}' THEN ${column} SET GENERATED ${always ? "ALWAYS" : "BY DEFAULT"}; END IF;`,
    ),
  ];
}

/** Which constraints of a kind cover these columns, as a query. */
function constraintsOver(
  table: string,
  contype: "u" | "f" | "p",
  columns: readonly string[],
  extra = "",
): string {
  return `SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = '${contype}' AND ${constrainedColumns} = ${sortedNames(columns)}${extra}`;
}

/**
 * What makes two foreign keys over the same columns the same, as conditions.
 *
 * The table it refers to is looked up the way `REFERENCES` does, through the
 * `search_path`: it may live in a schema the tables share.
 */
function sameReference(fk: ForeignKeyIR): string {
  const [onDelete, onUpdate] = [fk.onDelete, fk.onUpdate].map(
    (action) => ACTION_CODES[action ?? "no action"],
  );
  return ` AND c.confrelid = ${quoteLiteral(id(fk.refTable))}::regclass AND c.confdeltype = '${onDelete}' AND c.confupdtype = '${onUpdate}'`;
}

/** Drop every constraint a query finds. */
function dropFound(table: string, query: string): string {
  return block(
    "found record;",
    `FOR found IN ${query} LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP;`,
  );
}

/**
 * Bring one thing to what the history already says, or do nothing.
 *
 * @param table The table.
 * @param fix What should be there.
 * @returns The statements, each safe to run where nothing is wrong.
 */
export function renderRepair(table: string, fix: RepairFix): string[] {
  const alter = `ALTER TABLE ${id(table)}`;
  switch (fix.type) {
    case "column":
      return [
        ...(fix.column.type.kind === "enum"
          ? [repairEnum(table, fix.column, fix.conditions)]
          : []),
        ...(fix.numbered
          ? [retypeSequence(table, fix.column), addNumbering(table, fix.column)]
          : repairIdentity(table, fix.column)),
      ];
    case "primary_key":
      return [
        block(
          "found record;",
          `IF NOT EXISTS (${constraintsOver(table, "p", fix.columns)}) THEN FOR found IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = ${regclass(table)} AND c.contype = 'p' LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', ${regclass(table)}, found.conname); END LOOP; ${alter} ADD PRIMARY KEY (${quoteList(fix.columns, DIALECT)}); END IF;`,
        ),
      ];
    case "add_unique": {
      const { name, columns } = fix.constraint;
      const named: string = name === "" ? "" : `CONSTRAINT ${id(postgresName(name))} `;
      return [
        block(
          "",
          `IF NOT EXISTS (${constraintsOver(table, "u", columns)}) THEN ${alter} ADD ${named}UNIQUE (${quoteList(columns, DIALECT)}); END IF;`,
        ),
      ];
    }
    case "add_foreign_key": {
      const fk: ForeignKeyIR = fix.constraint;
      const named: string =
        fk.name === "" ? "" : `CONSTRAINT ${id(postgresName(fk.name))} `;
      return [
        block(
          "",
          `IF NOT EXISTS (${constraintsOver(table, "f", fk.columns, sameReference(fk))}) THEN ${alter} ADD ${named}${renderForeignKey(fk, DIALECT)}; END IF;`,
        ),
      ];
    }
    case "drop_unique":
      return [dropFound(table, constraintsOver(table, "u", fix.constraint.columns))];
    case "drop_foreign_key": {
      const fk: ForeignKeyIR = fix.constraint;
      return [
        dropFound(table, constraintsOver(table, "f", fk.columns, sameReference(fk))),
      ];
    }
  }
}
