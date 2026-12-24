import { describe, expect, it } from "vitest";
import { formatNaiveTimestamp, parseNaiveTimestamp } from "../src/naive-timestamp.js";

/** The instant a wall-clock text stands for, as ISO, for readable assertions. */
function read(text: string, zone: string | undefined): string {
  return parseNaiveTimestamp(text, zone).toISOString();
}

describe("parseNaiveTimestamp", () => {
  it("reads the text in the session's zone, not in the process's", () => {
    expect(read("2026-01-15 12:00:00.123", "UTC")).toBe("2026-01-15T12:00:00.123Z");
    expect(read("2026-01-15 12:00:00", "America/Sao_Paulo")).toBe(
      "2026-01-15T15:00:00.000Z",
    );
    expect(read("2026-01-15 12:00:00", "Asia/Kolkata")).toBe("2026-01-15T06:30:00.000Z");
  });

  it("keeps milliseconds and drops what a Date cannot hold", () => {
    expect(read("2026-01-15 12:00:00.009999", "UTC")).toBe("2026-01-15T12:00:00.009Z");
    expect(read("2026-01-15 12:00:00.5", "UTC")).toBe("2026-01-15T12:00:00.500Z");
  });

  it("follows daylight saving time", () => {
    expect(read("2026-07-01 12:00:00", "America/New_York")).toBe(
      "2026-07-01T16:00:00.000Z",
    );
    expect(read("2026-12-01 12:00:00", "America/New_York")).toBe(
      "2026-12-01T17:00:00.000Z",
    );
  });

  it("resolves a repeated or skipped hour the way the server does", () => {
    expect(read("2026-11-01 01:30:00", "America/New_York")).toBe(
      "2026-11-01T06:30:00.000Z",
    );
    expect(read("2026-03-08 02:30:00", "America/New_York")).toBe(
      "2026-03-08T07:30:00.000Z",
    );
  });

  it("understands the name the server gives a fixed offset", () => {
    expect(read("2026-01-15 12:00:00", "<-03>+03")).toBe("2026-01-15T15:00:00.000Z");
    expect(read("2026-01-15 12:00:00", "<+05:30>-05:30")).toBe(
      "2026-01-15T06:30:00.000Z",
    );
  });

  it("reads the first century as itself", () => {
    expect(read("0099-06-01 00:00:00", "UTC")).toBe("0099-06-01T00:00:00.000Z");
  });

  it("falls back to the runtime for a zone or a text it does not know", () => {
    const text = "2026-01-15 12:00:00";
    expect(parseNaiveTimestamp(text, undefined)).toEqual(new Date(text));
    expect(parseNaiveTimestamp(text, "Nowhere/Land")).toEqual(new Date(text));
    expect(Number.isNaN(parseNaiveTimestamp("infinity", "UTC").getTime())).toBe(true);
  });
});

describe("formatNaiveTimestamp", () => {
  const instant = new Date("2026-01-15T12:00:00.123Z");

  it("prints the session's wall clock", () => {
    expect(formatNaiveTimestamp(instant, "UTC")).toBe("2026-01-15T12:00:00.123Z");
    expect(formatNaiveTimestamp(instant, "America/Sao_Paulo")).toBe(
      "2026-01-15T09:00:00.123Z",
    );
    expect(formatNaiveTimestamp(instant, "<+05:30>-05:30")).toBe(
      "2026-01-15T17:30:00.123Z",
    );
  });

  it("prints UTC for a zone it does not know", () => {
    expect(formatNaiveTimestamp(instant, undefined)).toBe("2026-01-15T12:00:00.123Z");
    expect(formatNaiveTimestamp(instant, "Nowhere/Land")).toBe(
      "2026-01-15T12:00:00.123Z",
    );
  });

  it("leaves a text without a zone to the server", () => {
    for (const text of ["2026-01-15 12:00:00.123456", "2026-01-15", "infinity"]) {
      expect(formatNaiveTimestamp(text, "America/Sao_Paulo")).toBe(text);
    }
    expect(formatNaiveTimestamp("2026-01-15 12:00:00+00", "America/Sao_Paulo")).toBe(
      "2026-01-15T09:00:00.000Z",
    );
  });

  it("is undone by the parser outside a repeated hour", () => {
    for (const zone of ["America/New_York", "Australia/Lord_Howe", "Asia/Kolkata"]) {
      for (let hour = 0; hour < 24 * 200; hour += 7) {
        const at = new Date(Date.UTC(2026, 5, 1, hour));
        const text = formatNaiveTimestamp(at, zone).replace("T", " ").replace("Z", "");
        const back = parseNaiveTimestamp(text, zone).getTime();
        expect([0, 3_600_000, 1_800_000]).toContain(back - at.getTime());
      }
    }
  });
});
