/**
 * tempest-db-js — names that fit in PostgreSQL.
 *
 * It keeps 63 bytes of an identifier and cuts the rest with a notice, not an error.
 * Two names that only differ after that become one, and a generated name is long
 * precisely because it lists the table and the columns, with the difference last.
 */

/** How many bytes of a name PostgreSQL keeps. */
const POSTGRES_NAME_BYTES = 63;

/**
 * A short fingerprint of a text, the same everywhere and every time.
 *
 * @param text The text.
 * @returns Eight hexadecimal digits (FNV-1a).
 */
export function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (const ch of text) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** The start of a name, cut at a character boundary. */
function cut(name: string, limit: number): string {
  let kept = "";
  let bytes = 0;
  for (const char of name) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    kept += char;
  }
  return kept;
}

/**
 * The name to give an object, for an identifier of any length.
 *
 * @param name The name as the models have it.
 * @param room Bytes to leave free for a suffix.
 * @returns The name itself when it fits; otherwise its start and a fingerprint of all
 *   of it.
 */
export function postgresName(name: string, room = 0): string {
  const limit: number = POSTGRES_NAME_BYTES - room;
  if (Buffer.byteLength(name) <= limit) return name;
  return `${cut(name, limit - 9)}_${fingerprint(name)}`;
}

/**
 * Every name an object may have in a database.
 *
 * Earlier versions sent a long name as it was and PostgreSQL cut it, so what they
 * created is still called that.
 *
 * @param name The name as the models have it.
 * @returns The name it is given now, and the one it had if that is another.
 */
export function storedNames(name: string): readonly string[] {
  const now: string = postgresName(name);
  return now === name ? [name] : [now, cut(name, POSTGRES_NAME_BYTES)];
}
