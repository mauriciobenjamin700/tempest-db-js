/**
 * Recognising the instances of a class across copies of the library.
 *
 * A package that ships both module systems can be loaded twice in one process: a
 * CommonJS config `require`s one copy while the `tempest-db` command, an ES module, runs
 * the other. `instanceof` compares the classes of two copies and says no, without an
 * error. A symbol of the global registry is the same in both.
 */

/**
 * Whether an object carries a mark, its own or its class's.
 *
 * @param value Any value.
 * @param brand A `Symbol.for(...)`.
 */
export function hasBrand(value: unknown, brand: symbol): boolean {
  return typeof value === "object" && value !== null && brand in value;
}
