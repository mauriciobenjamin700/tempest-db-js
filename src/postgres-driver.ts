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

/** How many rows a cursor brings per round trip. */
const CURSOR_ROWS = 1000;

/** The rows of one round trip. */
type Batch = readonly Record<string, unknown>[];

/**
 * Hand the rows of each batch one by one.
 *
 * Only the outermost generator does it: every one a row goes through costs it a trip
 * around the event loop.
 */
async function* rowsIn(
  batches: AsyncIterableIterator<Batch>,
): AsyncIterableIterator<Record<string, unknown>> {
  for await (const batch of batches) {
    for (const row of batch) yield row;
  }
}

/** The number of the last cursor, which makes its name unique in a transaction. */
let lastCursor = 0;

/**
 * Read the rows of a query in batches, on a connection with an open transaction.
 *
 * The cursor is one of SQL, not the one of postgres.js: that one keeps the
 * connection to itself until the last row, so a statement awaited inside the loop
 * would wait for the loop, and the loop for it.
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
): AsyncIterableIterator<Batch> {
  if (!READS.test(sql) || WRITES_IN_WITH.test(sql)) {
    yield (await driver.execute(sql, params)).rows;
    return;
  }
  lastCursor += 1;
  const name = `tdbjs_${lastCursor}`;
  await driver.execute(`DECLARE ${name} NO SCROLL CURSOR FOR ${sql}`, params);
  try {
    let size: number = CURSOR_ROWS;
    while (size === CURSOR_ROWS) {
      const { rows } = await driver.execute(`FETCH ${CURSOR_ROWS} FROM ${name}`, []);
      size = rows.length;
      yield rows;
    }
  } finally {
    await driver.execute(`CLOSE ${name}`, []).catch(() => undefined);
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
    iterate: (sql, params) => rowsIn(readCursor(pinned, sql, params)),
    release,
    close: release,
  };
  return pinned;
}

/**
 * Read the rows of a query in a transaction of their own.
 *
 * It commits even when the loop stops early: a query that calls a function which
 * writes keeps what it wrote, as it does outside of a cursor.
 */
async function* inTransaction(
  driver: AsyncDriver,
  sql: string,
  params: readonly unknown[],
): AsyncIterableIterator<Batch> {
  await driver.execute("BEGIN", []);
  let failed = false;
  try {
    yield* readCursor(driver, sql, params);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) await driver.execute("ROLLBACK", []).catch(() => undefined);
    else await driver.execute("COMMIT", []);
  }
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
  private closed = false;
  /** How many streams hold a connection. */
  private streams = 0;
  private readonly draining = new Set<Promise<void>>();

  /** @param open Opens a new postgres.js pool. */
  constructor(private readonly open: () => PostgresClient) {}

  /** Run one statement on whichever connection is free. */
  async run(sql: string, params: readonly unknown[]): Promise<DriverResult> {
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
   * A cursor only lives in a transaction, so it holds a connection until the loop
   * ends, and the loop usually needs another one for what it does with each row. If
   * streams could take them all, each loop would wait for the others forever, so
   * they leave one free: past that point the rows come all at once.
   *
   * @param sql The query.
   * @param params Its parameters.
   * @param check Whether to run `SELECT 1` on the connection first.
   * @returns Its batches.
   */
  async *stream(
    sql: string,
    params: readonly unknown[],
    check: boolean,
  ): AsyncIterableIterator<Batch> {
    if (!READS.test(sql) || this.streams >= this.size() - 1) {
      yield (await this.run(sql, params)).rows;
      return;
    }
    this.streams += 1;
    try {
      const pinned: ReservedAsyncDriver = await this.pin(check);
      try {
        yield* inTransaction(pinned, sql, params);
      } finally {
        await pinned.release();
      }
    } finally {
      this.streams -= 1;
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
   * Nothing has run on it yet, so losing it here is not the caller's problem:
   * another one is taken from the pool that replaced it, once.
   *
   * @param check Whether to run `SELECT 1` on it first.
   * @returns The pinned connection.
   */
  async pin(check: boolean): Promise<ReservedAsyncDriver> {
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
   * and streams.
   *
   * Waiting is done here because postgres.js 3 does not: asked to end while a
   * connection is reserved, it never finishes, not even after the connection is
   * given back. A pool that lost a connection meanwhile was retired, and is closed
   * by {@link PostgresPool.leave}.
   */
  async close(): Promise<void> {
    this.closed = true;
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
   * Count one more user of the pool in use, opening it when there is none.
   *
   * @throws Error `CONNECTION_ENDED`, postgres.js's own code, after
   *   {@link PostgresPool.close}.
   */
  private enter(): Generation {
    if (this.closed) {
      throw Object.assign(new Error("CONNECTION_ENDED: the engine is closed"), {
        code: "CONNECTION_ENDED",
      });
    }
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
  let loading: Promise<PostgresPool> | null = null;
  let opened: PostgresPool | null = null;
  const load = async (): Promise<PostgresPool> => {
    const loaded = (await import(/* @vite-ignore */ moduleName)) as {
      default?: PostgresFactory;
    };
    const connect = loaded.default ?? (loaded as unknown as PostgresFactory);
    const custom = options?.driverOptions;
    const customTypes = custom?.types as Record<string, CustomType> | undefined;
    const claimed: ReadonlySet<unknown> = new Set(
      Object.values(customTypes ?? {}).flatMap((type) => type.from ?? []),
    );
    opened = new PostgresPool(() => {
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
    });
    return opened;
  };
  const ready = (): Promise<PostgresPool> => {
    loading ??= load();
    return loading;
  };
  return {
    async execute(sql: string, params: readonly unknown[]): Promise<DriverResult> {
      return (await ready()).run(sql, params);
    },
    async *iterate(sql: string, params: readonly unknown[]) {
      const pool: PostgresPool = await ready();
      yield* rowsIn(pool.stream(sql, params, options?.pool?.prePing === true));
    },
    async reserve(): Promise<ReservedAsyncDriver> {
      return (await ready()).pin(options?.pool?.prePing === true);
    },
    async close(): Promise<void> {
      await opened?.close();
    },
  };
}
