/**
 * Node.js-only runtime hooks for:
 * - Blocking dynamic ESM `import("data:...")` and `import("blob:...")` (`blockDataImports`)
 * - Gating dangerous Node.js built-in modules (`blockBuiltins`) across ESM,
 *   CJS, `process.getBuiltinModule`, `worker_threads.Worker({ eval: true })`,
 *   and native addons (`process.dlopen`).
 *
 * Replaced with `node-hooks.browser.ts` in browser builds via esbuild alias.
 */

import * as nodeModule from "node:module";
import {
  EMPTY_IMPORTER_INFO,
  extractImporterInfo,
  type ImporterInfo,
  isAllowedByBuiltinPackage,
  isBuiltinMatched,
  normalizeRuntimeBuiltinSpecifier,
  type ResolvedBuiltinsConfig,
} from "./builtins-config.js";
import { captureAuthenticCallerLocations } from "./callers.js";
import {
  createNullProtoAccessorDescriptor,
  createNullProtoDataDescriptor,
  createNullProtoProxyHandler,
  defineIndexProperty,
  EMPTY_ARGS,
  isObjectLike,
  NativeArray,
  NativeSet,
  NativeURL,
  nativeArrayIsArray,
  nativeDefineProperty,
  nativeGetOwnPropertyDescriptor,
  nativeGetPrototypeOf,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeObjectHasOwn,
  nativeObjectProto,
  nativeProxy,
  nativeReflectApply,
  nativeReflectConstruct,
  nativeReflectGet,
  nativeReflectOwnKeys,
  nativeString,
  nativeStringCharCodeAt,
  nativeStringFromCharCode,
  nativeStringIndexOf,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeUrlHrefGet,
  readOwnValue,
  type StackBoundaryFn,
  safeSetAdd,
  safeSetHas,
} from "./primordials.js";
import {
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";

export interface InstalledNodeHooksState {
  readonly dataImportsActive: boolean;
  readonly builtinsActive: boolean;
  readonly nativeAddonsActive: boolean;
  readonly workerEvalActive: boolean;
}

interface RegisterHooksResolveContext {
  readonly parentURL?: string;
}

interface RegisterHooksResolveResult {
  readonly url?: string;
}

type RegisterHooksResolveFn = (
  specifier: string,
  context: RegisterHooksResolveContext,
  nextResolve: (
    specifier: string,
    context?: RegisterHooksResolveContext,
  ) => RegisterHooksResolveResult,
) => RegisterHooksResolveResult;

type RegisterHooksLoadFn = (
  url: string,
  context: unknown,
  nextLoad: (url: string, context?: unknown) => unknown,
) => unknown;

type RegisterHooksFn = (hooks: {
  resolve?: RegisterHooksResolveFn;
  load?: RegisterHooksLoadFn;
}) => unknown;

type RegisterFn = (...args: unknown[]) => unknown;

type ModuleLoadFn = (
  request: unknown,
  parent: unknown,
  isMain: unknown,
) => unknown;

type GetBuiltinModuleFn = (id: unknown) => unknown;
type ProcessBindingFn = (name: unknown) => unknown;
type DlopenFn = (...args: unknown[]) => unknown;

// Capture Node process & module intrinsics ONCE at module load.
const nativeProcess:
  | (object & {
      getBuiltinModule?: GetBuiltinModuleFn;
      binding?: ProcessBindingFn;
      _linkedBinding?: ProcessBindingFn;
      dlopen?: DlopenFn;
    })
  | undefined =
  typeof process !== "undefined" && isObjectLike(process)
    ? (process as unknown as object & {
        getBuiltinModule?: GetBuiltinModuleFn;
        binding?: ProcessBindingFn;
        _linkedBinding?: ProcessBindingFn;
        dlopen?: DlopenFn;
      })
    : undefined;

const nativeGetBuiltinModule: GetBuiltinModuleFn | undefined =
  nativeProcess && typeof nativeProcess.getBuiltinModule === "function"
    ? nativeProcess.getBuiltinModule
    : undefined;

const nativeProcessBinding: ProcessBindingFn | undefined =
  nativeProcess && typeof nativeProcess.binding === "function"
    ? nativeProcess.binding
    : undefined;

const nativeProcessLinkedBinding: ProcessBindingFn | undefined =
  nativeProcess && typeof nativeProcess._linkedBinding === "function"
    ? nativeProcess._linkedBinding
    : undefined;

const nativeDlopen: DlopenFn | undefined =
  nativeProcess && typeof nativeProcess.dlopen === "function"
    ? nativeProcess.dlopen
    : undefined;

interface RawNodeModuleShape {
  readonly default?: RawNodeModuleShape;
  readonly register?: RegisterFn;
  readonly registerHooks?: RegisterHooksFn;
  readonly syncBuiltinESMExports?: () => void;
  readonly Module?: { _load?: ModuleLoadFn } & RawNodeModuleShape;
  readonly _load?: ModuleLoadFn;
}

const rawModuleNs = nodeModule as unknown as RawNodeModuleShape;

// Under webpack ESM->CJS interop (`__webpack_require__.t(require("node:module"), 2)`),
// `require("node:module")` is a function (`Module`), so static properties like
// `registerHooks` live on `.default` rather than the fake namespace object.
const resolvedModuleNs: RawNodeModuleShape = (() => {
  if (
    typeof rawModuleNs.registerHooks === "function" ||
    typeof rawModuleNs.register === "function" ||
    isObjectLike(rawModuleNs.Module)
  ) {
    return rawModuleNs;
  }
  if (isObjectLike(rawModuleNs.default)) {
    return rawModuleNs.default;
  }
  if (nativeGetBuiltinModule && nativeProcess) {
    try {
      const viaBuiltin = nativeReflectApply(
        nativeGetBuiltinModule,
        nativeProcess,
        ["node:module"],
      );
      if (isObjectLike(viaBuiltin)) {
        return viaBuiltin as RawNodeModuleShape;
      }
    } catch {
      // Fall back to rawModuleNs
    }
  }
  return rawModuleNs;
})();

const nativeRegister: RegisterFn | undefined =
  typeof resolvedModuleNs.register === "function"
    ? resolvedModuleNs.register
    : undefined;

const nativeRegisterHooks: RegisterHooksFn | undefined =
  typeof resolvedModuleNs.registerHooks === "function"
    ? resolvedModuleNs.registerHooks
    : undefined;

const nativeSyncBuiltinESMExports: (() => void) | undefined =
  typeof resolvedModuleNs.syncBuiltinESMExports === "function"
    ? resolvedModuleNs.syncBuiltinESMExports
    : undefined;

const nativeModuleClass:
  | ({
      _load?: ModuleLoadFn;
      register?: RegisterFn;
      registerHooks?: RegisterHooksFn;
    } & object)
  | undefined = isObjectLike(resolvedModuleNs.Module)
  ? resolvedModuleNs.Module
  : typeof resolvedModuleNs._load === "function"
    ? (resolvedModuleNs as unknown as {
        _load?: ModuleLoadFn;
        register?: RegisterFn;
        registerHooks?: RegisterHooksFn;
      } & object)
    : undefined;

const nativeModuleLoad: ModuleLoadFn | undefined =
  nativeModuleClass && typeof nativeModuleClass._load === "function"
    ? nativeModuleClass._load
    : undefined;

export interface InstallNodeHooksContext {
  readonly blockDataImports: boolean;
  readonly builtins: ResolvedBuiltinsConfig;
  readonly excludeViolationTypes: ReadonlySet<NoEvalViolationType>;
  readonly shouldBlock: (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ) => boolean;
  readonly shouldAudit: (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ) => boolean;
  readonly recordViolation: (
    type: NoEvalViolationType,
    path: string,
    message: string,
    meta?: {
      readonly boundaryFn?: StackBoundaryFn;
      readonly callerOverride?: string;
      readonly mode?: "block" | "audit";
    },
  ) => NoEvalViolation;
  readonly recordFailure: (path: string) => void;
  readonly createBlockingFunctionProxy: <
    T extends (...args: unknown[]) => unknown,
  >(
    targetFn: T,
    path: string,
    type: NoEvalViolationType,
    prototypeOverride?: object,
  ) => T;
  readonly installGuardedAccessor: (
    target: object,
    prop: PropertyKey,
    proxyValue: unknown,
    path: string,
    allowSubclassReceiver?: boolean,
  ) => boolean;
  readonly patchPrototypeConstructor: (
    prototype: object,
    proxyValue: unknown,
    path: string,
  ) => boolean;
}

export function canEnforceNodeDataImports(): boolean {
  return nativeRegisterHooks !== undefined;
}

export function canEnforceNodeBuiltins(): boolean {
  return nativeRegisterHooks !== undefined;
}

export function canEnforceNodeWorkerGuard(): boolean {
  return true;
}

function createHooksState(
  dataImportsActive: boolean,
  builtinsActive: boolean,
  nativeAddonsActive: boolean,
  workerEvalActive: boolean,
): InstalledNodeHooksState {
  const obj = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    obj,
    "dataImportsActive",
    createNullProtoDataDescriptor(dataImportsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "builtinsActive",
    createNullProtoDataDescriptor(builtinsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "nativeAddonsActive",
    createNullProtoDataDescriptor(nativeAddonsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "workerEvalActive",
    createNullProtoDataDescriptor(workerEvalActive, false, true, false),
  );
  return nativeObjectFreeze(obj) as unknown as InstalledNodeHooksState;
}

/**
 * WHATWG URL-compliant `data:` / `blob:` scheme detector:
 * - Strips all leading C0 control/space characters (`code <= 0x20`)
 * - Skips all embedded ASCII TAB (`0x09`), LF (`0x0A`), and CR (`0x0D`)
 * - Fast-paths ordinary specifiers in a single char-code check (zero allocations)
 */
function detectDataOrBlobScheme(raw: string): "data:" | "blob:" | undefined {
  const len = raw.length;
  let i = 0;
  while (
    i < len &&
    nativeReflectApply(nativeStringCharCodeAt, raw, [i]) <= 0x20
  ) {
    i += 1;
  }
  if (i >= len) {
    return undefined;
  }
  const first = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
  const firstLower = first >= 0x41 && first <= 0x5a ? first + 0x20 : first;
  if (firstLower !== 0x64 && firstLower !== 0x62) {
    return undefined;
  }
  let prefix = nativeStringFromCharCode(firstLower);
  i += 1;
  while (i < len && prefix.length < 5) {
    const code = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
    i += 1;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    const lowerCode = code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
    prefix += nativeStringFromCharCode(lowerCode);
  }
  if (prefix === "data:") return "data:";
  if (prefix === "blob:") return "blob:";
  return undefined;
}

/**
 * WHATWG URL-compliant `node:` URL extractor.
 *
 * Strips leading C0 control/space bytes (`<= 0x20`), skips embedded `\t`,
 * `\n`, `\r`, matches ASCII case-insensitive `"node:"`, and returns the
 * normalized built-in module name (or `undefined` for non-`node:` URLs).
 */
function extractNormalizedNodeBuiltinUrl(raw: string): string | undefined {
  const len = raw.length;
  let i = 0;
  while (i < len) {
    const code = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
    if (code <= 0x20) {
      i += 1;
    } else {
      break;
    }
  }
  if (i >= len) {
    return undefined;
  }
  // Fast path: first non-C0 char must be 'n' or 'N'.
  const first = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
  if (first !== 0x6e && first !== 0x4e) {
    return undefined;
  }
  let matched = 0;
  // Expected: 'n'(0x6e), 'o'(0x6f), 'd'(0x64), 'e'(0x65), ':'(0x3a)
  while (i < len && matched < 5) {
    const code = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
    i += 1;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    const lower = code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
    if (
      (matched === 0 && lower === 0x6e) ||
      (matched === 1 && lower === 0x6f) ||
      (matched === 2 && lower === 0x64) ||
      (matched === 3 && lower === 0x65) ||
      (matched === 4 && lower === 0x3a)
    ) {
      matched += 1;
    } else {
      return undefined;
    }
  }
  if (matched !== 5) {
    return undefined;
  }
  // Collect remainder stripping WHATWG-ignored embedded TAB/LF/CR and trailing C0/space
  let end = len;
  while (end > i) {
    const code = nativeReflectApply(nativeStringCharCodeAt, raw, [end - 1]);
    if (code <= 0x20) {
      end -= 1;
    } else {
      break;
    }
  }
  let rest = "";
  for (let j = i; j < end; j++) {
    const code = nativeReflectApply(nativeStringCharCodeAt, raw, [j]);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    rest += nativeReflectApply(nativeStringSlice, raw, [j, j + 1]);
  }
  return normalizeRuntimeBuiltinSpecifier(rest);
}

function mapProcessBindingToBuiltin(name: string): string | undefined {
  if (name === "contextify") return "vm";
  if (name === "spawn_sync" || name === "process_wrap") return "child_process";
  if (name === "inspector") return "inspector";
  return undefined;
}

/**
 * Snapshot a `worker_threads.Worker` `filename` argument WITHOUT coercing
 * arbitrary plain objects (so `{ href: "/tmp/w.js" }` is passed through
 * untouched and Node natively throws `ERR_INVALID_ARG_TYPE`), while also
 * catching duck-typed URL-like objects (`{ href, origin, protocol }`) that
 * Node's `isURL()` / `Worker` accepts.
 */
function snapshotWorkerFilenameArg(raw: unknown): {
  readonly text: string | undefined;
  readonly forwardArg: unknown;
} {
  if (typeof raw === "string") {
    return { text: raw, forwardArg: raw };
  }
  if (isObjectLike(raw)) {
    if (nativeUrlHrefGet !== undefined) {
      try {
        const href = nativeReflectApply(nativeUrlHrefGet, raw, EMPTY_ARGS);
        if (typeof href === "string") {
          return {
            text: href,
            forwardArg: NativeURL !== undefined ? new NativeURL(href) : href,
          };
        }
      } catch {
        // Not a genuine URL instance; fall through to duck-typed URL check.
      }
    }
    const rawHref = nativeReflectGet(raw, "href");
    const rawOrigin = nativeReflectGet(raw, "origin");
    const rawProtocol = nativeReflectGet(raw, "protocol");
    if (
      typeof rawHref === "string" &&
      rawOrigin !== undefined &&
      rawProtocol !== undefined
    ) {
      let forwardUrl: unknown;
      if (NativeURL !== undefined) {
        try {
          forwardUrl = new NativeURL(rawHref);
        } catch {
          forwardUrl = nativeObjectFreeze(nativeObjectCreate(null));
        }
      } else {
        forwardUrl = rawHref;
      }
      return { text: rawHref, forwardArg: forwardUrl };
    }
    // Non-URL object: forward a frozen null-prototype object so Node still
    // throws `ERR_INVALID_ARG_TYPE` without re-reading attacker getters/Proxies
    // (closing `{ get href() { return ++i === 1 ? undefined : "data:..."; } }`).
    return {
      text: undefined,
      forwardArg: nativeObjectFreeze(nativeObjectCreate(null)),
    };
  }
  return { text: undefined, forwardArg: raw };
}

function snapshotSpecifierArg(raw: unknown): {
  readonly text: string | undefined;
  readonly forwardArg: unknown;
} {
  if (typeof raw === "string") {
    return { text: raw, forwardArg: raw };
  }
  if (isObjectLike(raw)) {
    if (nativeUrlHrefGet !== undefined) {
      try {
        const href = nativeReflectApply(nativeUrlHrefGet, raw, EMPTY_ARGS);
        if (typeof href === "string") {
          return {
            text: href,
            forwardArg: NativeURL !== undefined ? new NativeURL(href) : href,
          };
        }
      } catch {
        // Not a native URL instance; fall through
      }
    }
    try {
      const rawHref = nativeReflectGet(raw, "href");
      if (typeof rawHref === "string") {
        return { text: rawHref, forwardArg: rawHref };
      }
    } catch {
      // Fall through to string coercion
    }
    const coerced = nativeString(raw);
    return { text: coerced, forwardArg: coerced };
  }
  return { text: undefined, forwardArg: raw };
}

function resolveAuthenticImporter(
  boundaryFn: StackBoundaryFn,
  fallbackParent: string | undefined,
  allowStaticFallback: boolean,
): ImporterInfo {
  const locations = captureAuthenticCallerLocations(boundaryFn);
  if (locations.length === 0) {
    return EMPTY_IMPORTER_INFO;
  }
  let sawCjsLoader = false;
  for (let i = 0; i < locations.length; i++) {
    const loc = locations[i];
    if (
      loc !== undefined &&
      nativeReflectApply(nativeStringStartsWith, loc, ["node:"])
    ) {
      if (
        nativeReflectApply(nativeStringStartsWith, loc, [
          "node:internal/modules/cjs/loader",
        ])
      ) {
        sawCjsLoader = true;
      } else if (
        allowStaticFallback &&
        !sawCjsLoader &&
        typeof fallbackParent === "string" &&
        nativeReflectApply(nativeStringStartsWith, loc, [
          "node:internal/modules/esm/module_job",
        ])
      ) {
        // Node's ESM static module-graph linker (`ModuleJob.syncLink` on Node 24
        // or `ModuleJob._link` on Node 22): `context.parentURL` is Node's authentic
        // static importer URL (never user-spoofable via CJS or createRequire).
        return extractImporterInfo(fallbackParent);
      }
      continue;
    }
    if (loc === undefined) {
      return EMPTY_IMPORTER_INFO;
    }
    return extractImporterInfo(loc);
  }
  if (
    allowStaticFallback &&
    !sawCjsLoader &&
    typeof fallbackParent === "string"
  ) {
    return extractImporterInfo(fallbackParent);
  }
  return EMPTY_IMPORTER_INFO;
}

/**
 * Environment variable name check for `"NODE_OPTIONS"`. On Windows, environment
 * variable names are case-insensitive (`node_options`, `Node_Options`), whereas
 * on POSIX only exact `"NODE_OPTIONS"` is interpreted by Node.js.
 */
const isWindowsPlatform =
  nativeProcess !== undefined &&
  nativeReflectGet(nativeProcess, "platform") === "win32";

function isNodeOptionsEnvKey(key: PropertyKey): boolean {
  if (key === "NODE_OPTIONS") {
    return true;
  }
  if (!isWindowsPlatform || typeof key !== "string" || key.length !== 12) {
    return false;
  }
  const target = "node_options";
  for (let i = 0; i < 12; i++) {
    let code = nativeReflectApply(nativeStringCharCodeAt, key, [i]);
    if (code >= 0x41 && code <= 0x5a) {
      code += 0x20;
    }
    if (code !== nativeReflectApply(nativeStringCharCodeAt, target, [i])) {
      return false;
    }
  }
  return true;
}

function snapshotExecArgv(raw: unknown): {
  readonly values: readonly string[] | undefined;
  readonly forwardValue: unknown;
} {
  if (raw === undefined) {
    return { values: undefined, forwardValue: undefined };
  }
  if (nativeArrayIsArray(raw)) {
    const out = new NativeArray<unknown>();
    const strValues = new NativeArray<string>();
    let strIdx = 0;
    const len = raw.length;
    for (let i = 0; i < len; i++) {
      const el = raw[i];
      if (typeof el === "symbol") {
        // Preserve symbols so Node natively throws `TypeError: Cannot convert a Symbol value to a string`.
        defineIndexProperty(out, i, el);
      } else {
        // Node's Worker coerces array elements via ToString; snapshot once so
        // `{ toString() { return "--import=data:..."; } }` is validated and
        // cannot TOCTOU-flip on Node's second read.
        const coerced = typeof el === "string" ? el : nativeString(el);
        defineIndexProperty(out, i, coerced);
        defineIndexProperty(strValues, strIdx++, coerced);
      }
    }
    const frozenOut = nativeObjectFreeze(out);
    return {
      values: nativeObjectFreeze(strValues),
      forwardValue: frozenOut,
    };
  }
  // Non-array values (such as `new Set()` or plain objects) are NOT converted
  // to arrays; forward a frozen non-array sentinel for objects so Node throws
  // `ERR_INVALID_ARG_TYPE` without invoking attacker iterators/getters.
  return {
    values: undefined,
    forwardValue: isObjectLike(raw)
      ? nativeObjectFreeze(nativeObjectCreate(null))
      : raw,
  };
}

function normalizeLongFlagName(flag: string): string {
  if (!nativeReflectApply(nativeStringStartsWith, flag, ["--"])) {
    return flag;
  }
  if (nativeReflectApply(nativeStringIndexOf, flag, ["_"]) === -1) {
    return flag;
  }
  let out = "--";
  for (let i = 2; i < flag.length; i++) {
    const ch = nativeReflectApply(nativeStringSlice, flag, [i, i + 1]);
    out += ch === "_" ? "-" : ch;
  }
  return out;
}

/**
 * Primordial-safe `NODE_OPTIONS` tokenizer matching Node.js's
 * `ParseNodeOptionsEnvVar`: ASCII whitespace separation with `"..."` double
 * quotes where `\` inside double quotes strips the backslash before any
 * character (`\d` -> `d`, `\\` -> `\`, `\"` -> `"`).
 */
function parseNodeOptionsEnvVar(raw: string): string[] {
  const tokens = new NativeArray<string>();
  let count = 0;
  const len = raw.length;
  let i = 0;
  while (i < len) {
    while (i < len) {
      const c = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
      if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) {
        i += 1;
      } else {
        break;
      }
    }
    if (i >= len) break;
    let token = "";
    let inQuotes = false;
    while (i < len) {
      const c = nativeReflectApply(nativeStringCharCodeAt, raw, [i]);
      if (inQuotes) {
        if (c === 0x5c && i + 1 < len) {
          token += nativeReflectApply(nativeStringSlice, raw, [i + 1, i + 2]);
          i += 2;
          continue;
        }
        if (c === 0x22) {
          inQuotes = false;
          i += 1;
          continue;
        }
        token += nativeReflectApply(nativeStringSlice, raw, [i, i + 1]);
        i += 1;
      } else {
        if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) {
          break;
        }
        if (c === 0x22) {
          inQuotes = true;
          i += 1;
          continue;
        }
        token += nativeReflectApply(nativeStringSlice, raw, [i, i + 1]);
        i += 1;
      }
    }
    if (token !== "") {
      defineIndexProperty(tokens, count++, token);
    }
  }
  return tokens;
}

function extractLoaderFlagTarget(
  args: readonly string[],
  index: number,
): string | undefined {
  const arg = args[index];
  const eqIdx = nativeReflectApply(nativeStringIndexOf, arg, ["="]);
  if (eqIdx !== -1) {
    const flag = normalizeLongFlagName(
      nativeReflectApply(nativeStringSlice, arg, [0, eqIdx]),
    );
    if (
      flag === "--import" ||
      flag === "--loader" ||
      flag === "--experimental-loader" ||
      flag === "--require" ||
      flag === "-r"
    ) {
      return nativeReflectApply(nativeStringSlice, arg, [eqIdx + 1]);
    }
    return undefined;
  }
  const normalizedArg = normalizeLongFlagName(arg);
  if (
    (normalizedArg === "--import" ||
      normalizedArg === "--loader" ||
      normalizedArg === "--experimental-loader" ||
      normalizedArg === "--require" ||
      normalizedArg === "-r") &&
    index + 1 < args.length
  ) {
    return args[index + 1];
  }
  return undefined;
}

function isEvalExecArgvFlag(arg: string): boolean {
  const eqIdx = nativeReflectApply(nativeStringIndexOf, arg, ["="]);
  const rawFlag =
    eqIdx === -1 ? arg : nativeReflectApply(nativeStringSlice, arg, [0, eqIdx]);
  const flag = normalizeLongFlagName(rawFlag);
  if (
    flag === "-e" ||
    flag === "--eval" ||
    flag === "-p" ||
    flag === "--print"
  ) {
    return true;
  }
  // Catch combined short forms such as `-eCODE`, `-pCODE`, `-pe`, `-ep`, `-ip`.
  if (
    rawFlag.length >= 2 &&
    nativeReflectApply(nativeStringCharCodeAt, rawFlag, [0]) === 0x2d &&
    nativeReflectApply(nativeStringCharCodeAt, rawFlag, [1]) !== 0x2d
  ) {
    const second = nativeReflectApply(nativeStringCharCodeAt, rawFlag, [1]);
    // `-e...` or `-p...`
    if (second === 0x65 || second === 0x70) {
      return true;
    }
    // Short option clusters like `-pe` / `-ip` (all ASCII letters containing `e` or `p`)
    let allLetters = true;
    let hasEvalShort = false;
    for (let i = 1; i < rawFlag.length; i++) {
      const ch = nativeReflectApply(nativeStringCharCodeAt, rawFlag, [i]);
      const isLetter = (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a);
      if (!isLetter) {
        allLetters = false;
        break;
      }
      if (ch === 0x65 || ch === 0x70) {
        hasEvalShort = true;
      }
    }
    if (allLetters && hasEvalShort) {
      return true;
    }
  }
  return false;
}

function loadWorkerThreadsBypassingHooks(): object | undefined {
  if (nativeGetBuiltinModule && nativeProcess) {
    try {
      const mod = nativeReflectApply(nativeGetBuiltinModule, nativeProcess, [
        "node:worker_threads",
      ]);
      if (isObjectLike(mod)) {
        return mod;
      }
    } catch {
      // Fall through to Module._load
    }
  }
  if (nativeModuleLoad && nativeModuleClass) {
    try {
      const mod = nativeReflectApply(nativeModuleLoad, nativeModuleClass, [
        "worker_threads",
        null,
        false,
      ]);
      if (isObjectLike(mod)) {
        return mod;
      }
    } catch {
      // Best-effort lookup
    }
  }
  return undefined;
}

export function installNodeHooks(
  ctx: InstallNodeHooksContext,
): InstalledNodeHooksState {
  const checkDataImports =
    ctx.blockDataImports &&
    !safeSetHas(ctx.excludeViolationTypes, "data_import");
  const checkBuiltins =
    ctx.builtins.enabled &&
    ctx.builtins.moduleList.length > 0 &&
    !safeSetHas(ctx.excludeViolationTypes, "builtin_module");
  const checkWorkerEval =
    ctx.builtins.blockWorkerEval &&
    !safeSetHas(ctx.excludeViolationTypes, "builtin_module");
  const checkNativeAddons =
    ctx.builtins.enabled &&
    ctx.builtins.blockNativeAddons &&
    !safeSetHas(ctx.excludeViolationTypes, "native_addon");

  let dataImportsActive = false;
  let builtinsActive = false;
  let nativeAddonsActive = false;
  let workerEvalActive = false;

  const enforceDataImport = (
    scheme: "data:" | "blob:",
    importerCaller: string | undefined,
    customPath?: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    const path = customPath ?? `import(${scheme})`;
    if (ctx.shouldBlock("data_import", boundaryFn, importerCaller)) {
      const message = `${path} is blocked by no-eval`;
      const violation = ctx.recordViolation("data_import", path, message, {
        boundaryFn,
        callerOverride: importerCaller,
        mode: "block",
      });
      throw new NoEvalViolationError(message, violation);
    }
    if (ctx.shouldAudit("data_import", boundaryFn, importerCaller)) {
      ctx.recordViolation("data_import", path, `${path} called (audit mode)`, {
        boundaryFn,
        callerOverride: importerCaller,
        mode: "audit",
      });
    }
  };

  const enforceBuiltinModule = (
    normalizedBuiltin: string,
    importerPath: string | undefined,
    packageName: string | undefined,
    path: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    if (
      isAllowedByBuiltinPackage(
        ctx.builtins.allowPackages,
        importerPath,
        packageName,
        normalizedBuiltin,
      )
    ) {
      return;
    }
    if (ctx.shouldBlock("builtin_module", boundaryFn, importerPath)) {
      const message = `${path} is blocked by no-eval`;
      const violation = ctx.recordViolation("builtin_module", path, message, {
        boundaryFn,
        callerOverride: importerPath,
        mode: "block",
      });
      throw new NoEvalViolationError(message, violation);
    }
    if (ctx.shouldAudit("builtin_module", boundaryFn, importerPath)) {
      ctx.recordViolation(
        "builtin_module",
        path,
        `${path} called (audit mode)`,
        {
          boundaryFn,
          callerOverride: importerPath,
          mode: "audit",
        },
      );
    }
  };

  const checkSpecifierAndResolvedUrl = (
    specifier: unknown,
    context: RegisterHooksResolveContext,
    boundaryFn: StackBoundaryFn,
    invokeResolve: () => RegisterHooksResolveResult,
    pinResolvedUrl: boolean,
  ): RegisterHooksResolveResult => {
    let importerResolved = false;
    let cachedInfo: ImporterInfo = EMPTY_IMPORTER_INFO;
    const getImporter = (): ImporterInfo => {
      if (!importerResolved) {
        importerResolved = true;
        const rawParentUrl = isObjectLike(context)
          ? readOwnValue(context, "parentURL")
          : undefined;
        cachedInfo = resolveAuthenticImporter(
          boundaryFn,
          typeof rawParentUrl === "string" ? rawParentUrl : undefined,
          true,
        );
      }
      return cachedInfo;
    };

    let checkedData = false;
    let checkedBuiltin: string | undefined;

    if (checkDataImports && typeof specifier === "string") {
      const scheme = detectDataOrBlobScheme(specifier);
      if (scheme !== undefined) {
        checkedData = true;
        const info = getImporter();
        enforceDataImport(scheme, info.importerPath, undefined, boundaryFn);
      }
    }

    if (checkBuiltins && typeof specifier === "string") {
      const normalized =
        extractNormalizedNodeBuiltinUrl(specifier) ??
        normalizeRuntimeBuiltinSpecifier(specifier);
      if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
        checkedBuiltin = normalized;
        const info = getImporter();
        enforceBuiltinModule(
          normalized,
          info.importerPath,
          info.packageName,
          `node:${normalized}`,
          boundaryFn,
        );
      }
    }

    const res = invokeResolve();

    if (isObjectLike(res)) {
      const urlDesc = pinResolvedUrl
        ? undefined
        : nativeGetOwnPropertyDescriptor(res, "url");
      const hasPlainOwnUrl =
        !pinResolvedUrl &&
        urlDesc !== undefined &&
        nativeObjectHasOwn(urlDesc, "value");
      const resolvedUrl = hasPlainOwnUrl
        ? urlDesc.value
        : nativeReflectGet(res, "url");
      if (typeof resolvedUrl === "string") {
        if (checkDataImports && !checkedData) {
          const scheme = detectDataOrBlobScheme(resolvedUrl);
          if (scheme !== undefined) {
            const info = getImporter();
            enforceDataImport(scheme, info.importerPath, undefined, boundaryFn);
          }
        }
        if (checkBuiltins) {
          const normalized = extractNormalizedNodeBuiltinUrl(resolvedUrl);
          if (
            normalized !== undefined &&
            normalized !== checkedBuiltin &&
            isBuiltinMatched(ctx.builtins.modules, normalized)
          ) {
            const info = getImporter();
            enforceBuiltinModule(
              normalized,
              info.importerPath,
              info.packageName,
              `node:${normalized}`,
              boundaryFn,
            );
          }
        }
      }
      // Always pin `url` when it is not a plain own data property (even if the
      // first read returned a non-string such as `undefined`), closing TOCTOU
      // getters `{ get url() { return c++ ? "data:..." : undefined } }`.
      if (pinResolvedUrl || !hasPlainOwnUrl) {
        return new nativeProxy(
          res,
          createNullProtoProxyHandler({
            get(t, prop, _receiver) {
              if (prop === "url") return resolvedUrl;
              return nativeReflectGet(t, prop, t);
            },
          }),
        );
      }
    }

    return res;
  };

  // 1. Synchronous module.registerHooks({ resolve }) (Node >= 22.15 / 24)
  if (checkDataImports || checkBuiltins) {
    if (nativeRegisterHooks !== undefined) {
      const resolveHook: RegisterHooksResolveFn = function noEvalResolveHook(
        specifier,
        context,
        nextResolve,
      ) {
        return checkSpecifierAndResolvedUrl(
          specifier,
          context,
          resolveHook as StackBoundaryFn,
          () => nextResolve(specifier, context),
          false,
        );
      };

      const hooksObj = nativeObjectCreate(null) as {
        resolve?: RegisterHooksResolveFn;
      };
      nativeDefineProperty(
        hooksObj,
        "resolve",
        createNullProtoDataDescriptor(resolveHook, false, true, false),
      );
      try {
        nativeRegisterHooks(hooksObj);
        if (checkDataImports) dataImportsActive = true;
        if (checkBuiltins) builtinsActive = true;
      } catch {
        if (checkDataImports) {
          ctx.recordFailure("module.registerHooks(data_import)");
        }
        if (checkBuiltins) {
          ctx.recordFailure("module.registerHooks(builtin_module)");
        }
      }
    } else {
      // Node < 22.15 (e.g. Node 20) or runtimes without module.registerHooks:
      if (checkDataImports) {
        ctx.recordFailure("module.registerHooks(data_import)");
      }
      if (checkBuiltins) {
        ctx.recordFailure("module.registerHooks(builtin_module)");
        if (nativeModuleClass && nativeModuleLoad) {
          const origLoad = nativeModuleLoad;
          const moduleLoadGuard: ModuleLoadFn = function noEvalModuleLoadGuard(
            this: unknown,
            request: unknown,
            parent: unknown,
            isMain: unknown,
          ): unknown {
            if (typeof request === "string") {
              const normalized = normalizeRuntimeBuiltinSpecifier(request);
              if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
                const parentFilename = isObjectLike(parent)
                  ? readOwnValue(parent, "filename")
                  : undefined;
                const info = resolveAuthenticImporter(
                  moduleLoadGuard as StackBoundaryFn,
                  typeof parentFilename === "string"
                    ? parentFilename
                    : undefined,
                  false,
                );
                enforceBuiltinModule(
                  normalized,
                  info.importerPath,
                  info.packageName,
                  `node:${normalized}`,
                  moduleLoadGuard as StackBoundaryFn,
                );
              }
            }
            return nativeReflectApply(origLoad, this, [
              request,
              parent,
              isMain,
            ]);
          };
          // Keep CJS Module._load fallback as best-effort defense-in-depth on
          // Node 20, while keeping `builtinsActive = false` honestly because
          // ESM `import()` cannot be intercepted without `module.registerHooks`.
          ctx.installGuardedAccessor(
            nativeModuleClass,
            "_load",
            moduleLoadGuard,
            "Module._load",
          );
        }
      }
    }

    // 1b. Guard module.register() and module.registerHooks()
    let patchedModuleExports = false;
    if (nativeModuleClass && nativeRegister) {
      const origRegister = nativeRegister;
      const registerGuard: RegisterFn = function noEvalModuleRegisterGuard(
        this: unknown,
        specifier: unknown,
      ): unknown {
        const snap = snapshotSpecifierArg(specifier);
        let callerInfo: ImporterInfo | undefined;
        const getCaller = (): ImporterInfo => {
          if (callerInfo === undefined) {
            callerInfo = resolveAuthenticImporter(
              registerGuard as StackBoundaryFn,
              undefined,
              false,
            );
          }
          return callerInfo;
        };
        let handledDataScheme = false;
        if (checkDataImports && snap.text !== undefined) {
          const scheme = detectDataOrBlobScheme(snap.text);
          if (scheme !== undefined) {
            handledDataScheme = true;
            const info = getCaller();
            enforceDataImport(
              scheme,
              info.importerPath,
              `module.register(${scheme})`,
              registerGuard as StackBoundaryFn,
            );
          }
        }
        // Only gate non-data `module.register(...)` calls (e.g. telemetry SDKs
        // like `import-in-the-middle`) when `blockBuiltins` explicitly gates `"module"`.
        if (
          !handledDataScheme &&
          checkBuiltins &&
          isBuiltinMatched(ctx.builtins.modules, "module")
        ) {
          const info = getCaller();
          enforceBuiltinModule(
            "module",
            info.importerPath,
            info.packageName,
            "module.register",
            registerGuard as StackBoundaryFn,
          );
        }
        // biome-ignore lint/complexity/noArguments: preserve exact arity forwarded to node:module register()
        const len = arguments.length;
        const fwd = new NativeArray<unknown>(len);
        for (let i = 0; i < len; i++) {
          defineIndexProperty(
            fwd,
            i,
            // biome-ignore lint/complexity/noArguments: forward remaining arguments without rest-array mutation
            i === 0 ? snap.forwardArg : arguments[i],
          );
        }
        return nativeReflectApply(origRegister, this ?? nativeModuleClass, fwd);
      };
      if (
        ctx.installGuardedAccessor(
          nativeModuleClass,
          "register",
          registerGuard,
          "module.register",
        )
      ) {
        patchedModuleExports = true;
      }
    }

    if (nativeModuleClass && nativeRegisterHooks) {
      const origRegisterHooks = nativeRegisterHooks;
      const registerHooksGuard: RegisterHooksFn =
        function noEvalRegisterHooksGuard(
          this: unknown,
          userHooks: {
            resolve?: RegisterHooksResolveFn;
            load?: RegisterHooksLoadFn;
          },
        ): unknown {
          if (
            checkBuiltins &&
            isBuiltinMatched(ctx.builtins.modules, "module")
          ) {
            const info = resolveAuthenticImporter(
              registerHooksGuard as StackBoundaryFn,
              undefined,
              false,
            );
            enforceBuiltinModule(
              "module",
              info.importerPath,
              info.packageName,
              "module.registerHooks",
              registerHooksGuard as StackBoundaryFn,
            );
          }

          if (!isObjectLike(userHooks)) {
            return nativeReflectApply(
              origRegisterHooks,
              this ?? nativeModuleClass,
              [userHooks],
            );
          }

          const rawUserResolve = nativeReflectGet(userHooks, "resolve");
          const rawUserLoad = nativeReflectGet(userHooks, "load");
          const safeHooks = nativeObjectCreate(null) as {
            resolve?: RegisterHooksResolveFn;
            load?: RegisterHooksLoadFn;
          };

          if (typeof rawUserResolve === "function") {
            const userResolveFn = rawUserResolve as RegisterHooksResolveFn;
            const wrappedResolve: RegisterHooksResolveFn =
              function noEvalWrappedUserResolve(
                specifier,
                context,
                nextResolve,
              ) {
                return checkSpecifierAndResolvedUrl(
                  specifier,
                  context,
                  wrappedResolve as StackBoundaryFn,
                  () =>
                    nativeReflectApply(userResolveFn, userHooks, [
                      specifier,
                      context,
                      nextResolve,
                    ]),
                  true,
                );
              };
            nativeDefineProperty(
              safeHooks,
              "resolve",
              createNullProtoDataDescriptor(wrappedResolve, false, true, false),
            );
          } else if (rawUserResolve !== undefined) {
            nativeDefineProperty(
              safeHooks,
              "resolve",
              createNullProtoDataDescriptor(rawUserResolve, false, true, false),
            );
          }

          if (typeof rawUserLoad === "function") {
            const userLoadFn = rawUserLoad as RegisterHooksLoadFn;
            const wrappedLoad: RegisterHooksLoadFn =
              function noEvalWrappedUserLoad(url, context, nextLoad) {
                const validateLoadUrl = (targetUrl: unknown): void => {
                  if (typeof targetUrl !== "string") {
                    return;
                  }
                  if (checkDataImports) {
                    const scheme = detectDataOrBlobScheme(targetUrl);
                    if (scheme !== undefined) {
                      const loadCaller = resolveAuthenticImporter(
                        wrappedLoad as StackBoundaryFn,
                        undefined,
                        false,
                      );
                      enforceDataImport(
                        scheme,
                        loadCaller.importerPath,
                        undefined,
                        wrappedLoad as StackBoundaryFn,
                      );
                    }
                  }
                  if (checkBuiltins) {
                    const normalized =
                      extractNormalizedNodeBuiltinUrl(targetUrl);
                    if (
                      normalized !== undefined &&
                      isBuiltinMatched(ctx.builtins.modules, normalized)
                    ) {
                      const loadCaller = resolveAuthenticImporter(
                        wrappedLoad as StackBoundaryFn,
                        undefined,
                        false,
                      );
                      enforceBuiltinModule(
                        normalized,
                        loadCaller.importerPath,
                        loadCaller.packageName,
                        `node:${normalized}`,
                        wrappedLoad as StackBoundaryFn,
                      );
                    }
                  }
                };

                validateLoadUrl(url);

                let delegatedToNextLoad = false;
                const trackedNextLoad = function noEvalTrackedNextLoad(
                  nextUrl: string,
                  nextContext?: unknown,
                ): unknown {
                  validateLoadUrl(nextUrl);
                  const loaded = nextLoad(nextUrl, nextContext);
                  if (nextUrl === url) {
                    delegatedToNextLoad = true;
                  }
                  return loaded;
                };

                const res = nativeReflectApply(userLoadFn, userHooks, [
                  url,
                  context,
                  trackedNextLoad,
                ]);

                if (
                  checkDataImports &&
                  !delegatedToNextLoad &&
                  isObjectLike(res)
                ) {
                  const sourceVal = nativeReflectGet(res, "source");
                  if (sourceVal !== undefined && sourceVal !== null) {
                    const loadCaller = resolveAuthenticImporter(
                      wrappedLoad as StackBoundaryFn,
                      undefined,
                      false,
                    );
                    const path = "module.registerHooks(synthetic_load)";
                    if (
                      ctx.shouldBlock(
                        "data_import",
                        wrappedLoad as StackBoundaryFn,
                        loadCaller.importerPath,
                      )
                    ) {
                      const message =
                        "Synthetic module.registerHooks load() source synthesis is blocked by no-eval";
                      const violation = ctx.recordViolation(
                        "data_import",
                        path,
                        message,
                        {
                          boundaryFn: wrappedLoad as StackBoundaryFn,
                          callerOverride: loadCaller.importerPath,
                          mode: "block",
                        },
                      );
                      throw new NoEvalViolationError(message, violation);
                    }
                    if (
                      ctx.shouldAudit(
                        "data_import",
                        wrappedLoad as StackBoundaryFn,
                        loadCaller.importerPath,
                      )
                    ) {
                      ctx.recordViolation(
                        "data_import",
                        path,
                        "Synthetic module.registerHooks load() source synthesis called (audit mode)",
                        {
                          boundaryFn: wrappedLoad as StackBoundaryFn,
                          callerOverride: loadCaller.importerPath,
                          mode: "audit",
                        },
                      );
                    }
                  }
                  return new nativeProxy(
                    res,
                    createNullProtoProxyHandler({
                      get(t, prop, _receiver) {
                        if (prop === "source") return sourceVal;
                        return nativeReflectGet(t, prop, t);
                      },
                    }),
                  );
                }

                return res;
              };
            nativeDefineProperty(
              safeHooks,
              "load",
              createNullProtoDataDescriptor(wrappedLoad, false, true, false),
            );
          } else if (rawUserLoad !== undefined) {
            nativeDefineProperty(
              safeHooks,
              "load",
              createNullProtoDataDescriptor(rawUserLoad, false, true, false),
            );
          }

          return nativeReflectApply(
            origRegisterHooks,
            this ?? nativeModuleClass,
            [safeHooks],
          );
        };
      if (
        ctx.installGuardedAccessor(
          nativeModuleClass,
          "registerHooks",
          registerHooksGuard,
          "module.registerHooks",
        )
      ) {
        patchedModuleExports = true;
      }
    }

    if (patchedModuleExports && nativeSyncBuiltinESMExports) {
      try {
        nativeSyncBuiltinESMExports();
      } catch {
        // Best-effort sync for pre-imported ESM node:module bindings
      }
    }
  }

  // 2. process.getBuiltinModule guard
  if (checkBuiltins && nativeProcess && nativeGetBuiltinModule) {
    const origGetBuiltin = nativeGetBuiltinModule;
    const getBuiltinGuard: GetBuiltinModuleFn =
      function noEvalGetBuiltinModuleGuard(
        this: unknown,
        id: unknown,
      ): unknown {
        if (typeof id === "string") {
          const normalized = normalizeRuntimeBuiltinSpecifier(id);
          if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
            const info = resolveAuthenticImporter(
              getBuiltinGuard as StackBoundaryFn,
              undefined,
              false,
            );
            enforceBuiltinModule(
              normalized,
              info.importerPath,
              info.packageName,
              `process.getBuiltinModule(${normalized})`,
              getBuiltinGuard as StackBoundaryFn,
            );
          }
        }
        return nativeReflectApply(origGetBuiltin, this ?? nativeProcess, [id]);
      };
    ctx.installGuardedAccessor(
      nativeProcess,
      "getBuiltinModule",
      getBuiltinGuard,
      "process.getBuiltinModule",
    );
  }

  // 2b. process.binding & process._linkedBinding guards when vm / child_process / inspector are blocked
  if (
    checkBuiltins &&
    nativeProcess &&
    (isBuiltinMatched(ctx.builtins.modules, "vm") ||
      isBuiltinMatched(ctx.builtins.modules, "child_process") ||
      isBuiltinMatched(ctx.builtins.modules, "inspector"))
  ) {
    const installBindingGuard = (
      propName: "binding" | "_linkedBinding",
      origFn: ProcessBindingFn,
    ): void => {
      const bindingGuard: ProcessBindingFn = function noEvalProcessBindingGuard(
        this: unknown,
        name: unknown,
      ): unknown {
        const coercedName =
          typeof name === "string"
            ? name
            : name !== undefined && name !== null
              ? nativeString(name)
              : undefined;
        if (coercedName !== undefined) {
          const mapped = mapProcessBindingToBuiltin(coercedName);
          if (
            mapped !== undefined &&
            isBuiltinMatched(ctx.builtins.modules, mapped)
          ) {
            const info = resolveAuthenticImporter(
              bindingGuard as StackBoundaryFn,
              undefined,
              false,
            );
            enforceBuiltinModule(
              mapped,
              info.importerPath,
              info.packageName,
              `process.${propName}(${coercedName})`,
              bindingGuard as StackBoundaryFn,
            );
          }
        }
        return nativeReflectApply(origFn, this ?? nativeProcess, [
          coercedName !== undefined ? coercedName : name,
        ]);
      };
      ctx.installGuardedAccessor(
        nativeProcess,
        propName,
        bindingGuard,
        `process.${propName}`,
      );
    };
    if (nativeProcessBinding) {
      installBindingGuard("binding", nativeProcessBinding);
    }
    if (nativeProcessLinkedBinding) {
      installBindingGuard("_linkedBinding", nativeProcessLinkedBinding);
    }
  }

  // 3. worker_threads.Worker guard (active whenever blockDataImports OR blockWorkerEval)
  if (checkDataImports || checkWorkerEval) {
    const workerThreads = loadWorkerThreadsBypassingHooks();
    const rawWorker = workerThreads
      ? readOwnValue(workerThreads, "Worker")
      : undefined;
    if (workerThreads && typeof rawWorker === "function") {
      const origWorker = rawWorker as (...args: unknown[]) => unknown;
      const shareEnvSymbol = readOwnValue(workerThreads, "SHARE_ENV");

      const inspectWorkerCliTokens = (
        tokens: readonly string[],
        sourceLabel: "execArgv" | "NODE_OPTIONS",
        boundaryFn: StackBoundaryFn,
      ): void => {
        for (let i = 0; i < tokens.length; i++) {
          const arg = tokens[i];
          if (checkWorkerEval && isEvalExecArgvFlag(arg)) {
            const path = `worker_threads.Worker(${sourceLabel})`;
            if (ctx.shouldBlock("builtin_module", boundaryFn)) {
              const message = `${path} is blocked by no-eval`;
              const violation = ctx.recordViolation(
                "builtin_module",
                path,
                message,
                { boundaryFn, mode: "block" },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (ctx.shouldAudit("builtin_module", boundaryFn)) {
              ctx.recordViolation(
                "builtin_module",
                path,
                `${path} called (audit mode)`,
                { boundaryFn, mode: "audit" },
              );
            }
          }

          const targetSpec = extractLoaderFlagTarget(tokens, i);
          if (targetSpec !== undefined) {
            if (checkDataImports) {
              const scheme = detectDataOrBlobScheme(targetSpec);
              if (scheme !== undefined) {
                enforceDataImport(
                  scheme,
                  undefined,
                  `worker_threads.Worker(${sourceLabel}:${scheme})`,
                  boundaryFn,
                );
              }
            }
            if (checkBuiltins) {
              const normalized = normalizeRuntimeBuiltinSpecifier(targetSpec);
              if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
                const info = resolveAuthenticImporter(
                  boundaryFn,
                  undefined,
                  false,
                );
                enforceBuiltinModule(
                  normalized,
                  info.importerPath,
                  info.packageName,
                  `worker_threads.Worker(${sourceLabel}:node:${normalized})`,
                  boundaryFn,
                );
              }
            }
          }
        }
      };

      const inspectInheritedProcessNodeOptions = (
        boundaryFn: StackBoundaryFn,
      ): void => {
        if (!nativeProcess) return;
        const procEnv = nativeReflectGet(nativeProcess, "env");
        if (!isObjectLike(procEnv)) return;
        const procNodeOpts = nativeReflectGet(procEnv, "NODE_OPTIONS");
        if (typeof procNodeOpts === "string" && procNodeOpts !== "") {
          inspectWorkerCliTokens(
            parseNodeOptionsEnvVar(procNodeOpts),
            "NODE_OPTIONS",
            boundaryFn,
          );
        }
        const keys = nativeReflectOwnKeys(procEnv);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (k === "NODE_OPTIONS" || !isNodeOptionsEnvKey(k)) {
            continue;
          }
          const v = nativeReflectGet(procEnv, k);
          if (v !== undefined && v !== null) {
            const s = nativeString(v);
            if (s !== "") {
              inspectWorkerCliTokens(
                parseNodeOptionsEnvVar(s),
                "NODE_OPTIONS",
                boundaryFn,
              );
            }
          }
        }
      };

      const inspectInheritedProcessExecArgv = (
        boundaryFn: StackBoundaryFn,
      ): {
        readonly values: readonly string[] | undefined;
        readonly forwardValue: unknown;
      } => {
        if (!nativeProcess) {
          return { values: undefined, forwardValue: undefined };
        }
        const procExecArgv = nativeReflectGet(nativeProcess, "execArgv");
        const snap = snapshotExecArgv(procExecArgv);
        if (snap.values !== undefined) {
          inspectWorkerCliTokens(snap.values, "execArgv", boundaryFn);
        }
        return snap;
      };

      const inspectAndCloneWorkerEnv = (
        rawEnv: object,
        boundaryFn: StackBoundaryFn,
      ): Record<PropertyKey, unknown> => {
        const clonedEnv = {} as Record<PropertyKey, unknown>;
        const envKeys = nativeReflectOwnKeys(rawEnv);
        let sawExactNodeOptions = false;
        for (let i = 0; i < envKeys.length; i++) {
          const key = envKeys[i];
          const isNodeOptsKey = isNodeOptionsEnvKey(key);
          const desc = nativeGetOwnPropertyDescriptor(rawEnv, key);
          if (!desc || !desc.enumerable) {
            continue;
          }
          const rawVal = nativeObjectHasOwn(desc, "value")
            ? desc.value
            : typeof desc.get === "function"
              ? nativeReflectApply(desc.get, rawEnv, EMPTY_ARGS)
              : undefined;
          if (isNodeOptsKey) {
            if (key === "NODE_OPTIONS") {
              sawExactNodeOptions = true;
            }
            const hasVal = rawVal !== undefined && rawVal !== null;
            const pinnedVal: unknown = hasVal ? nativeString(rawVal) : rawVal;
            if (typeof pinnedVal === "string" && pinnedVal !== "") {
              inspectWorkerCliTokens(
                parseNodeOptionsEnvVar(pinnedVal),
                "NODE_OPTIONS",
                boundaryFn,
              );
            }
            if (hasVal) {
              nativeDefineProperty(
                clonedEnv,
                key,
                createNullProtoDataDescriptor(pinnedVal, false, true, false),
              );
            }
          } else {
            nativeDefineProperty(
              clonedEnv,
              key,
              createNullProtoDataDescriptor(rawVal, true, true, true),
            );
          }
        }
        if (!sawExactNodeOptions) {
          const inheritedNodeOpts = nativeReflectGet(rawEnv, "NODE_OPTIONS");
          if (inheritedNodeOpts !== undefined && inheritedNodeOpts !== null) {
            const pinnedVal = nativeString(inheritedNodeOpts);
            if (pinnedVal !== "") {
              inspectWorkerCliTokens(
                parseNodeOptionsEnvVar(pinnedVal),
                "NODE_OPTIONS",
                boundaryFn,
              );
            }
            nativeDefineProperty(
              clonedEnv,
              "NODE_OPTIONS",
              createNullProtoDataDescriptor(pinnedVal, false, true, false),
            );
          }
        }
        return nativeObjectFreeze(clonedEnv);
      };

      const snapshotInheritedProcessEnv = (
        boundaryFn: StackBoundaryFn,
      ): Record<PropertyKey, unknown> | undefined => {
        if (!nativeProcess) {
          return undefined;
        }
        const procEnv = nativeReflectGet(nativeProcess, "env");
        if (!isObjectLike(procEnv)) {
          return undefined;
        }
        return inspectAndCloneWorkerEnv(procEnv, boundaryFn);
      };

      const workerConstructTrap = function noEvalWorkerConstructTrap(
        target: (...args: unknown[]) => unknown,
        args: unknown[],
        newTarget: (...ctorArgs: unknown[]) => unknown,
      ): object {
        const boundary = workerConstructTrap as StackBoundaryFn;
        const pinnedArgs = new NativeArray<unknown>(args.length);
        for (let i = 0; i < args.length; i++) {
          defineIndexProperty(pinnedArgs, i, args[i]);
        }

        // 3a. Snapshot and inspect args[0] (`filename` string or genuine URL only;
        // never coerce plain objects like `{ href: "..." }` so Node natively
        // throws `ERR_INVALID_ARG_TYPE`).
        if (args.length > 0) {
          const fileSnap = snapshotWorkerFilenameArg(args[0]);
          defineIndexProperty(pinnedArgs, 0, fileSnap.forwardArg);
          if (checkDataImports && fileSnap.text !== undefined) {
            const scheme = detectDataOrBlobScheme(fileSnap.text);
            if (scheme !== undefined) {
              enforceDataImport(
                scheme,
                undefined,
                `worker_threads.Worker(${scheme})`,
                boundary,
              );
            }
          }
        }

        // 3b. Inspect and clone `options` into a fresh object (never a Proxy
        // over frozen user options!) pinning `eval`, `execArgv`, and `env`
        // (`NODE_OPTIONS`).
        const options = args.length > 1 ? args[1] : undefined;
        if (isObjectLike(options)) {
          const wantsEval = Boolean(nativeReflectGet(options, "eval"));
          if (wantsEval && checkWorkerEval) {
            const path = "worker_threads.Worker(eval)";
            if (ctx.shouldBlock("builtin_module", boundary)) {
              const message = `${path} is blocked by no-eval`;
              const violation = ctx.recordViolation(
                "builtin_module",
                path,
                message,
                { boundaryFn: boundary, mode: "block" },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (ctx.shouldAudit("builtin_module", boundary)) {
              ctx.recordViolation(
                "builtin_module",
                path,
                `${path} called (audit mode)`,
                { boundaryFn: boundary, mode: "audit" },
              );
            }
          }

          const rawExecArgv = nativeReflectGet(options, "execArgv");
          let finalExecArgv: unknown;
          if (rawExecArgv === undefined) {
            // Validate inherited `process.execArgv`, then keep `execArgv`
            // as `undefined` (own property shadowing any prototype) so Node
            // uses native `env->exec_argv()` inheritance without rejecting
            // process-level V8 flags (e.g. `--max-old-space-size`) with
            // `ERR_WORKER_INVALID_EXEC_ARGV`.
            inspectInheritedProcessExecArgv(boundary);
            finalExecArgv = undefined;
          } else {
            const execArgvSnap = snapshotExecArgv(rawExecArgv);
            if (execArgvSnap.values !== undefined) {
              inspectWorkerCliTokens(execArgvSnap.values, "execArgv", boundary);
            }
            finalExecArgv = execArgvSnap.forwardValue;
          }

          const rawEnv = nativeReflectGet(options, "env");
          let finalEnv: unknown = rawEnv;
          if (shareEnvSymbol !== undefined && rawEnv === shareEnvSymbol) {
            inspectInheritedProcessNodeOptions(boundary);
          } else if (rawEnv === undefined || rawEnv === null) {
            // Node's `Worker` inherits `process.env` for both `env: undefined`
            // and `env: null`, so snapshot `process.env` with validated
            // `NODE_OPTIONS` to prevent lazy sibling getters on `options`
            // (e.g. `get name()`) from mutating `process.env.NODE_OPTIONS`
            // after our check.
            finalEnv = snapshotInheritedProcessEnv(boundary);
          } else if (isObjectLike(rawEnv)) {
            finalEnv = inspectAndCloneWorkerEnv(rawEnv, boundary);
          }

          const isInheritedExecArgv = rawExecArgv === undefined;
          const isShareEnv =
            shareEnvSymbol !== undefined && rawEnv === shareEnvSymbol;

          const wrapOptionAccessor = (
            desc: PropertyDescriptor,
          ): PropertyDescriptor => {
            const origGet = desc.get;
            const origSet = desc.set;
            const boundGet =
              typeof origGet === "function"
                ? function noEvalBoundWorkerOptionGet(): unknown {
                    const value = nativeReflectApply(
                      origGet,
                      options,
                      EMPTY_ARGS,
                    );
                    if (isShareEnv) {
                      inspectInheritedProcessNodeOptions(boundary);
                    }
                    if (isInheritedExecArgv) {
                      inspectInheritedProcessExecArgv(boundary);
                    }
                    return value;
                  }
                : undefined;
            const boundSet =
              typeof origSet === "function"
                ? function noEvalBoundWorkerOptionSet(val: unknown): void {
                    nativeReflectApply(origSet, options, [val]);
                  }
                : undefined;
            return createNullProtoAccessorDescriptor(
              boundGet,
              boundSet,
              Boolean(desc.enumerable),
              Boolean(desc.configurable),
            );
          };

          // Snapshot into a null-prototype object copying own and inherited
          // descriptors (binding accessors to original `options` so `#private`
          // fields / `WeakMap`s work and post-getter `SHARE_ENV` / inherited
          // `execArgv` re-validation closes TOCTOU, without eagerly invoking
          // unknown getters). Using a `null` prototype ensures no getter can
          // delete a shadowing prototype data property to expose an unwrapped
          // ancestor getter during native construction.
          const optionsProto = nativeGetPrototypeOf(options);
          const clonedOptions = nativeObjectCreate(null) as Record<
            PropertyKey,
            unknown
          >;
          const snapshotNestedForLiveInherit =
            isInheritedExecArgv || isShareEnv;
          const optKeys = nativeReflectOwnKeys(options);
          for (let i = 0; i < optKeys.length; i++) {
            const key = optKeys[i];
            if (
              key === "eval" ||
              key === "execArgv" ||
              key === "env" ||
              (snapshotNestedForLiveInherit &&
                (key === "argv" || key === "name" || key === "resourceLimits"))
            ) {
              continue;
            }
            const desc = nativeGetOwnPropertyDescriptor(options, key);
            if (!desc) {
              continue;
            }
            const safeDesc = nativeObjectHasOwn(desc, "value")
              ? createNullProtoDataDescriptor(
                  desc.value,
                  Boolean(desc.writable),
                  Boolean(desc.enumerable),
                  Boolean(desc.configurable),
                )
              : wrapOptionAccessor(desc);
            nativeDefineProperty(clonedOptions, key, safeDesc);
          }

          // Copy inherited prototype data properties and bound accessors onto
          // the null-prototype snapshot (stopping at `Object.prototype` / `null`).
          const seenProtoKeys = new NativeSet<PropertyKey>();
          let curProto: object | null = optionsProto;
          for (
            let depth = 0;
            depth < 32 && curProto !== null && curProto !== nativeObjectProto;
            depth++
          ) {
            const protoKeys = nativeReflectOwnKeys(curProto);
            for (let i = 0; i < protoKeys.length; i++) {
              const key = protoKeys[i];
              if (
                key === "eval" ||
                key === "execArgv" ||
                key === "env" ||
                key === "constructor" ||
                (snapshotNestedForLiveInherit &&
                  (key === "argv" ||
                    key === "name" ||
                    key === "resourceLimits")) ||
                nativeObjectHasOwn(clonedOptions, key) ||
                safeSetHas(seenProtoKeys, key)
              ) {
                continue;
              }
              safeSetAdd(seenProtoKeys, key);
              const pDesc = nativeGetOwnPropertyDescriptor(curProto, key);
              if (!pDesc) {
                continue;
              }
              const safeProtoDesc = nativeObjectHasOwn(pDesc, "value")
                ? createNullProtoDataDescriptor(
                    pDesc.value,
                    Boolean(pDesc.writable),
                    Boolean(pDesc.enumerable),
                    Boolean(pDesc.configurable),
                  )
                : wrapOptionAccessor(pDesc);
              nativeDefineProperty(clonedOptions, key, safeProtoDesc);
            }
            curProto = nativeGetPrototypeOf(curProto);
          }

          nativeDefineProperty(
            clonedOptions,
            "eval",
            createNullProtoDataDescriptor(wantsEval, false, true, false),
          );
          nativeDefineProperty(
            clonedOptions,
            "execArgv",
            createNullProtoDataDescriptor(finalExecArgv, false, true, false),
          );
          nativeDefineProperty(
            clonedOptions,
            "env",
            createNullProtoDataDescriptor(finalEnv, false, true, false),
          );
          // When inheriting live `process.execArgv` or `SHARE_ENV`
          // `process.env.NODE_OPTIONS`, read `argv`, `name`, and
          // `resourceLimits` once directly from `options` and define frozen
          // primitive snapshots BEFORE final re-validation (working cleanly
          // even when `options` is `Object.freeze(...)` or has non-configurable
          // accessors).
          if (snapshotNestedForLiveInherit) {
            const rawArgv = nativeReflectGet(options, "argv");
            if (rawArgv !== undefined) {
              let pinnedArgvVal: unknown = rawArgv;
              if (nativeArrayIsArray(rawArgv)) {
                const pinnedArgv = new NativeArray<string>();
                const argvLen = rawArgv.length;
                for (let i = 0; i < argvLen; i++) {
                  defineIndexProperty(pinnedArgv, i, nativeString(rawArgv[i]));
                }
                pinnedArgvVal = nativeObjectFreeze(pinnedArgv);
              } else if (isObjectLike(rawArgv)) {
                pinnedArgvVal = nativeObjectFreeze(nativeObjectCreate(null));
              }
              nativeDefineProperty(
                clonedOptions,
                "argv",
                createNullProtoDataDescriptor(
                  pinnedArgvVal,
                  false,
                  true,
                  false,
                ),
              );
            }
            const rawName = nativeReflectGet(options, "name");
            if (rawName !== undefined) {
              nativeDefineProperty(
                clonedOptions,
                "name",
                createNullProtoDataDescriptor(
                  rawName !== null ? nativeString(rawName) : rawName,
                  false,
                  true,
                  false,
                ),
              );
            }
            const rawLimits = nativeReflectGet(options, "resourceLimits");
            if (rawLimits !== undefined) {
              let pinnedLimitsVal: unknown = rawLimits;
              if (isObjectLike(rawLimits)) {
                const pinnedLimits = nativeObjectCreate(null) as Record<
                  string,
                  unknown
                >;
                const limitKeys = [
                  "maxYoungGenerationSizeMb",
                  "maxOldGenerationSizeMb",
                  "codeRangeSizeMb",
                  "stackSizeMb",
                  "maxTotalBufferSizeMb",
                ] as const;
                for (let i = 0; i < limitKeys.length; i++) {
                  const lk = limitKeys[i];
                  const lv = nativeReflectGet(rawLimits, lk);
                  if (lv !== undefined) {
                    const safeLv = isObjectLike(lv)
                      ? nativeObjectFreeze(nativeObjectCreate(null))
                      : lv;
                    nativeDefineProperty(
                      pinnedLimits,
                      lk,
                      createNullProtoDataDescriptor(safeLv, false, true, false),
                    );
                  }
                }
                pinnedLimitsVal = nativeObjectFreeze(pinnedLimits);
              }
              nativeDefineProperty(
                clonedOptions,
                "resourceLimits",
                createNullProtoDataDescriptor(
                  pinnedLimitsVal,
                  false,
                  true,
                  false,
                ),
              );
            }
          }
          // Re-validate inherited `process.execArgv` and `SHARE_ENV`
          // `process.env.NODE_OPTIONS` immediately before `Reflect.construct`
          // so any `env` getter, nested `argv`/`resourceLimits`/`name`
          // coercion, or Proxy trap invoked during cloning cannot inject flags
          // after validation.
          if (isInheritedExecArgv) {
            inspectInheritedProcessExecArgv(boundary);
          }
          if (isShareEnv) {
            inspectInheritedProcessNodeOptions(boundary);
          }
          defineIndexProperty(pinnedArgs, 1, clonedOptions);
        } else {
          // Validate inherited `process.execArgv` and `process.env.NODE_OPTIONS`
          // without passing an explicit `execArgv` array (so process-level V8
          // flags like `--max-old-space-size` inherit cleanly via Node's native
          // `env->exec_argv()` without `ERR_WORKER_INVALID_EXEC_ARGV`).
          inspectInheritedProcessExecArgv(boundary);
          inspectInheritedProcessNodeOptions(boundary);
        }

        return nativeReflectConstruct(target, pinnedArgs, newTarget);
      };

      const workerProxy = new nativeProxy(
        origWorker,
        createNullProtoProxyHandler({
          construct: workerConstructTrap,
        }),
      );
      if (
        ctx.installGuardedAccessor(
          workerThreads,
          "Worker",
          workerProxy,
          "worker_threads.Worker",
        )
      ) {
        if (checkWorkerEval) {
          workerEvalActive = true;
        }
      }
      const workerProto = readOwnValue(origWorker as object, "prototype");
      if (isObjectLike(workerProto)) {
        ctx.patchPrototypeConstructor(
          workerProto,
          workerProxy,
          "worker_threads.Worker.prototype.constructor",
        );
      }
      if (nativeSyncBuiltinESMExports) {
        try {
          nativeSyncBuiltinESMExports();
        } catch {
          // Best-effort sync for pre-imported ESM worker_threads bindings
        }
      }
    }
  }

  // 4. process.dlopen native addon guard
  if (checkNativeAddons && nativeProcess && nativeDlopen) {
    const dlopenProxy = ctx.createBlockingFunctionProxy(
      nativeDlopen,
      "process.dlopen",
      "native_addon",
    );
    if (
      ctx.installGuardedAccessor(
        nativeProcess,
        "dlopen",
        dlopenProxy,
        "process.dlopen",
      )
    ) {
      nativeAddonsActive = true;
    }
  }

  return createHooksState(
    dataImportsActive,
    builtinsActive,
    nativeAddonsActive,
    workerEvalActive,
  );
}
