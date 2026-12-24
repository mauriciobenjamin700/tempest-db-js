/**
 * What postgres.js 3 reads wrong, corrected on a client it created.
 *
 * postgres.js 4 reads all of it right, and faster than a function of ours would, so
 * it is left alone.
 */

import { parseInstant } from "./naive-timestamp.js";
import { formatArray, parseArray } from "./postgres-arrays.js";

/** The type id of `timestamp with time zone`. */
const TIMESTAMPTZ_OID = 1184;

/**
 * The array type of each element type a column can have.
 *
 * bool, bytea, int8, int2, int4, text, json, float4, float8, bpchar, varchar, date,
 * time, timestamp, timestamptz, timetz, numeric, uuid, jsonb.
 */
const ARRAY_OF: ReadonlyMap<number, number> = new Map([
  [16, 1000],
  [17, 1001],
  [20, 1016],
  [21, 1005],
  [23, 1007],
  [25, 1009],
  [114, 199],
  [700, 1021],
  [701, 1022],
  [1042, 1014],
  [1043, 1015],
  [1082, 1182],
  [1083, 1183],
  [1114, 1115],
  [TIMESTAMPTZ_OID, 1185],
  [1266, 1270],
  [1700, 1231],
  [2950, 2951],
  [3802, 3807],
]);

/** The conversion tables of a client, as far as this module uses them. */
export interface ClientOptions {
  readonly parsers: Record<number, ((text: string) => unknown) | undefined>;
  readonly serializers: Record<number, ((value: unknown) => unknown) | undefined>;
  /** The size of the pool. */
  readonly max?: number;
  /** Only postgres.js 3 has it. */
  readonly shared?: { readonly typeArrayMap?: unknown };
}

/**
 * Correct how a postgres.js 3 client reads arrays and `timestamptz`.
 *
 * Its own array functions are installed when the first connection opens, and only
 * for the types that have none by then, so these have to be there before that.
 *
 * A `timestamptz` goes through `new Date(text)`, which does not know an offset with
 * seconds. The server prints one for any date from before the zone was
 * standardized: 1914 in São Paulo, 1883 in New York.
 *
 * @param options The options of the client, changed in place.
 * @param claimed The type ids the application reads by itself, left alone.
 */
export function correctPostgresJs3(
  options: ClientOptions | undefined,
  claimed: ReadonlySet<unknown>,
): void {
  if (!options?.shared?.typeArrayMap) return;
  const { parsers, serializers } = options;
  if (!claimed.has(TIMESTAMPTZ_OID)) parsers[TIMESTAMPTZ_OID] = parseInstant;
  for (const [element, array] of ARRAY_OF) {
    if (claimed.has(array)) continue;
    parsers[array] = (text) => parseArray(text, parsers[element] ?? ((value) => value));
    serializers[array] = (value) =>
      Array.isArray(value) ? formatArray(value, serializers[element] ?? String) : value;
  }
}
