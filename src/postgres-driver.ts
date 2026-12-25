/**
 * The PostgreSQL driver, over postgres.js (an optional peer dependency).
 *
 * Most of this module is about connections that die, because postgres.js 3 leaves
 * three traps for whoever holds one:
 *
 * - A statement on a reserved connection that already closed writes to a socket
 *   that is gone and throws from a timer, where no `catch` reaches it: the process
 *   exits.
 * - Releasing that connection puts it back among the idle ones, and the next
 *   caller gets it.
 * - When a statement was in flight, the connection reopens still holding the old
 *   error. The next `reserve()` is rejected with it and its slot is never given
 *   back, so the one after waits forever.
 *
 * {@link pinConnection} answers the first two. For the third there is no way to
 * clean the connection from outside, so {@link PostgresPool} does what SQLAlchemy
 * does on a disconnect: it opens a new pool for new work and lets the old one
 * finish what it is running. postgres.js 4 has none of the three, and works the
 * same way here.
 */
import { CalendarDate } from "./calendar-date.js";
import type {
  AsyncDriver,
  DriverResult,
  EngineOptions,
  ReservedAsyncDriver,
} from "./engine.js";
import { formatNaiveTimestamp, parseNaiveTimestamp } from "./naive-timestamp.js";
import { type ClientOptions, correctPostgresJs3 } from "./postgres-js3.js";
import { type Batch, RowFeed, type RowStream, engineClosed } from "./row-feed.js";

/** The type id PostgreSQL gives `timestamp` without time zone. */
const TIMESTAMP_OID: number = 1114;

/** What a statement rejects with when the socket closed under it. */
const SOCKET_LOST: ReadonlySet<unknown> = new Set([
  "CONNECTION_CLOSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

/**
 * The server ending a session it had already accepted: shutdown, crash of another
 * backend, `idle_session_timeout`, `idle_in_transaction_session_timeout` and
 * `transaction_timeout`. None of them answers a new connection.
 */
const SESSION_ENDED: ReadonlySet<unknown> = new Set([
  "57P01",
  "57P02",
  "57P05",
  "25P03",
  "25P04",
]);

/** The part of a postgres.js 3 connection that says when it dies. */
interface PostgresConnection {
  onclose: ((error: unknown) => void) | null;
}

/** Query options, as far as this driver uses them. */
interface PostgresQueryOptions {
  onexecute(connection: PostgresConnection): boolean;
}

/** What runs a statement: the pool, or one reserved connection. */
interface PostgresRunner {
  unsafe(
    sql: string,
    params: readonly unknown[],
    options?: PostgresQueryOptions,
  ): Promise<unknown>;
}

/** A connection taken out of the pool. */
interface PostgresReserved extends PostgresRunner {
  release(): void;
}

/** The postgres.js client, as far as this driver uses it. */
interface PostgresClient extends PostgresRunner {
  readonly options?: ClientOptions;
  typed(value: unknown, type: number): unknown;
  reserve(): Promise<PostgresReserved>;
  end(): Promise<void>;
}

/** A type the application registered through `driverOptions.types`. */
interface CustomType {
  /** The type ids it reads. */
  readonly from?: unknown;
}

/** Hears each session parameter the server reports. */
type ParameterListener = (key: string, value: string) => void;

/** The function the `postgres` module exports. */
type PostgresFactory = (url: string, options: Record<string, unknown>) => PostgresClient;

/** The `code` of an error, when it has one. */
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null | undefined)?.code;
}

/** Whether an error means the connection it came from is gone. */
function lostConnection(error: unknown): boolean {
  const code: unknown = codeOf(error);
  return SOCKET_LOST.has(code) || SESSION_ENDED.has(code);
}

/** Whether a statement is one PostgreSQL opens a cursor for. */
const READS: RegExp = /^[\s(]*(?:select|values|with)\b/i;

/** A write in a `WITH`, or after it. PostgreSQL has no cursor for those. */
const WRITES_IN_WITH: RegExp = /[()]\s*(?:insert|update|delete|merge)\b/i;

/** A query that locks what it reads. */
const LOCKS_ROWS: RegExp = /\bfor\s+(?:no\s+key\s+update|update|key\s+share|share)\b/i;

/** How many rows a cursor brings per round trip. */
const CURSOR_ROWS = 1000;

/** The number of the last cursor, which makes its name unique in a transaction. */
let lastCursor = 0;

/** A cursor of SQL, on a connection with an open transaction. */
interface Cursor {
  /** The next rows. Fewer than {@link CURSOR_ROWS} means there are no more. */
  fetch(): Promise<Batch>;
  /** Remove it. */
  close(): Promise<unknown>;
  /** The rows it opened with. */
  readonly first: Promise<Batch>;
}

/**
 * Open a cursor and ask for its first rows, in one round trip.
 *
 * The cursor is one of SQL, not the one of postgres.js: that one keeps the
 * connection to itself until the last row, so a statement awaited inside the loop
 * would wait for the loop, and the loop for it.
 *
 * @param driver The connection.
 * @param sql The query.
 * @param params Its parameters.
 * @returns The cursor.
 */
function openCursor(
  driver: AsyncDriver,
  sql: string,
  params: readonly unknown[],
): Cursor {
  lastCursor += 1;
  const name = `tdbjs_${lastCursor}`;
  const fetch = async (): Promise<Batch> =>
    (await driver.execute(`FETCH ${CURSOR_ROWS} FROM ${name}`, [])).rows;
  const declared = driver.execute(`DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`, params);
  return {
    fetch,
    close: () => driver.execute(`CLOSE ${name}`, []),
    first: Promise.all([declared, fetch()]).then(([, rows]) => rows),
  };
}

/**
 * Read the rows of a query in batches, inside of a transaction somebody else ends.
 *
 * The next batch is only asked for when the loop gets there: the connection is shared
 * with the statements of the loop, and a savepoint may be undone in between.
 *
 * @param driver The connection.
 * @param sql The query.
 * @param params Its parameters.
 * @returns Its batches.
 */
async function* readCursor(
  driver: AsyncDriver,
  sql: string,
  params: readonly unknown[],
): AsyncGenerator<Batch, void> {
  if (!READS.test(sql) || WRITES_IN_WITH.test(sql)) {
    yield (await driver.execute(sql, params)).rows;
    return;
  }
  const cursor: Cursor = openCursor(driver, sql, params);
  let rows: Batch = await cursor.first;
  let closing: Promise<unknown> | undefined;
  const close = (): Promise<unknown> => {
    closing ??= cursor.close().catch(() => undefined);
    return closing;
  };
  try {
    while (rows.length === CURSOR_ROWS) {
      yield rows;
      rows = await cursor.fetch();
    }
    void close();
    yield rows;
  } finally {
    await close();
  }
}

/**
 * Read the rows of a query in batches, in a transaction of their own, and give the
 * connection back.
 *
 * The connection is not shared, so each batch is asked for while the loop reads the one
 * before. When a batch is not full it was the last one, and the transaction ends right
 * there: a loop that takes its time over a few rows holds no connection.
 *
 * It commits even when the loop stops early: a query that calls a function which
 * writes keeps what it wrote, as it does outside of a cursor.
 *
 * @param pinned The connection.
 * @param sql The query.
 * @param params Its parameters.
 * @returns Its batches.
 */
async function* readAlone(
  pinned: ReservedAsyncDriver,
  sql: string,
  params: readonly unknown[],
): AsyncGenerator<Batch, void> {
  let ending: Promise<unknown> | undefined;
  const end = (statement: "COMMIT" | "ROLLBACK"): Promise<unknown> => {
    if (!ending) {
      ending = pinned.execute(statement, []).finally(() => pinned.release());
      ending.catch(() => undefined);
    }
    return ending;
  };
  let failed = false;
  try {
    const begun = pinned.execute("BEGIN", []);
    const cursor: Cursor = openCursor(pinned, sql, params);
    let next: Promise<Batch> | undefined = Promise.all([begun, cursor.first]).then(
      ([, rows]) => rows,
    );
    while (next) {
      const rows: Batch = await next;
      next = rows.length === CURSOR_ROWS ? cursor.fetch() : undefined;
      if (next) next.catch(() => undefined);
      else void end("COMMIT");
      yield rows;
    }
  } catch (error) {
    failed = true;
    await end("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (!failed) await end("COMMIT");
  }
}

/** Turns the parameters of a statement into what postgres.js binds. */
type ParamEncoder = (params: readonly unknown[]) => unknown[];

/** The type id that leaves the type of a parameter for the server to say. */
const UNKNOWN_TYPE = 0;

/**
 * Build the parameter encoder of a client.
 *
 * A `date` column gets its day. An array goes with no type: postgres.js 3 takes the
 * type of its first element for the whole of it, so a `boolean[]` is announced as a
 * `boolean` and the server refuses it. Everything else is postgres.js's to encode.
 */
function paramEncoder(client: PostgresClient): ParamEncoder {
  const encode = (value: unknown): unknown => {
    if (value instanceof CalendarDate) return value.toDay();
    return Array.isArray(value) ? client.typed(value, UNKNOWN_TYPE) : value;
  };
  return (params) => params.map(encode);
}

/** Shape a postgres.js result array into our `DriverResult`. */
function toResult(rows: unknown): DriverResult {
  const list = rows as Record<string, unknown>[] & { count?: number; command?: string };
  return {
    rows: Array.from(list),
    changes: list.count ?? list.length,
    command: list.command,
  };
}

/**
 * Wrap a reserved connection so it is left alone once it dies.
 *
 * postgres.js 3 tells nobody that a reserved connection closed, but `sql.begin`
 * needs to know too: it reaches the connection with the `onexecute` query option
 * and listens on its `onclose`. This does the same on the first statement.
 * postgres.js 4 ignores the option, and rejects by itself.
 *
 * Every statement races against that close, because postgres.js 3 only rejects the
 * one that was running: those queued behind it on the same connection would wait
 * forever.
 *
 * @param reserved The client `reserve()` returned.
 * @param encodeParams Prepares the parameters of a statement.
 * @param settle Called once, when the caller is done, with the error that ended
 *   the connection, if one did.
 * @returns A driver that rejects once the connection is lost, and only gives a
 *   live one back to the pool.
 */
function pinConnection(
  reserved: PostgresReserved,
  encodeParams: ParamEncoder,
  settle: (lost: unknown) => void,
): ReservedAsyncDriver {
  let connection: PostgresConnection | null = null;
  let lost: { readonly error: unknown } | null = null;
  let released = false;
  let lose: (error: unknown) => void = () => undefined;
  const death = new Promise<never>((_resolve, reject) => {
    lose = (error: unknown): void => {
      lost ??= { error };
      reject(error);
    };
  });
  death.catch(() => undefined);
  const watch: PostgresQueryOptions = {
    onexecute(current: PostgresConnection): boolean {
      connection = current;
      current.onclose = lose;
      return true;
    },
  };
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (!lost) {
      if (connection) connection.onclose = null;
      reserved.release();
    }
    settle(lost?.error);
  };
  const pinned: ReservedAsyncDriver = {
    async execute(sql: string, params: readonly unknown[]): Promise<DriverResult> {
      if (released) throw new Error("This connection went back to the pool.");
      if (lost) throw lost.error;
      try {
        return toResult(
          await Promise.race([
            reserved.unsafe(sql, encodeParams(params), connection ? undefined : watch),
            death,
          ]),
        );
      } catch (error) {
        if (lostConnection(error)) lose(error);
        throw error;
      }
    },
    iterate: (sql, params) => new RowFeed(readCursor(pinned, sql, params)).stream(),
    release,
    close: release,
  };
  return pinned;
}

/** One postgres.js pool, and how much work is still using it. */
interface Generation {
  readonly client: PostgresClient;
  readonly encodeParams: ParamEncoder;
  active: number;
  /** Aborted when the pool is replaced. */
  readonly retired: AbortController;
  /** Resolves when a pool that takes no more work finished what it had. */
  readonly drained: Promise<void>;
  readonly drain: () => void;
}

/**
 * Reserve a connection, giving up when the pool is retired.
 *
 * A postgres.js 3 pool that lost a connection can hand a reserved one to a caller
 * it had already rejected, and whoever is waiting then waits forever.
 *
 * @param generation The pool to take it from.
 * @returns The connection, or `null` when the pool was retired first. One that
 *   arrives after that goes straight back.
 */
async function reserveFrom(generation: Generation): Promise<PostgresReserved | null> {
  const { signal } = generation.retired;
  if (signal.aborted) return null;
  let abandoned = false;
  let giveUp: () => void = () => undefined;
  const retirement = new Promise<null>((resolve) => {
    giveUp = () => {
      abandoned = true;
      resolve(null);
    };
  });
  signal.addEventListener("abort", giveUp, { once: true });
  const reserving = generation.client.reserve().then(
    (reserved) => {
      if (abandoned) reserved.release();
      return reserved;
    },
    (error: unknown) => {
      if (abandoned) return null;
      throw error;
    },
  );
  try {
    return await Promise.race([reserving, retirement]);
  } finally {
    signal.removeEventListener("abort", giveUp);
  }
}

/**
 * The pool in use, replaced when one of its connections dies.
 *
 * New work goes to the new pool. The old one closes when the last statement or
 * transaction that was already running on it ends, so a healthy transaction is
 * not cut short because another connection died.
 */
class PostgresPool {
  private current: Generation | null = null;
  /** Whether {@link close} was called: nothing new gets in. */
  private refusing = false;
  /** Whether what had got in by then has a pool, so no other is opened. */
  private closed = false;
  /** Opens a postgres.js pool, once the module is loaded. */
  private open: (() => PostgresClient) | undefined;
  private loading: Promise<void> | undefined;
  /** The streams that hold a connection. */
  private readonly streams = new Set<RowFeed>();
  private readonly draining = new Set<Promise<void>>();

  /** @param load Loads postgres.js, and returns what opens a pool of it. */
  constructor(private readonly load: () => Promise<() => PostgresClient>) {}

  /** Run one statement on whichever connection is free. */
  async run(sql: string, params: readonly unknown[]): Promise<DriverResult> {
    await this.admit();
    return this.send(sql, params);
  }

  /** Run one statement that was already let in. */
  private async send(sql: string, params: readonly unknown[]): Promise<DriverResult> {
    const generation: Generation = this.enter();
    let failure: unknown;
    try {
      const { client, encodeParams } = generation;
      return toResult(await client.unsafe(sql, encodeParams(params)));
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.leave(generation, failure);
    }
  }

  /**
   * Read the rows of a query in batches.
   *
   * A cursor only lives in a transaction, so it holds a connection until its last
   * batch arrives, and the loop usually needs another one for what it does with each
   * row. If streams could take them all, each loop would wait for the others forever,
   * so they leave one free: past that point the rows come all at once. So do those of a
   * query that locks them: the locks would last as long as the loop, and the loop is
   * likely to change those very rows from another connection.
   *
   * @param sql The query.
   * @param params Its parameters.
   * @param check Whether to run `SELECT 1` on the connection first.
   * @returns Its rows.
   */
  stream(sql: string, params: readonly unknown[], check: boolean): RowStream {
    const feed: RowFeed = new RowFeed(
      this.batches(sql, params, check, {
        hold: () => this.streams.add(feed),
        release: () => {
          this.streams.delete(feed);
          feed.release();
        },
      }),
    );
    return feed.stream();
  }

  /** The batches of {@link stream}, telling when it takes a connection and when not. */
  private async *batches(
    sql: string,
    params: readonly unknown[],
    check: boolean,
    connection: { hold(): void; release(): void },
  ): AsyncGenerator<Batch, void> {
    await this.admit();
    const buffered: boolean =
      !READS.test(sql) ||
      WRITES_IN_WITH.test(sql) ||
      LOCKS_ROWS.test(sql) ||
      this.streams.size >= this.size() - 1;
    if (buffered) {
      yield (await this.send(sql, params)).rows;
      return;
    }
    connection.hold();
    try {
      const pinned: ReservedAsyncDriver = await this.reserve(check);
      yield* readAlone(
        {
          ...pinned,
          release: async () => {
            await pinned.release();
            connection.release();
          },
        },
        sql,
        params,
      );
    } finally {
      connection.release();
    }
  }

  /** How many connections the pool in use can open. */
  private size(): number {
    const generation: Generation = this.enter();
    this.leave(generation, undefined);
    return generation.client.options?.max ?? 1;
  }

  /**
   * Take a connection out of the pool.
   *
   * @param check Whether to run `SELECT 1` on it first.
   * @returns The pinned connection.
   */
  async pin(check: boolean): Promise<ReservedAsyncDriver> {
    await this.admit();
    return this.reserve(check);
  }

  /**
   * Take a connection for work that was already let in.
   *
   * Nothing has run on it yet, so losing it here is not the caller's problem:
   * another one is taken from the pool that replaced it, once.
   *
   * @param check Whether to run `SELECT 1` on it first.
   * @returns The pinned connection.
   */
  private async reserve(check: boolean): Promise<ReservedAsyncDriver> {
    let failed = false;
    for (;;) {
      try {
        const pinned: ReservedAsyncDriver | null = await this.take(check);
        if (pinned) return pinned;
      } catch (error) {
        if (failed || !lostConnection(error)) throw error;
        failed = true;
      }
    }
  }

  /**
   * Refuse new work, and close once what is running ends: statements, transactions
   * and streams. A stream nobody reads is ended after a while, see
   * {@link RowFeed.settle}.
   *
   * Waiting is done here because postgres.js 3 does not: asked to end while a
   * connection is reserved, it never finishes, not even after the connection is
   * given back. A pool that lost a connection meanwhile was retired, and is closed
   * by {@link PostgresPool.leave}.
   */
  async close(): Promise<void> {
    this.refusing = true;
    await this.loading?.catch(() => undefined);
    this.closed = true;
    await Promise.all([...this.streams].map((feed) => feed.settle()));
    const current: Generation | null = this.current;
    if (current && current.active > 0) await current.drained;
    if (current && !current.retired.signal.aborted) await current.client.end();
    await Promise.all(this.draining);
  }

  /**
   * Reserve one connection, and check it when asked to.
   *
   * @param check Whether to run `SELECT 1` on it first.
   * @returns The connection, or `null` when the pool was replaced meanwhile.
   */
  private async take(check: boolean): Promise<ReservedAsyncDriver | null> {
    const generation: Generation = this.enter();
    let reserved: PostgresReserved | null;
    try {
      reserved = await reserveFrom(generation);
    } catch (error) {
      this.leave(generation, error);
      throw error;
    }
    if (!reserved) {
      this.leave(generation, undefined);
      return null;
    }
    const pinned: ReservedAsyncDriver = pinConnection(
      reserved,
      generation.encodeParams,
      (lost) => this.leave(generation, lost),
    );
    if (!check) return pinned;
    try {
      await pinned.execute("SELECT 1", []);
      return pinned;
    } catch (error) {
      await pinned.release();
      throw error;
    }
  }

  /**
   * Let new work in, loading postgres.js for the first of it.
   *
   * @throws Error `CONNECTION_ENDED`, postgres.js's own code, after
   *   {@link PostgresPool.close}, even when nothing had run before it.
   */
  private async admit(): Promise<void> {
    if (this.refusing) throw engineClosed();
    this.loading ??= this.load().then((open) => {
      this.open = open;
    });
    await this.loading;
  }

  /** Count one more user of the pool in use, opening it when there is none. */
  private enter(): Generation {
    if (this.closed || !this.open) throw engineClosed();
    if (!this.current) {
      let drain: () => void = () => undefined;
      const drained = new Promise<void>((resolve) => {
        drain = resolve;
      });
      const client: PostgresClient = this.open();
      this.current = {
        client,
        encodeParams: paramEncoder(client),
        active: 0,
        retired: new AbortController(),
        drained,
        drain,
      };
    }
    this.current.active += 1;
    return this.current;
  }

  /**
   * Count one user less, retiring the pool when it lost a connection.
   *
   * The retired pool closes without a deadline, and nobody waits for it: a
   * connection that died with a statement in flight never reports that it ended,
   * and forcing the others to stop throws outside of any `catch`.
   */
  private leave(generation: Generation, failure: unknown): void {
    generation.active -= 1;
    const { signal } = generation.retired;
    if (!signal.aborted && lostConnection(failure)) {
      this.draining.add(generation.drained);
      if (this.current === generation) this.current = null;
      generation.retired.abort();
    }
    if (generation.active > 0) return;
    if (signal.aborted) {
      void generation.client.end().catch(() => undefined);
      this.draining.delete(generation.drained);
    }
    if (signal.aborted || this.closed) generation.drain();
  }
}

/** Map our options onto postgres.js's names, which count seconds. */
function clientOptions(options: EngineOptions | undefined): Record<string, unknown> {
  const pool = options?.pool;
  const mapped: Record<string, unknown> = {};
  if (pool?.size !== undefined) mapped.max = pool.size;
  if (pool?.idleTimeoutMs !== undefined) {
    mapped.idle_timeout = Math.ceil(pool.idleTimeoutMs / 1000);
  }
  if (pool?.connectTimeoutMs !== undefined) {
    mapped.connect_timeout = Math.ceil(pool.connectTimeoutMs / 1000);
  }
  if (pool?.recycleMs !== undefined) {
    mapped.max_lifetime = Math.ceil(pool.recycleMs / 1000);
  }
  return mapped;
}

/**
 * Create the PostgreSQL driver. The `postgres` module loads on first use.
 *
 * Transactions pin a single connection via {@link AsyncDriver.reserve}:
 * postgres.js pools connections, so a raw `BEGIN` on the shared client would run
 * on a different connection than the statements that follow (and is rejected with
 * `UNSAFE_TRANSACTION`). The pinned connection runs `BEGIN`/`COMMIT`/`ROLLBACK`
 * and every statement between them, then goes back to the pool.
 *
 * The zone that gives meaning to a `timestamp` is the one the first connection
 * starts with. postgres.js keeps a single copy of the session parameters for the
 * whole pool, so following it would let one connection's `SET TIME ZONE` change
 * what the others read.
 *
 * @param url The database URL.
 * @param options The engine options.
 * @param onnotice Receives what the server sends as a `NOTICE`.
 * @returns The driver.
 */
export function createPostgresDriver(
  url: string,
  options: EngineOptions | undefined,
  onnotice: (notice: unknown) => void,
): AsyncDriver {
  const moduleName: string = "postgres";
  const check: boolean = options?.pool?.prePing === true;
  const pool = new PostgresPool(async () => {
    const loaded = (await import(/* @vite-ignore */ moduleName)) as {
      default?: PostgresFactory;
    };
    const connect = loaded.default ?? (loaded as unknown as PostgresFactory);
    const custom = options?.driverOptions;
    const customTypes = custom?.types as Record<string, CustomType> | undefined;
    const claimed: ReadonlySet<unknown> = new Set(
      Object.values(customTypes ?? {}).flatMap((type) => type.from ?? []),
    );
    return () => {
      let zone: string | undefined;
      const client: PostgresClient = connect(url, {
        ...clientOptions(options),
        onnotice,
        ...custom,
        onparameter: (key: string, value: string): void => {
          if (key === "TimeZone") zone ??= value;
          (custom?.onparameter as ParameterListener | undefined)?.(key, value);
        },
        types: {
          naiveTimestamp: {
            to: TIMESTAMP_OID,
            from: [TIMESTAMP_OID],
            parse: (text: string): Date => parseNaiveTimestamp(text, zone),
            serialize: (value: Date | string | number): string =>
              formatNaiveTimestamp(value, zone),
          },
          ...customTypes,
        },
      });
      correctPostgresJs3(client.options, claimed);
      return client;
    };
  });
  return {
    execute: (sql, params) => pool.run(sql, params),
    iterate: (sql, params) => pool.stream(sql, params, check),
    reserve: () => pool.pin(check),
    close: () => pool.close(),
  };
}
