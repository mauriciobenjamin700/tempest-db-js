/**
 * Between a `Date` and a PostgreSQL `timestamp` (without time zone).
 *
 * The column holds wall-clock time, and the zone that gives it meaning is the
 * **session's** `TimeZone`: it is what the server uses for `now()` and when it
 * compares the column with a `timestamptz`, which is how postgres.js 3 binds a
 * `Date`. The text that comes back carries no zone, and `new Date(text)` reads it
 * in the **process's**: with the server in UTC and Node in São Paulo, every value
 * read back three hours late. postgres.js 4 binds the UTC digits instead, whatever
 * the session. This module reads and writes by the session's zone, so both agree
 * with the server.
 *
 * It also reads a `timestamptz`, whose text says its own offset, for postgres.js 3.
 */

/** What PostgreSQL prints for a `timestamp` under the ISO date style. */
const ISO_TIMESTAMP: RegExp =
  /^(\d{4,6})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;

/** A time of day followed by its zone: `12:00:00Z`, `12:00-03`, `12:00:00 +05:30`. */
const EXPLICIT_ZONE: RegExp = /:\d{2}(?:\.\d+)?\s*(?:Z|[+-]\d{2}(?::?\d{2}){0,2})$/i;

/** The names of UTC, which need no calendar lookup. */
const UTC_NAME: RegExp = /^(?:Etc\/)?(?:UTC|UCT|GMT|Universal|Zulu)$/i;

/**
 * The name the server reports after `SET TIME ZONE -3`: `<-03>+03`. The part
 * outside the brackets is POSIX, where a positive offset is west of Greenwich.
 */
const FIXED_OFFSET_NAME: RegExp = /^<[^>]+>([+-]?)(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?$/;

/** What `Intl` prints for an offset: `GMT`, `GMT-03:00`, `GMT-03:06:28`. */
const INTL_OFFSET: RegExp = /GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

const SECOND: number = 1_000;
const HOUR: number = 3_600 * SECOND;
const DAY: number = 24 * HOUR;

/** Days remembered per zone before the memo starts over. */
const MEMO_LIMIT: number = 4_096;

/** How far a zone is from UTC, in ms. */
interface ZoneOffset {
  /** At an instant. */
  at(instant: number): number;
  /** At the moment a wall clock shows a time. */
  atWall(wall: number): number;
}

/** The offset of a zone that never changes. */
function fixedOffset(offset: number): ZoneOffset {
  return { at: () => offset, atWall: () => offset };
}

/** Turn a sign and `hh`, `mm`, `ss` into signed milliseconds. */
function toOffset(
  negative: boolean,
  hours: string,
  minutes: string | undefined,
  seconds: string | undefined,
): number {
  const size: number =
    Number(hours) * HOUR +
    Number(minutes ?? 0) * 60 * SECOND +
    Number(seconds ?? 0) * SECOND;
  return negative ? -size : size;
}

/**
 * Build the offset lookup of an IANA zone.
 *
 * `Intl` answers "what is the offset at this instant"; what is known here is the
 * wall clock. Away from a transition the day before and the day after agree and
 * that is the answer, remembered per day because `Intl` is slow next to parsing a
 * row. Around one, each side is a candidate: the one that holds at the instant it
 * implies wins. When both hold (the repeated hour) or neither does (the skipped
 * one) the choice is the server's own, so a value read here equals
 * `column::timestamptz` there: standard time in the first case, the offset from
 * before the change in the second.
 *
 * @param zone The zone name, as the server reports it.
 * @returns The lookup, or `null` when the runtime does not know the zone.
 */
function ianaOffset(zone: string): ZoneOffset | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "longOffset",
    });
  } catch {
    return null;
  }
  const at = (instant: number): number => {
    const match = INTL_OFFSET.exec(format.format(instant));
    if (!match?.[2]) return 0;
    return toOffset(match[1] === "-", match[2], match[3], match[4]);
  };
  const steady = new Map<number, number | null>();
  const atWall = (wall: number): number => {
    const day: number = Math.floor(wall / DAY);
    let known: number | null | undefined = steady.get(day);
    const before: number = known ?? at((day - 1) * DAY);
    if (known === undefined) {
      known = before === at((day + 2) * DAY) ? before : null;
      if (steady.size >= MEMO_LIMIT) steady.clear();
      steady.set(day, known);
    }
    if (known !== null) return known;
    const after: number = at((day + 2) * DAY);
    const beforeHolds: boolean = at(wall - before) === before;
    const afterHolds: boolean = at(wall - after) === after;
    if (beforeHolds !== afterHolds) return beforeHolds ? before : after;
    return Math.min(before, after);
  };
  return { at, atWall };
}

/**
 * Resolve a zone name to its offset lookup.
 *
 * @param zone The zone name, as the server reports it.
 * @returns The lookup, or `null` when the name means nothing to the runtime.
 */
function buildOffset(zone: string): ZoneOffset | null {
  if (UTC_NAME.test(zone)) return fixedOffset(0);
  const fixed = FIXED_OFFSET_NAME.exec(zone);
  if (fixed?.[2]) {
    return fixedOffset(toOffset(fixed[1] !== "-", fixed[2], fixed[3], fixed[4]));
  }
  return /^[+-]/.test(zone) ? null : ianaOffset(zone);
}

/** Lookups already built, by zone name. */
const lookups = new Map<string, ZoneOffset | null>();

/** The lookup of a zone, or `null` when it is unknown or was not reported. */
function offsetOf(zone: string | undefined): ZoneOffset | null {
  if (!zone) return null;
  let offset: ZoneOffset | null | undefined = lookups.get(zone);
  if (offset === undefined) {
    offset = buildOffset(zone);
    lookups.set(zone, offset);
  }
  return offset;
}

/**
 * Read a wall clock as if it were in UTC.
 *
 * @param text The date and time, as the server printed them.
 * @returns The milliseconds, or `null` when it is not an ISO timestamp.
 */
function parseWall(text: string): number | null {
  const match = ISO_TIMESTAMP.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const wall = new Date(0);
  wall.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  wall.setUTCHours(
    Number(hour),
    Number(minute),
    Number(second),
    Number((fraction ?? "").padEnd(3, "0").slice(0, 3)),
  );
  return wall.getTime();
}

/**
 * Parse the text of a `timestamp` column into the instant it stands for.
 *
 * @param text The value as the server printed it.
 * @param zone The session's `TimeZone`, as the server reported it.
 * @returns The instant. A text that is not an ISO timestamp (`infinity`, a BC
 *   date) or a zone the runtime does not know is left to `new Date`.
 */
export function parseNaiveTimestamp(text: string, zone: string | undefined): Date {
  const wall: number | null = parseWall(text);
  const offset: ZoneOffset | null = offsetOf(zone);
  if (wall === null || !offset) return new Date(text);
  return new Date(wall - offset.atWall(wall));
}

/** What PostgreSQL prints for a `timestamptz` under the ISO date style. */
const ISO_INSTANT: RegExp = /^(\d{4,6}-\S+ \S+?)([+-])(\d{2})(?::(\d{2}))?(?::(\d{2}))?$/;

/**
 * Parse the text of a `timestamptz` column.
 *
 * Unlike a `timestamp`, it says its own offset, so no session is involved.
 *
 * @param text The value as the server printed it.
 * @returns The instant. A text that is not an ISO timestamp (`infinity`, a BC date)
 *   is left to `new Date`.
 */
export function parseInstant(text: string): Date {
  const match = ISO_INSTANT.exec(text);
  const wall: number | null = match?.[1] ? parseWall(match[1]) : null;
  if (!match?.[3] || wall === null) return new Date(text);
  return new Date(wall - toOffset(match[2] === "-", match[3], match[4], match[5]));
}

/**
 * Print an instant as the wall-clock time a `timestamp` column stores for it.
 *
 * @param value The instant, or what `new Date` accepts for one.
 * @param zone The session's `TimeZone`, as the server reported it.
 * @returns The text to bind. For a zone the runtime does not know, the UTC time. A
 *   text that names no zone is already wall-clock time, and goes as it is.
 */
export function formatNaiveTimestamp(
  value: Date | string | number,
  zone: string | undefined,
): string {
  if (typeof value === "string" && !EXPLICIT_ZONE.test(value)) return value;
  const instant: number = new Date(value).getTime();
  const offset: number = offsetOf(zone)?.at(instant) ?? 0;
  return new Date(instant + offset).toISOString();
}
