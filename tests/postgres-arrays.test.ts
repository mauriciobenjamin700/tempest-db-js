import { describe, expect, it } from "vitest";
import { parseInstant } from "../src/naive-timestamp.js";
import { formatArray, parseArray } from "../src/postgres-arrays.js";

describe("the text of a PostgreSQL array", () => {
  it.each([
    ["{}", []],
    ["{1,2}", ["1", "2"]],
    ["{NULL,a}", [null, "a"]],
    ['{"NULL","null",null}', ["NULL", "null", "null"]],
    ['{"a,b","c}d","e\\"f","g\\\\h"," i ",""}', ["a,b", "c}d", 'e"f', "g\\h", " i ", ""]],
    [
      "{{1,2},{3,NULL}}",
      [
        ["1", "2"],
        ["3", null],
      ],
    ],
    ["[0:1]={7,8}", ["7", "8"]],
  ])("reads %s", (text, items) => {
    expect(parseArray(text, String)).toEqual(items);
  });

  it("prints what it reads back", () => {
    const items = ["plain", "NULL", null, "", ' "quoted" \\ {x},y ', "é\n"];
    const nested = [items, items];
    expect(parseArray(formatArray(items, String), String)).toEqual(items);
    expect(parseArray(formatArray(nested, String), String)).toEqual(nested);
    expect(formatArray([], String)).toBe("{}");
    expect(() => formatArray([undefined], String)).toThrow(/undefined/);
  });
});

describe("parseInstant", () => {
  it.each([
    ["2026-01-14 21:00:00.123456-03", "2026-01-15T00:00:00.123Z"],
    ["2026-01-15 05:30:00+05:30", "2026-01-15T00:00:00.000Z"],
    ["1909-12-31 20:53:32-03:06:28", "1910-01-01T00:00:00.000Z"],
    ["0050-06-01 12:00:00+00", "0050-06-01T12:00:00.000Z"],
  ])("reads %s", (text, iso) => {
    expect(parseInstant(text).toISOString()).toBe(iso);
  });

  it("leaves what is not a date to Date", () => {
    expect(Number.isNaN(parseInstant("infinity").getTime())).toBe(true);
  });
});
