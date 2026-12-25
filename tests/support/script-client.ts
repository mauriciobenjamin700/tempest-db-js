/**
 * Clients that run the script of `upgrade --sql`, a statement at a time.
 */

/** How a statement is sent. */
export type Send = (sql: string) => unknown;

/** The statements of a script: the commands of a shell and the comments are not. */
export function statementsOf(lines: readonly string[]): string[] {
  return lines.filter((line) => !/^(?:\.|\\|--)/.test(line));
}

/** Run a script and stop at the first error, as the script asks for. */
export async function runStrictly(lines: readonly string[], send: Send): Promise<void> {
  for (const sql of statementsOf(lines)) await send(sql);
}

/**
 * Run every statement of a script, whatever happens to the ones before it.
 *
 * @returns The errors.
 */
export async function runBlindly(
  lines: readonly string[],
  send: Send,
): Promise<string[]> {
  const errors: string[] = [];
  for (const sql of statementsOf(lines)) {
    try {
      await send(sql);
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  return errors;
}
