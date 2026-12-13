/**
 * Shared Defense-in-Depth Tables and Worker Guards
 *
 * Single source of truth for protection lists and module-request normalization
 * shared across DefenseInDepthBox, WorkerDefenseInDepth, python3/worker.ts,
 * and sqlite3/worker.ts.
 *
 * Keep this module free of Node-only imports so browser bundles can import it
 * directly without shims.
 */

import type { SecurityViolationType } from "./types.js";

/**
 * Additional loader, cache, and hook properties on node:module's Module class
 * protected alongside Module._load and Module._resolveFilename.
 */
export const ADDITIONAL_MODULE_SURFACE_PROPS: readonly string[] = [
  "createRequire",
  "register",
  "registerHooks",
  "syncBuiltinESMExports",
  "runMain",
  "findSourceMap",
  "stripTypeScriptTypes",
  "_cache",
  "_extensions",
  "_pathCache",
  "globalPaths",
];

/**
 * Deprecated V8 process-global static RegExp properties that otherwise leak
 * host or cross-tenant regex matches into untrusted contexts.
 */
export const LEGACY_REGEXP_STATIC_PROPS: readonly string[] = [
  "input",
  "$_",
  "lastMatch",
  "$&",
  "lastParen",
  "$+",
  "leftContext",
  "$`",
  "rightContext",
  "$'",
  "$1",
  "$2",
  "$3",
  "$4",
  "$5",
  "$6",
  "$7",
  "$8",
  "$9",
];

/**
 * Lazy host globals on globalThis protected via descriptor wrapping so their
 * getters are never eagerly initialized during activation.
 */
export const LAZY_HOST_GLOBAL_SPECS: ReadonlyArray<
  readonly [string, SecurityViolationType]
> = [
  ["localStorage", "storage_global"],
  ["sessionStorage", "storage_global"],
  ["navigator", "process_report"],
];

/**
 * Lazy or primitive process properties protected via descriptor wrapping so
 * getters like getStdin are never eagerly invoked during activation.
 */
export const LAZY_PROCESS_PROPERTY_SPECS: ReadonlyArray<
  readonly [string, SecurityViolationType]
> = [
  ["stdin", "process_binding"],
  ["finalization", "process_exception_handler"],
  ["debugPort", "process_report"],
];

/**
 * Well-known globalThis symbol storing Node's undici HTTP dispatcher.
 */
export const UNDICI_GLOBAL_DISPATCHER_SYMBOL: symbol = Symbol.for(
  "undici.globalDispatcher.1",
);

/**
 * Core built-in prototypes guarded against setPrototypeOf, defineProperty,
 * freeze/seal/preventExtensions, and Object.prototype.__proto__ setter abuse.
 */
export function getCoreProtectedPrototypes(): readonly object[] {
  return [
    Object.prototype,
    Function.prototype,
    Array.prototype,
    Error.prototype,
    Promise.prototype,
    Map.prototype,
    Set.prototype,
    // biome-ignore lint/style/noRestrictedGlobals: security protection intentionally targets the intrinsic
    RegExp.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    Symbol.prototype,
    Date.prototype,
    ArrayBuffer.prototype,
  ];
}

/**
 * Core built-in constructors guarded against Symbol.hasInstance/species
 * redefinition and freeze/seal/preventExtensions DoS.
 */
export function getCoreProtectedConstructors(): readonly object[] {
  return [
    Array,
    Map,
    Set,
    Promise,
    // biome-ignore lint/style/noRestrictedGlobals: security protection intentionally targets the intrinsic
    RegExp,
    String,
    Number,
    Boolean,
    Symbol,
    Date,
    globalThis.Function,
    globalThis.Error,
  ];
}

/**
 * Dangerous Node.js builtin modules blocked by worker pre-defense Module._load
 * and Module._resolveFilename guards (before WorkerDefenseInDepth activates).
 */
const WORKER_BLOCKED_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  "async_hooks",
  "child_process",
  "cluster",
  "dgram",
  "diagnostics_channel",
  "dns",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "perf_hooks",
  "readline",
  "repl",
  "tls",
  "trace_events",
  "v8",
  "vm",
  "worker_threads",
]);

/**
 * Normalize a CJS module specifier (trim C0/space, strip tabs/newlines,
 * lowercase, strip node: prefix and query/fragment, check subpath base) and
 * test whether it targets a blocked worker builtin module.
 */
export function isBlockedWorkerModuleRequest(request: unknown): boolean {
  if (typeof request !== "string") return false;
  const cleaned = request
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
    .replace(/[\t\r\n]/g, "")
    .toLowerCase();
  const withoutPrefix = cleaned.startsWith("node:")
    ? cleaned.slice(5)
    : cleaned;
  const withoutQuery = withoutPrefix.split(/[?#]/, 1)[0] ?? "";
  const base = withoutQuery.split("/", 1)[0] ?? "";
  return (
    WORKER_BLOCKED_BUILTIN_MODULES.has(withoutQuery) ||
    WORKER_BLOCKED_BUILTIN_MODULES.has(base)
  );
}
