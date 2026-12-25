/**
 * A cache with a ceiling, keyed by text.
 *
 * The compiler keeps the SQL it has already built, and the SQLite drivers the
 * statements they have already prepared. The keys come from the shape of the
 * statements, which is a small set in most programs and an unbounded one in some: a
 * bulk insert whose row count varies, or an `IN` over a list, makes a new statement of
 * several kilobytes for every count it sees, and a process that lives for months keeps
 * them all.
 *
 * What an entry weighs is the length of its key, plus that of the value when it is
 * text. For a prepared statement that stands for the memory SQLite takes, which grows
 * with the text.
 */
export class BoundedCache<Value = string> {
  private readonly entries = new Map<string, Value>();
  private size = 0;

  /**
   * @param budget How many characters to hold.
   */
  constructor(private readonly budget: number) {}

  /**
   * Look a key up.
   *
   * @param key The key.
   * @returns The value stored under it, or `undefined`.
   */
  get(key: string): Value | undefined {
    return this.entries.get(key);
  }

  /**
   * Store a value, forgetting the oldest entries when the budget runs out. One that is
   * larger than the whole budget is not stored.
   *
   * @param key The key.
   * @param value The value.
   */
  set(key: string, value: Value): void {
    this.forget(key);
    const cost = weigh(key, value);
    if (cost > this.budget) return;
    this.entries.set(key, value);
    this.size += cost;
    for (const oldest of this.entries.keys()) {
      if (this.size <= this.budget) return;
      this.forget(oldest);
    }
  }

  /** Forget everything. */
  clear(): void {
    this.entries.clear();
    this.size = 0;
  }

  /** Drop an entry, if it is there. */
  private forget(key: string): void {
    const value = this.entries.get(key);
    if (value === undefined) return;
    this.entries.delete(key);
    this.size -= weigh(key, value);
  }
}

/** How many characters an entry counts as. */
function weigh(key: string, value: unknown): number {
  return key.length + (typeof value === "string" ? value.length : 0);
}
