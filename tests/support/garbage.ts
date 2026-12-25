import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

/**
 * Collect garbage until something that depends on it happened.
 *
 * What a `FinalizationRegistry` does runs in a task of its own some time after the
 * collection, so one pass is not enough.
 *
 * @param happened Whether it did.
 * @param rounds How many times to try.
 */
export async function collectGarbage(
  happened: () => boolean | Promise<boolean>,
  rounds = 100,
): Promise<void> {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  for (let round = 0; round < rounds; round += 1) {
    collect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (await happened()) return;
  }
}
