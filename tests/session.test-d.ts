import { describe, expectTypeOf, it } from "vitest";
import type { AsyncSession, SyncSession } from "../src/index.js";

/**
 * The state of an open transaction is internal: a parameter that takes it would be in
 * the published types, with a type that nobody can import.
 */
describe("the constructors of the sessions", () => {
  it("take a driver, a dialect and the hooks", () => {
    expectTypeOf<ConstructorParameters<typeof AsyncSession>["length"]>().toEqualTypeOf<
      2 | 3
    >();
    expectTypeOf<ConstructorParameters<typeof SyncSession>["length"]>().toEqualTypeOf<
      2 | 3
    >();
  });
});
