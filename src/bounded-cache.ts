/**
 * A text cache with a ceiling.
 *
 * The compiler caches SQL it has already built. Its keys come from the shape of the
 * statements, which is a small set in most programs and an unbounded one in some: a
 * bulk insert whose row count varies makes a new statement of several kilobytes for
 * every count it sees, and a process that lives for months keeps them all.
 */
export class BoundedCache {
  private readonly entries = new Map<string, string>();
  private size = 0;

  /**
   * @param budget How many characters to hold, keys included.
   */
  constructor(private readonly budget: number) {}

  /**
   * Look a key up.
   *
   * @param key The key.
   * @returns The text stored under it, or `undefined`.
   */
  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  /**
   * Store a text, forgetting the oldest entries when the budget runs out. A text
   * larger than the whole budget is not stored.
   *
   * @param key The key.
   * @param text The text.
   */
  set(key: string, text: string): void {
    this.forget(key);
    const cost = key.length + text.length;
    if (cost > this.budget) return;
    this.entries.set(key, text);
    this.size += cost;
    for (const oldest of this.entries.keys()) {
      if (this.size <= this.budget) return;
      this.forget(oldest);
    }
  }

  /** Drop an entry, if it is there. */
  private forget(key: string): void {
    const text = this.entries.get(key);
    if (text === undefined) return;
    this.entries.delete(key);
    this.size -= key.length + text.length;
  }
}
