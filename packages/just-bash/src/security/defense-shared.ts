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
 * Discover all globalThis symbols storing Node's undici HTTP dispatcher
 * (e.g. `Symbol.for("undici.globalDispatcher.1")` on Node 20/22 and
 * `Symbol.for("undici.globalDispatcher.2")` on Node 24+).
 */
export function getUndiciGlobalDispatcherSymbols(): symbol[] {
  const syms: symbol[] = [];
  for (const sym of Object.getOwnPropertySymbols(globalThis)) {
    const key = Symbol.keyFor(sym) ?? sym.description;
    if (key?.startsWith("undici.globalDispatcher.")) {
      syms.push(sym);
    }
  }
  return syms;
}

/**
 * Core built-in prototypes guarded against setPrototypeOf, defineProperty,
 * freeze/seal/preventExtensions, and Object.prototype.__proto__ setter abuse.
 */
export function getCoreProtectedPrototypes(): readonly object[] {
  const protos: object[] = [
    Object.prototype,
    Function.prototype,
    Array.prototype,
    Error.prototype,
    TypeError.prototype,
    RangeError.prototype,
    SyntaxError.prototype,
    ReferenceError.prototype,
    URIError.prototype,
    EvalError.prototype,
    AggregateError.prototype,
    Promise.prototype,
    Map.prototype,
    Set.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
    // biome-ignore lint/style/noRestrictedGlobals: security protection intentionally targets the intrinsic
    RegExp.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    Symbol.prototype,
    BigInt.prototype,
    Date.prototype,
    ArrayBuffer.prototype,
    DataView.prototype,
    Uint8Array.prototype,
    Int8Array.prototype,
    Uint16Array.prototype,
    Int16Array.prototype,
    Uint32Array.prototype,
    Int32Array.prototype,
    Float32Array.prototype,
    Float64Array.prototype,
    Uint8ClampedArray.prototype,
    BigInt64Array.prototype,
    BigUint64Array.prototype,
  ];

  // %TypedArray%.prototype
  const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  if (typedArrayProto && typeof typedArrayProto === "object") {
    protos.push(typedArrayProto);
  }

  // %IteratorPrototype% (Node 22+ ES2025 Iterator Helpers)
  const arrayIterProto = Object.getPrototypeOf([][Symbol.iterator]());
  const iterProto = arrayIterProto
    ? Object.getPrototypeOf(arrayIterProto)
    : null;
  if (iterProto && typeof iterProto === "object") {
    protos.push(iterProto);
  }

  // %AsyncIteratorPrototype%
  const asyncGenProto = Object.getPrototypeOf((async function* () {})());
  const asyncGenSuper = asyncGenProto
    ? Object.getPrototypeOf(asyncGenProto)
    : null;
  const asyncIterProto = asyncGenSuper
    ? Object.getPrototypeOf(asyncGenSuper)
    : null;
  if (asyncIterProto && typeof asyncIterProto === "object") {
    protos.push(asyncIterProto);
  }

  if (typeof Buffer === "function" && Buffer.prototype) {
    protos.push(Buffer.prototype);
  }

  for (const ctorName of [
    "URL",
    "URLSearchParams",
    "Headers",
    "AbortSignal",
    "AbortController",
    "EventTarget",
    "TextEncoder",
    "TextDecoder",
    "ReadableStream",
    "WritableStream",
    "TransformStream",
  ] as const) {
    const ctor = (globalThis as Record<string, unknown>)[ctorName];
    if (
      typeof ctor === "function" &&
      "prototype" in ctor &&
      ctor.prototype &&
      typeof ctor.prototype === "object"
    ) {
      protos.push(ctor.prototype);
    }
  }

  return protos;
}

/**
 * Core built-in constructors guarded against Symbol.hasInstance/species
 * redefinition and freeze/seal/preventExtensions DoS.
 */
export function getCoreProtectedConstructors(): readonly object[] {
  const ctors: object[] = [
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    // biome-ignore lint/style/noRestrictedGlobals: security protection intentionally targets the intrinsic
    RegExp,
    String,
    Number,
    Boolean,
    Symbol,
    BigInt,
    Date,
    DataView,
    Uint8Array,
    TypeError,
    RangeError,
    SyntaxError,
    ReferenceError,
    URIError,
    EvalError,
    AggregateError,
    globalThis.Function,
    globalThis.Error,
  ];

  const typedArrayCtor = Object.getPrototypeOf(Uint8Array);
  if (typeof typedArrayCtor === "function") {
    ctors.push(typedArrayCtor);
  }

  for (const ctorName of [
    "Headers",
    "AbortSignal",
    "AbortController",
    "EventTarget",
    "TextEncoder",
    "TextDecoder",
    "ReadableStream",
    "WritableStream",
    "TransformStream",
  ] as const) {
    const ctor = (globalThis as Record<string, unknown>)[ctorName];
    if (typeof ctor === "function") {
      ctors.push(ctor);
    }
  }

  return ctors;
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
