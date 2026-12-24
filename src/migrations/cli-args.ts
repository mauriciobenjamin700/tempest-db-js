/**
 * tempest-db-js — command-line arguments, read strictly.
 *
 * These commands change and delete production data. An argument nobody recognises is
 * a misunderstanding about what is going to happen, so it is an error, never
 * something to skip.
 */

/** What a command accepts. */
export interface ArgSpec {
  /** Options without a value (`--sql`). */
  readonly flags?: readonly string[];
  /** Options that take a value, once (`-m <message>`). */
  readonly values?: readonly string[];
  /** Options that take a value and may be repeated. */
  readonly lists?: readonly string[];
  /** How many plain arguments it takes at most. */
  readonly positionals?: number;
}

/** The arguments a command was given. */
export interface ParsedArgs {
  /** Whether a flag is there. */
  has(flag: string): boolean;
  /** The value of an option, if it was given. */
  value(name: string): string | undefined;
  /** Every value of a repeatable option, in order. */
  list(name: string): readonly string[];
  readonly positionals: readonly string[];
}

/** Raised for arguments a command does not take. The message is for the user. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Read the arguments of a command.
 *
 * A value can follow its option or be attached with `=`. A negative number is a plain
 * argument, so the command can say what is wrong with it.
 *
 * @param args The arguments, without the command.
 * @param spec What the command accepts.
 * @returns The arguments.
 * @throws UsageError For anything the command does not take.
 */
export function parseArgs(args: readonly string[], spec: ArgSpec): ParsedArgs {
  const { flags = [], values = [], lists = [], positionals: room = 0 } = spec;
  const found: Map<string, string[]> = new Map();
  const positionals: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (!arg.startsWith("-") || arg === "-" || /^-\d/.test(arg)) {
      if (positionals.length === room) {
        throw new UsageError(`unexpected argument ${JSON.stringify(arg)}`);
      }
      positionals.push(arg);
      continue;
    }
    const equals: number = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name: string = equals < 0 ? arg : arg.slice(0, equals);
    if (flags.includes(name)) {
      if (equals >= 0) throw new UsageError(`${name} takes no value`);
      found.set(name, []);
      continue;
    }
    const repeatable: boolean = lists.includes(name);
    if (!repeatable && !values.includes(name)) {
      throw new UsageError(`unknown option ${JSON.stringify(name)}`);
    }
    if (equals < 0) at += 1;
    const value: string | undefined = equals < 0 ? args[at] : arg.slice(equals + 1);
    if (value === undefined || value === "" || (equals < 0 && value.startsWith("-"))) {
      throw new UsageError(`${name} needs a value`);
    }
    const earlier: string[] = found.get(name) ?? [];
    if (earlier.length > 0 && !repeatable) {
      throw new UsageError(`${name} was given more than once`);
    }
    found.set(name, [...earlier, value]);
  }
  return {
    has: (flag) => found.has(flag),
    value: (name) => found.get(name)?.[0],
    list: (name) => found.get(name) ?? [],
    positionals,
  };
}
