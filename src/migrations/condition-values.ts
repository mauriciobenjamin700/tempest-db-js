/**
 * tempest-db-js — the values of a condition, as the database stores them.
 *
 * A query converts the operand of a comparison with the codec of the column beside it.
 * A `CHECK` and the predicate of a partial index are compiled from a migration file,
 * where there is no model and no codec, so the conversion happens while the model is
 * still at hand. Without it the database would be told to compare what it stores with
 * a value it never sees, and refuse every row or index none.
 */

import {
  CalendarDate,
  type Ordering,
  dayComparison,
  isWithinDay,
  toCalendarDate,
} from "../calendar-date.js";
import type { CondNode, ExprNode } from "../conditions.js";
import { isOperatorObject } from "../dialect.js";
import { type Column, isExpression } from "../index.js";
import type { Operator } from "../query.js";
import { isExpressionShape } from "./canonical.js";

/** The columns of a model, by property name. */
type Columns = Readonly<Record<string, Column<unknown>>>;

/** Operators whose operand is a list of values, or the two ends of a range. */
const LIST_OPERATORS: ReadonlySet<string> = new Set(["in", "notIn", "between"]);

/** Operators whose operand is a pattern or a text to find, not a value of the column. */
const TEXT_OPERATORS: ReadonlySet<string> = new Set(["like", "ilike", "iContains"]);

/** Operators that compare a JSON document with another. */
const DOCUMENT_OPERATORS: ReadonlySet<string> = new Set([
  "eq",
  "ne",
  "in",
  "notIn",
  "contains",
  "containedBy",
]);

/** Convert one value compared with a column. */
function storedValue(col: Column<unknown>, operator: string, value: unknown): unknown {
  if (value === null || value === undefined || isExpressionShape(value)) return value;
  if (TEXT_OPERATORS.has(operator)) return value;
  const stored: unknown = col.codec ? col.codec.toDb(value) : value;
  if (col.type.kind === "date") {
    const day: unknown = toCalendarDate(stored);
    return day instanceof CalendarDate ? new Date(day.toDay()) : day;
  }
  return col.type.kind === "json" && DOCUMENT_OPERATORS.has(operator)
    ? JSON.stringify(stored)
    : stored;
}

/** Convert the operand of an operator, which may be several values or none. */
function storedOperand(
  col: Column<unknown> | undefined,
  operator: string,
  written: unknown,
): unknown {
  if (!col || operator === "isNull") return written;
  if (isExpression(written) && written.node.kind !== "value") return written;
  const operand: unknown =
    isExpression(written) && written.node.kind === "value" ? written.node.value : written;
  return LIST_OPERATORS.has(operator) && Array.isArray(operand)
    ? operand.map((item) => storedValue(col, operator, item))
    : storedValue(col, operator, operand);
}

/** The operators that order, which a moment beside a day changes. */
const ORDERINGS: ReadonlySet<string> = new Set(["gt", "gte", "lt", "lte"]);

/**
 * Convert an operator and its operand.
 *
 * A moment with a time of day compares with a day as a whole day does under another
 * operator, and a range with such an end is two comparisons.
 *
 * @param col The column beside the operand, when there is one.
 * @param operator The operator.
 * @param written The operand as written.
 * @returns The comparisons that give the same answer over what the column stores.
 */
function storedComparisons(
  col: Column<unknown> | undefined,
  operator: string,
  written: unknown,
): [string, unknown][] {
  const operand: unknown =
    isExpression(written) && written.node.kind === "value" ? written.node.value : written;
  if (col?.type.kind === "date" && !isExpression(operand)) {
    const toDb = (value: unknown): unknown =>
      col.codec && value !== null ? col.codec.toDb(value) : value;
    if (operator === "between" && Array.isArray(operand)) {
      const [from, to] = operand;
      if ([from, to].some((end) => isWithinDay(toDb(end)))) {
        return [
          ...storedComparisons(col, "gte", from),
          ...storedComparisons(col, "lte", to),
        ];
      }
    }
    const moment = ORDERINGS.has(operator) ? toDb(operand) : undefined;
    if (isWithinDay(moment)) {
      const { operator: whole, day } = dayComparison(operator as Ordering, moment);
      return [[whole, new Date(day)]];
    }
  }
  return [[operator, storedOperand(col, operator, written)]];
}

/** Convert the conditions inside an expression. */
function storedExpression(node: ExprNode, columns: Columns): ExprNode {
  switch (node.kind) {
    case "fn":
      return { ...node, args: node.args.map((arg) => storedExpression(arg, columns)) };
    case "cast":
      return { ...node, operand: storedExpression(node.operand, columns) };
    case "case":
      return {
        ...node,
        branches: node.branches.map(({ when, result }) => ({
          when: storedCondition(when, columns),
          result: storedExpression(result, columns),
        })),
        fallback: node.fallback ? storedExpression(node.fallback, columns) : null,
      };
    default:
      return node;
  }
}

/**
 * Convert every value of a condition into what its column stores.
 *
 * @param node The condition, with the property names of the model.
 * @param columns The columns of the model.
 * @returns The condition; the same one where nothing is converted.
 */
export function storedCondition(node: CondNode, columns: Columns): CondNode {
  switch (node.kind) {
    case "fields": {
      const fields: Record<string, unknown> = {};
      const repeated: CondNode[] = [];
      for (const [name, value] of Object.entries(node.fields)) {
        const col: Column<unknown> | undefined = columns[name];
        if (!isOperatorObject(value)) {
          fields[name] = storedOperand(col, "eq", value);
          continue;
        }
        const operators: Record<string, unknown> = {};
        for (const [written, operand] of Object.entries(value)) {
          for (const [operator, stored] of storedComparisons(col, written, operand)) {
            if (!(operator in operators)) operators[operator] = stored;
            else {
              const other = { [name]: { [operator]: stored } };
              repeated.push({ kind: "fields", fields: other });
            }
          }
        }
        fields[name] = operators;
      }
      const all: CondNode = { kind: "fields", fields };
      return repeated.length > 0 ? { kind: "and", parts: [all, ...repeated] } : all;
    }
    case "and":
    case "or":
      return { ...node, parts: node.parts.map((part) => storedCondition(part, columns)) };
    case "not":
      return { kind: "not", part: storedCondition(node.part, columns) };
    case "compare": {
      const { left, op, right } = node;
      if (left.kind === "column" && right.kind === "value") {
        const parts = storedComparisons(columns[left.name], op, right.value).map(
          ([operator, value]): CondNode => ({
            kind: "compare",
            left,
            op: operator as Operator,
            right: { kind: "value", value },
          }),
        );
        const [only] = parts;
        return parts.length === 1 && only ? only : { kind: "and", parts };
      }
      const beside = (side: ExprNode, other: ExprNode): ExprNode =>
        side.kind === "value" && other.kind === "column"
          ? { kind: "value", value: storedOperand(columns[other.name], op, side.value) }
          : storedExpression(side, columns);
      return { ...node, left: beside(left, right), right: beside(right, left) };
    }
    default:
      return node;
  }
}
