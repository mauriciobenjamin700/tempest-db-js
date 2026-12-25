/**
 * tempest-db-js — importing a file of the user's project, TypeScript included.
 *
 * Node runs TypeScript by itself from 22.18 on, and not all of it: an `enum` or an
 * import of `./models.js` that means `models.ts` still fails. A project that is written
 * that way already has something that runs it, and most have `tsx`, so that is used when
 * Node alone does not manage.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, relative } from "node:path";
import { pathToFileURL } from "node:url";

/** The exports of a module. */
export type ModuleExports = Readonly<Record<string, unknown>>;

/** The part of `tsx/esm/api` used here. */
interface TsxApi {
  tsImport(url: string, parent: string): Promise<ModuleExports>;
}

/** What Node says of TypeScript it cannot run, or of a file it does not find by its name. */
const NOT_BY_NODE: ReadonlySet<string> = new Set([
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
  "ERR_INVALID_TYPESCRIPT_SYNTAX",
]);

/** What Node says of an ES module it took for CommonJS, because of `package.json`. */
const TAKEN_FOR_COMMONJS =
  /^(?:Cannot use import statement outside a module|Unexpected token 'export')$/;

/** Load `tsx` from the project of a file, or answer `null` when it is not there. */
async function findTsx(url: string): Promise<TsxApi | null> {
  try {
    const entry: string = createRequire(url).resolve("tsx/esm/api");
    const esm: string = entry.replace(/\.cjs$/, ".mjs");
    const api: string = pathToFileURL(esm).href;
    return (await import(/* webpackIgnore: true */ /* @vite-ignore */ api)) as TsxApi;
  } catch {
    return null;
  }
}

/** Say what to do about an import Node refused, when it is about TypeScript. */
function hintFor(error: NodeJS.ErrnoException): string | null {
  const install =
    "install tsx (npm install -D tsx), which this command uses when it is there";
  if (error.code === "ERR_MODULE_NOT_FOUND") {
    const [, missing] = /Cannot find module '([^']+\.[cm]?js)'/.exec(error.message) ?? [];
    const source: string | undefined = missing?.replace(/js$/, "ts");
    if (!missing || !source || !existsSync(source)) return null;
    return `${basename(missing)} does not exist and ${basename(source)} does; import it by the name it has, or ${install}`;
  }
  if (TAKEN_FOR_COMMONJS.test(error.message)) {
    return 'the package.json next to it does not say `"type": "module"`, so Node takes it for CommonJS; run `npm pkg set type=module`';
  }
  return error.code?.includes("TYPESCRIPT") ||
    /Unknown file extension "\.[cm]?ts"/.test(error.message)
    ? `Node ${process.versions.node} does not run this TypeScript; ${install}${error.code === "ERR_UNKNOWN_FILE_EXTENSION" ? ", or use Node 22.18 or later" : ""}`
    : null;
}

/**
 * Import a file.
 *
 * @param path The absolute path.
 * @returns What it exports.
 * @throws Error When neither Node nor the project's `tsx` can import it.
 */
export async function importFile(path: string): Promise<ModuleExports> {
  const url: string = pathToFileURL(path).href;
  try {
    return (await import(
      /* webpackIgnore: true */ /* @vite-ignore */ url
    )) as ModuleExports;
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException;
    if (!NOT_BY_NODE.has(error.code ?? "") && !TAKEN_FOR_COMMONJS.test(error.message)) {
      throw error;
    }
    const tsx: TsxApi | null = await findTsx(url);
    if (tsx) return tsx.tsImport(url, url);
    const hint: string | null = hintFor(error);
    if (!hint) throw error;
    throw new Error(`cannot import ${relative(process.cwd(), path)}: ${hint}`, { cause });
  }
}

/**
 * The value a module exports as its default, whatever built it.
 *
 * TypeScript compiled to CommonJS keeps it in a property of the exports, and Node shows
 * those exports as the default.
 *
 * @param exports What the module exports.
 */
export function defaultExport(exports: ModuleExports): unknown {
  const outer: unknown = exports.default;
  return typeof outer === "object" && outer !== null && "default" in outer
    ? outer.default
    : outer;
}
