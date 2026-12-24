/**
 * tempest-db-js — database URL parsing & dialect detection.
 *
 * Mirrors SQLAlchemy's `make_url`: a single connection string identifies the
 * dialect (and optional driver), so switching databases is just swapping the
 * URL — `sqlite://./app.db` ↔ `postgresql://user:pass@host/db`.
 *
 * The driver suffix (`postgresql+pg`, `sqlite+better-sqlite3`, or SQLAlchemy's
 * async flavors like `postgresql+asyncpg`) is parsed out and ignored for dialect
 * detection, so URLs copied from a Python service still work here.
 */

/** A database dialect tempest-db-js can target. */
export type Dialect = "sqlite" | "postgresql" | "mysql";

/** A parsed database URL, dialect-neutral. */
export interface ParsedDatabaseUrl {
  /** The detected dialect. */
  readonly dialect: Dialect;
  /** Driver after the `+` in the scheme (e.g. `better-sqlite3`), or `null`. */
  readonly driver: string | null;
  /** Host (PostgreSQL/MySQL), or `null` for SQLite. */
  readonly host: string | null;
  /** Port, or `null`. */
  readonly port: number | null;
  /** Username, or `null`. */
  readonly user: string | null;
  /** Password, or `null`. */
  readonly password: string | null;
  /** Database name (PostgreSQL) or file path (SQLite). `:memory:` for in-memory. */
  readonly database: string | null;
  /** Extra query-string options (`?sslmode=require`, or `?mode=ro` on SQLite). */
  readonly options: Readonly<Record<string, string>>;
  /** The original URL, untouched. */
  readonly raw: string;
}

/** What a password is replaced by. */
const HIDDEN = "***";

/** The scheme of a URL and the two slashes after it. */
const AUTHORITY_START: RegExp = /^[^:/?#@\s]*:?\/\//;

/** The name of an option that holds a secret. */
const SECRET_NAME = "[^=&?\\s]*(?:pass|pwd|secret|token)[^=&?\\s]*";

/** A secret in the query string of a URL, which ends at the next option. */
const URL_SECRET: RegExp = new RegExp(`([?&]${SECRET_NAME}=)[^&]*`, "gi");

/** A secret in a `host=… password=…` string, which ends at the next space. */
const DSN_SECRET: RegExp = new RegExp(`(\\b${SECRET_NAME}\\s*=\\s*)('[^']*'|\\S*)`, "gi");

/** Hide the password before the host, if there is one. A SQLite file has no host. */
function hideUserPassword(text: string): string {
  if (/^sqlite/i.test(text)) return text;
  const start: number = AUTHORITY_START.exec(text)?.[0].length ?? 0;
  const colon: number = text.indexOf(":", start);
  if (colon === -1) return text;
  const at: number = text.lastIndexOf("@");
  if (at > colon) return `${text.slice(0, colon + 1)}${HIDDEN}${text.slice(at)}`;
  if (start === 0) return text;
  const isPort: boolean = /^\d{0,5}(?:[/?#]|$)/.test(text.slice(colon + 1));
  return isPort ? text : `${text.slice(0, colon + 1)}${HIDDEN}`;
}

/**
 * Hide the passwords of a connection string, so it can be printed.
 *
 * It cannot rely on a parser: the string that ends up in an error is the one that
 * did not parse, often because of a character of the password itself. When in doubt
 * it hides too much.
 *
 * @param text A URL, or whatever was given in the place of one.
 * @returns The same text with `***` for each password.
 */
function hidePasswords(text: string): string {
  return AUTHORITY_START.test(text)
    ? hideUserPassword(text.replace(URL_SECRET, `$1${HIDDEN}`))
    : hideUserPassword(text).replace(DSN_SECRET, `$1${HIDDEN}`);
}

/**
 * Raised when a URL cannot be parsed or its dialect is unsupported.
 *
 * The message shows the URL without its password: it goes to a log.
 */
export class InvalidDatabaseUrl extends Error {
  constructor(url: string, reason: string) {
    super(`Invalid database URL ${JSON.stringify(hidePasswords(url))}: ${reason}`);
    this.name = "InvalidDatabaseUrl";
  }
}

/** Map a scheme's base name to a tempest-db-js dialect. */
const DIALECT_ALIASES: Readonly<Record<string, Dialect>> = {
  sqlite: "sqlite",
  sqlite3: "sqlite",
  postgresql: "postgresql",
  postgres: "postgresql",
  pg: "postgresql",
  mysql: "mysql",
  mariadb: "mysql",
};

/** Split `"postgresql+asyncpg"` into `["postgresql", "asyncpg"]`. */
function splitScheme(scheme: string): { base: string; driver: string | null } {
  const plus = scheme.indexOf("+");
  if (plus === -1) return { base: scheme.toLowerCase(), driver: null };
  return {
    base: scheme.slice(0, plus).toLowerCase(),
    driver: scheme.slice(plus + 1) || null,
  };
}

/** Decode a URL component, leaving it untouched if it is not encoded. */
function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The `mode` a SQLite file can be opened with: read-only, or the default. */
const SQLITE_MODES: ReadonlySet<string> = new Set(["ro", "rwc"]);

/**
 * Read the query string of a SQLite URL.
 *
 * An option that would have no effect is refused instead of ignored: whoever wrote
 * `?mode=rw` or `?cache=shared` counts on it.
 */
function parseSqliteOptions(raw: string, query: string): Record<string, string> {
  const options: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (key !== "mode" || !SQLITE_MODES.has(value)) {
      throw new InvalidDatabaseUrl(
        raw,
        `the option ${JSON.stringify(key)} is not supported with this value on SQLite; only mode=ro and mode=rwc are (write %3F for a "?" in the file name)`,
      );
    }
    options[key] = value;
  }
  return options;
}

/**
 * Parse a SQLite URL. Forms supported (SQLAlchemy-compatible):
 *   - `sqlite://:memory:` / `sqlite::memory:` → in-memory
 *   - `sqlite:///relative/path.db` → relative path
 *   - `sqlite:////absolute/path.db` → absolute path
 *   - `sqlite://./app.db` / `sqlite:app.db` → relative path (convenience)
 *
 * `?mode=ro` after any of them opens the file read-only.
 */
function parseSqlite(
  raw: string,
  driver: string | null,
  address: string,
): ParsedDatabaseUrl {
  const [rest = "", ...query] = address.split("?");
  let database: string;
  if (rest.endsWith(":memory:")) {
    database = ":memory:";
  } else if (rest.startsWith("///")) {
    // sqlite:///rel → "rel" ; sqlite:////abs → "/abs"
    database = rest.slice(3) || ":memory:";
  } else if (rest.startsWith("//")) {
    database = rest.slice(2) || ":memory:";
  } else {
    database = rest || ":memory:";
  }
  return {
    dialect: "sqlite",
    driver,
    host: null,
    port: null,
    user: null,
    password: null,
    database: decode(database),
    options: parseSqliteOptions(raw, query.join("?")),
    raw,
  };
}

/**
 * Parse a network-style URL (PostgreSQL or MySQL) via the WHATWG URL parser.
 * Both share the `scheme://user:pass@host:port/db?opts` shape, so one parser
 * serves both — only the resulting `dialect` differs.
 */
function parseNetworkUrl(
  raw: string,
  driver: string | null,
  rest: string,
  dialect: "postgresql" | "mysql",
): ParsedDatabaseUrl {
  // Rebuild with a clean scheme so the WHATWG URL parser accepts it.
  let parsed: URL;
  try {
    parsed = new URL(`${dialect}:${rest}`);
  } catch {
    throw new InvalidDatabaseUrl(raw, "could not parse host/credentials");
  }
  const database = decode(parsed.pathname.replace(/^\//, "")) || null;
  const options: Record<string, string> = {};
  for (const [key, value] of parsed.searchParams) options[key] = value;
  return {
    dialect,
    driver,
    host: parsed.hostname || null,
    port: parsed.port ? Number(parsed.port) : null,
    user: parsed.username ? decode(parsed.username) : null,
    password: parsed.password ? decode(parsed.password) : null,
    database,
    options,
    raw,
  };
}

/**
 * Parse a database URL into its dialect and connection parts.
 *
 * @param url A connection string, e.g. `"postgresql://app:app@localhost/app"`
 *   or `"sqlite:///app.db"`. An async driver suffix (`+asyncpg`, `+aiosqlite`)
 *   is accepted and ignored for dialect detection.
 * @returns The parsed, dialect-neutral connection descriptor.
 * @throws InvalidDatabaseUrl When the URL has no scheme, an unknown dialect, or an
 *   option SQLite would ignore.
 */
export function parseDatabaseUrl(url: string): ParsedDatabaseUrl {
  const schemeEnd = url.indexOf(":");
  if (schemeEnd === -1) {
    throw new InvalidDatabaseUrl(
      url,
      "missing scheme (expected e.g. sqlite:// or postgresql://)",
    );
  }
  const { base, driver } = splitScheme(url.slice(0, schemeEnd));
  const dialect = DIALECT_ALIASES[base];
  if (!dialect) {
    throw new InvalidDatabaseUrl(
      url,
      `unknown dialect ${JSON.stringify(hidePasswords(base))}`,
    );
  }
  const rest = url.slice(schemeEnd + 1);
  if (dialect === "sqlite") return parseSqlite(url, driver, rest);
  return parseNetworkUrl(url, driver, rest, dialect);
}

/** Detect just the dialect of a URL, ignoring the rest. */
export function detectDialect(url: string): Dialect {
  return parseDatabaseUrl(url).dialect;
}
