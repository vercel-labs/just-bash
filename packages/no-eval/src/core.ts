/**
 * Core runtime hardening engine for `no-eval`.
 *
 * Zero Node-only imports: works natively in Node.js, Bun, Deno, and Browsers.
 */

import {
  type AsyncContextStorage,
  createAsyncContextStorage,
} from "./async-context.js";
import {
  type InstallNoEvalOptions,
  type NoEvalAllowOptions,
  type NoEvalCallerAllowRule,
  type NoEvalLockHandle,
  type NoEvalPrepareStackTraceMode,
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";

// Capture native primordials before any patches are installed so our own
// patching, teardown, proxy forwarding, and CallSite sanitization cannot be
// subverted by mutating Array.prototype, Object.prototype, Set.prototype,
// Map.prototype, WeakMap.prototype, String.prototype, or RegExp.prototype.
const NativeArray = Array;
const nativeArrayIsArray = Array.isArray;
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeObjectCreate = Object.create;
const nativeObjectFreeze = Object.freeze;
const nativeObjectHasOwn: (obj: object, prop: PropertyKey) => boolean =
  typeof Object.hasOwn === "function"
    ? Object.hasOwn
    : (obj: object, prop: PropertyKey): boolean =>
        nativeReflectApply(Object.prototype.hasOwnProperty, obj, [prop]);
const nativeReflectApply = Reflect.apply;
const nativeReflectConstruct = Reflect.construct;
const nativeReflectDeleteProperty = Reflect.deleteProperty;
const nativeReflectDefineProperty = Reflect.defineProperty;
const nativeReflectSetPrototypeOf = Reflect.setPrototypeOf;
const nativeReflectOwnKeys = Reflect.ownKeys;
const nativeProxy = Proxy;
const nativeProxyRevocable = Proxy.revocable;
const nativeError = Error;
const nativeString = String;
const nativeSymbolToPrimitive = Symbol.toPrimitive;
const nativeCaptureStackTrace:
  | ((
      targetObject: object,
      constructorOpt?: (...args: never[]) => unknown,
    ) => void)
  | undefined =
  typeof Error.captureStackTrace === "function"
    ? Error.captureStackTrace.bind(Error)
    : undefined;
const nativeFunction = Function;
const nativeFunctionProto = Function.prototype;
const nativeObject = Object;
const nativeObjectProto = Object.prototype;
const nativeReflect = Reflect;
const NativeWeakMap = WeakMap;
const nativeWeakMapGet = WeakMap.prototype.get;
const nativeWeakMapSet = WeakMap.prototype.set;
const NativeSet = Set;
const nativeSetHas = Set.prototype.has;
const nativeSetAdd = Set.prototype.add;
const nativeSetDelete = Set.prototype.delete;
const nativeSetForEach = Set.prototype.forEach;
const nativeSetSizeGet = nativeGetOwnPropertyDescriptor(Set.prototype, "size")
  ?.get as ((this: ReadonlySet<unknown>) => number) | undefined;
const NativeMap = Map;
const nativeMapGet = Map.prototype.get;
const nativeMapSet = Map.prototype.set;
const nativeStringTrim = String.prototype.trim;
const nativeStringStartsWith = String.prototype.startsWith;
const nativeStringEndsWith = String.prototype.endsWith;
const nativeStringIncludes = String.prototype.includes;
const nativeStringIndexOf = String.prototype.indexOf;
const nativeStringLastIndexOf = String.prototype.lastIndexOf;
const nativeStringSlice = String.prototype.slice;
// biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp constructor and prototype methods/getters before user code can tamper with them
const NativeRegExp = RegExp;
// biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp prototype methods/getters before user code can tamper with them
const nativeRegExpExec = RegExp.prototype.exec;
const nativeRegExpGlobalGet = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp.prototype.global getter
  RegExp.prototype,
  "global",
)?.get as ((this: unknown) => boolean) | undefined;
const nativeRegExpStickyGet = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp.prototype.sticky getter
  RegExp.prototype,
  "sticky",
)?.get as ((this: unknown) => boolean) | undefined;
const nativeRegExpSourceGet = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp.prototype.source getter
  RegExp.prototype,
  "source",
)?.get as ((this: unknown) => string) | undefined;
const nativeRegExpFlagsGet = nativeGetOwnPropertyDescriptor(
  // biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp.prototype.flags getter
  RegExp.prototype,
  "flags",
)?.get as ((this: unknown) => string) | undefined;
const NativeDate = Date;
const nativeDateNow = Date.now;
const nativeDateToISOString = Date.prototype.toISOString;
const nativeMathFloor = Math.floor;
const nativeMathRandom = Math.random;
const nativeNumberIsFinite = Number.isFinite;
const nativeNumberToString = Number.prototype.toString;
const nativeCryptoRandomUUID: (() => string) | undefined =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID.bind(crypto)
    : undefined;
const nativeJsonStringify = JSON.stringify;
const nativeConsole = typeof console !== "undefined" ? console : undefined;
const nativeConsoleError =
  typeof nativeConsole?.error === "function" ? nativeConsole.error : undefined;
const nativePerformance =
  typeof performance !== "undefined" ? performance : undefined;
const nativePerformanceTimeOrigin = nativePerformance?.timeOrigin;
const nativePerformanceNow =
  typeof nativePerformance?.now === "function"
    ? nativePerformance.now.bind(nativePerformance)
    : undefined;

const EMPTY_ARGS: readonly unknown[] = nativeObjectFreeze([]);

export function safeHasOwn(obj: unknown, prop: PropertyKey): boolean {
  return isObjectLike(obj) && nativeObjectHasOwn(obj, prop);
}

export function safeCreateNullProtoObject(): Record<PropertyKey, unknown> {
  return nativeObjectCreate(null) as Record<PropertyKey, unknown>;
}

export function safeFreeze<T>(value: T): T {
  return nativeObjectFreeze(value);
}

export function safeDefineOwnProperty(
  target: object,
  prop: PropertyKey,
  value: unknown,
): void {
  nativeDefineProperty(
    target,
    prop,
    createNullProtoDataDescriptor(value, false, true, false),
  );
}

export function safeDefineOwnWritableProperty(
  target: object,
  prop: PropertyKey,
  value: unknown,
): void {
  nativeDefineProperty(
    target,
    prop,
    createNullProtoDataDescriptor(value, true, true, false),
  );
}

export function safeCopyConfigWithAllowCallers(
  base: ResolvedNoEvalConfig,
  allowCallers: readonly ResolvedCallerAllowRule[],
): ResolvedNoEvalConfig {
  const copy = nativeObjectCreate(null) as Record<PropertyKey, unknown>;
  const keys = nativeReflectOwnKeys(base);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    safeDefineOwnProperty(
      copy,
      k,
      k === "allowCallers"
        ? allowCallers
        : (base as unknown as Record<PropertyKey, unknown>)[k],
    );
  }
  return nativeObjectFreeze(copy) as unknown as ResolvedNoEvalConfig;
}

function readOwnOption<T extends object, K extends keyof T>(
  obj: T | undefined,
  key: K,
): T[K] | undefined {
  if (!obj || !nativeObjectHasOwn(obj, key)) {
    return undefined;
  }
  return obj[key];
}

/**
 * Create a frozen null-prototype ProxyHandler so mutations on
 * `Object.prototype` (e.g. `Object.prototype.get = ...`) are NEVER inherited
 * as Proxy traps that could expose raw wrapped targets.
 */
function createNullProtoProxyHandler<T extends object>(
  traps: ProxyHandler<T>,
): ProxyHandler<T> {
  const handler = nativeObjectCreate(null) as Record<PropertyKey, unknown>;
  const keys = nativeReflectOwnKeys(traps);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = (traps as Record<PropertyKey, unknown>)[key];
    if (value !== undefined) {
      nativeDefineProperty(
        handler,
        key,
        createNullProtoDataDescriptor(value, false, true, false),
      );
    }
  }
  return nativeObjectFreeze(handler) as ProxyHandler<T>;
}

export function safeCreateSet<T>(): Set<T> {
  return new NativeSet<T>();
}

export function safeSetHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return nativeReflectApply(
    nativeSetHas as (this: ReadonlySet<T>, v: T) => boolean,
    set,
    [value],
  );
}

export function safeSetAdd<T>(set: Set<T>, value: T): void {
  nativeReflectApply(nativeSetAdd as (this: Set<T>, v: T) => Set<T>, set, [
    value,
  ]);
}

export function safeSetDelete<T>(set: Set<T>, value: T): boolean {
  return nativeReflectApply(
    nativeSetDelete as (this: Set<T>, v: T) => boolean,
    set,
    [value],
  );
}

export function safeSetSize<T>(set: ReadonlySet<T>): number {
  if (nativeSetSizeGet) {
    return nativeReflectApply(nativeSetSizeGet, set, EMPTY_ARGS);
  }
  return set.size;
}

export interface ViolationStore {
  record(violation: NoEvalViolation): NoEvalViolation;
  getAll(): readonly NoEvalViolation[];
  clear(): void;
}

export function createViolationStore(
  maxSize: number = MAX_STORED_VIOLATIONS,
): ViolationStore {
  const items = new NativeArray<NoEvalViolation>();
  let emptyProbeCount = 0;

  return {
    record(violation: NoEvalViolation): NoEvalViolation {
      const frozen = nativeObjectFreeze(violation);
      const isEmptyProbe =
        safeHasOwn(frozen, "emptyProbe") && frozen.emptyProbe === true;
      if (items.length < maxSize) {
        safeArrayPush(items, frozen);
        if (isEmptyProbe) {
          emptyProbeCount += 1;
        }
        return frozen;
      }
      if (!isEmptyProbe && emptyProbeCount > 0) {
        for (let i = 0; i < items.length; i += 1) {
          const entry = items[i];
          if (safeHasOwn(entry, "emptyProbe") && entry.emptyProbe === true) {
            for (let j = i; j < items.length - 1; j += 1) {
              defineIndexProperty(items, j, items[j + 1]);
            }
            defineIndexProperty(items, items.length - 1, frozen);
            emptyProbeCount -= 1;
            break;
          }
        }
      }
      return frozen;
    },
    getAll(): readonly NoEvalViolation[] {
      return cloneArray(items);
    },
    clear(): void {
      items.length = 0;
      emptyProbeCount = 0;
    },
  };
}

export function safeSetToArray<T>(set: ReadonlySet<T>): T[] {
  const result = new NativeArray<T>();
  let idx = 0;
  nativeReflectApply(
    nativeSetForEach as (this: ReadonlySet<T>, cb: (value: T) => void) => void,
    set,
    [
      (value: T): void => {
        defineIndexProperty(result, idx++, value);
      },
    ],
  );
  return result;
}

function createSetFromArray<T>(items?: readonly T[]): Set<T> {
  const set = new NativeSet<T>();
  if (items) {
    for (let i = 0; i < items.length; i++) {
      safeSetAdd(set, items[i]);
    }
  }
  return set;
}

function safeSetsEqual<T>(
  left: ReadonlySet<T>,
  right: ReadonlySet<T>,
): boolean {
  if (safeSetSize(left) !== safeSetSize(right)) {
    return false;
  }
  let allMatch = true;
  nativeReflectApply(
    nativeSetForEach as (this: ReadonlySet<T>, cb: (value: T) => void) => void,
    left,
    [
      (value: T): void => {
        if (!safeSetHas(right, value)) {
          allMatch = false;
        }
      },
    ],
  );
  return allMatch;
}

function safeMapGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  return nativeReflectApply(
    nativeMapGet as (this: Map<K, V>, k: K) => V | undefined,
    map,
    [key],
  );
}

function safeMapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  nativeReflectApply(
    nativeMapSet as (this: Map<K, V>, k: K, v: V) => Map<K, V>,
    map,
    [key, value],
  );
}

function safeWeakMapGet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
): V | undefined {
  return nativeReflectApply(
    nativeWeakMapGet as (this: WeakMap<K, V>, k: K) => V | undefined,
    map,
    [key],
  );
}

function safeWeakMapSet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
  value: V,
): void {
  nativeReflectApply(
    nativeWeakMapSet as (this: WeakMap<K, V>, k: K, v: V) => WeakMap<K, V>,
    map,
    [key, value],
  );
}

/**
 * Maps user-created Proxy instances (from `new Proxy(...)` and
 * `Proxy.revocable(...)`) to their unwrapped underlying target so forwarding
 * proxies cannot disguise protected objects in `Object.*` / `Reflect.*` /
 * `__proto__` / `.constructor` guards.
 */
const proxyToTarget = new NativeWeakMap<object, object>();
let hasAliasedProtectedProxy = false;

function unwrapProxyTarget(value: unknown): unknown {
  if (!hasAliasedProtectedProxy || !isObjectLike(value)) {
    return value;
  }
  const mapped = safeWeakMapGet(proxyToTarget, value);
  return mapped !== undefined ? mapped : value;
}

function recordProxyTarget(proxyObj: object, target: object): void {
  const root = unwrapProxyTarget(target);
  if (isObjectLike(root)) {
    safeWeakMapSet(proxyToTarget, proxyObj, root);
    hasAliasedProtectedProxy = true;
  }
}

function createNullProtoDataDescriptor(
  value: unknown,
  writable: boolean,
  enumerable: boolean,
  configurable: boolean,
): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function createNullProtoAccessorDescriptor(
  get: (() => unknown) | undefined,
  set: ((value: unknown) => void) | undefined,
  enumerable: boolean,
  configurable: boolean,
): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.get = get;
  desc.set = set;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc;
}

function cloneDescriptorNullProto(
  descriptor: PropertyDescriptor | undefined,
): PropertyDescriptor | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (
    nativeObjectHasOwn(descriptor, "get") ||
    nativeObjectHasOwn(descriptor, "set")
  ) {
    return createNullProtoAccessorDescriptor(
      descriptor.get,
      descriptor.set,
      descriptor.enumerable === true,
      descriptor.configurable === true,
    );
  }
  return createNullProtoDataDescriptor(
    descriptor.value,
    descriptor.writable === true,
    descriptor.enumerable === true,
    descriptor.configurable === true,
  );
}

/**
 * Pure primordial backslash-to-slash normalizer using only captured
 * `String.prototype.indexOf` and `String.prototype.slice` (immune to
 * `String.prototype[Symbol.replace]` tampering).
 */
function replaceBackslashes(str: string): string {
  let idx = nativeReflectApply(nativeStringIndexOf, str, ["\\"]);
  if (idx === -1) {
    return str;
  }
  let result = "";
  let start = 0;
  while (idx !== -1) {
    result += nativeReflectApply(nativeStringSlice, str, [start, idx]);
    result += "/";
    start = idx + 1;
    idx = nativeReflectApply(nativeStringIndexOf, str, ["\\", start]);
  }
  result += nativeReflectApply(nativeStringSlice, str, [start]);
  return result;
}

/**
 * Pure primordial newline splitter using only captured `indexOf` and `slice`
 * (immune to `String.prototype[Symbol.split]` tampering).
 */
function splitLines(str: string): string[] {
  const out = new NativeArray<string>();
  let count = 0;
  let start = 0;
  let idx = nativeReflectApply(nativeStringIndexOf, str, ["\n", start]);
  while (idx !== -1) {
    defineIndexProperty(
      out,
      count++,
      nativeReflectApply(nativeStringSlice, str, [start, idx]),
    );
    start = idx + 1;
    idx = nativeReflectApply(nativeStringIndexOf, str, ["\n", start]);
  }
  defineIndexProperty(
    out,
    count,
    nativeReflectApply(nativeStringSlice, str, [start]),
  );
  return out;
}

export function cloneArray<T>(items: readonly T[]): T[] {
  const len = items.length;
  const copy = new NativeArray<T>(len);
  for (let i = 0; i < len; i++) {
    defineIndexProperty(copy, i, items[i]);
  }
  return copy;
}

function defineIndexProperty<T>(arr: T[], index: number, value: T): void {
  nativeDefineProperty(
    arr,
    index,
    createNullProtoDataDescriptor(value, true, true, true),
  );
}

export function safeArrayPush<T>(arr: T[], value: T): void {
  defineIndexProperty(arr, arr.length, value);
}

const MAX_STORED_VIOLATIONS = 1000;

/**
 * Default violation types permitted by `handle.allowEval()` / `allowCallers`
 * when `types` is omitted. Intentionally excludes `"tamper_attempt"` and
 * `"error_prepare_stack_trace"` so opted-out or allowlisted code cannot
 * unpatch global lockdown or disable V8 `CallSite` sanitization unless
 * explicitly listed in `types`.
 */
const DEFAULT_CODEGEN_VIOLATION_TYPES: ReadonlySet<NoEvalViolationType> =
  createSetFromArray<NoEvalViolationType>([
    "eval",
    "function_constructor",
    "async_function_constructor",
    "generator_function_constructor",
    "async_generator_function_constructor",
    "timer_string_eval",
    "shadow_realm",
    "webassembly",
  ]);

function resolveAllowTypes(
  types?: readonly NoEvalViolationType[],
): ReadonlySet<NoEvalViolationType> {
  if (types === undefined) {
    return DEFAULT_CODEGEN_VIOLATION_TYPES;
  }
  return createSetFromArray(types);
}

export interface ResolvedCallerAllowRule {
  // biome-ignore lint/style/noRestrictedGlobals: matches user-supplied RegExp caller patterns
  readonly pattern: RegExp | string;
  readonly types: ReadonlySet<NoEvalViolationType>;
  readonly match: "caller" | "stack";
}

function resolveCallerAllowRules(
  rules?: readonly NoEvalCallerAllowRule[],
): readonly ResolvedCallerAllowRule[] {
  if (!rules || rules.length === 0) {
    return [];
  }
  const resolved = new NativeArray<ResolvedCallerAllowRule>(rules.length);
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!isObjectLike(rule)) {
      throw new nativeError(
        "no-eval: allowCallers entries must be objects with a non-empty string or RegExp pattern",
      );
    }
    const rawPattern = readOwnOption(rule, "pattern");
    const rawTypes = readOwnOption(rule, "types");
    const rawMatch = readOwnOption(rule, "match");
    if (
      rawMatch !== undefined &&
      rawMatch !== "caller" &&
      rawMatch !== "stack"
    ) {
      throw new nativeError(
        `no-eval: allowCallers match must be "caller" or "stack"`,
      );
    }
    // biome-ignore lint/style/noRestrictedGlobals: matches user-supplied RegExp caller patterns
    let pattern: RegExp | string;
    if (typeof rawPattern === "string") {
      if (rawPattern.length === 0) {
        throw new nativeError(
          "no-eval: allowCallers string pattern must be non-empty",
        );
      }
      pattern = replaceBackslashes(rawPattern);
    } else if (isObjectLike(rawPattern)) {
      let source: string;
      let flags: string;
      try {
        if (!nativeRegExpSourceGet || !nativeRegExpFlagsGet) {
          throw new nativeError(
            "no-eval: RegExp intrinsics are unavailable for allowCallers",
          );
        }
        source = nativeReflectApply(
          nativeRegExpSourceGet,
          rawPattern,
          EMPTY_ARGS,
        );
        flags = nativeReflectApply(
          nativeRegExpFlagsGet,
          rawPattern,
          EMPTY_ARGS,
        );
      } catch {
        throw new nativeError(
          "no-eval: allowCallers pattern must be a non-empty string or RegExp",
        );
      }
      // Clone caller RegExp so frozen `/.../g` patterns work without mutating caller state.
      const cloned = new NativeRegExp(source, flags);
      if (nativeReflectApply(nativeRegExpExec, cloned, [""]) !== null) {
        throw new nativeError(
          "no-eval: allowCallers RegExp pattern must not match empty strings",
        );
      }
      cloned.lastIndex = 0;
      pattern = cloned;
    } else {
      throw new nativeError(
        "no-eval: allowCallers pattern must be a non-empty string or RegExp",
      );
    }
    const entry = nativeObjectCreate(null) as Record<string, unknown>;
    setOwnDataProperty(entry, "pattern", pattern);
    setOwnDataProperty(entry, "types", resolveAllowTypes(rawTypes));
    setOwnDataProperty(entry, "match", rawMatch ?? "caller");
    defineIndexProperty(
      resolved,
      i,
      nativeObjectFreeze(entry) as unknown as ResolvedCallerAllowRule,
    );
  }
  return nativeObjectFreeze(resolved);
}

function matchesCallerPattern(
  frame: string,
  // biome-ignore lint/style/noRestrictedGlobals: matches user-supplied RegExp caller patterns
  pattern: RegExp | string,
): boolean {
  if (typeof pattern === "string") {
    return nativeReflectApply(nativeStringIncludes, frame, [pattern]);
  }
  const isGlobal = nativeRegExpGlobalGet
    ? nativeReflectApply(nativeRegExpGlobalGet, pattern, EMPTY_ARGS)
    : false;
  const isSticky = nativeRegExpStickyGet
    ? nativeReflectApply(nativeRegExpStickyGet, pattern, EMPTY_ARGS)
    : false;
  if (isGlobal || isSticky) {
    pattern.lastIndex = 0;
  }
  return nativeReflectApply(nativeRegExpExec, pattern, [frame]) !== null;
}

function parseStackLines(rawStack: string, skipLeading = 0): string[] {
  const lines = splitLines(rawStack);
  const frames = new NativeArray<string>();
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = nativeReflectApply(nativeStringTrim, lines[i], EMPTY_ARGS);
    if (
      !trimmed ||
      trimmed === "Error" ||
      nativeReflectApply(nativeStringStartsWith, trimmed, ["Error:"])
    ) {
      continue;
    }
    const normalized = replaceBackslashes(trimmed);
    defineIndexProperty(frames, count++, normalized);
  }
  // JavaScriptCore / Bun inserts a synthetic `at unknown` Proxy dispatch frame
  // immediately before the actual caller frame.
  let start = skipLeading;
  while (start < count && frames[start] === "at unknown") {
    start++;
  }
  if (start === 0) {
    return frames;
  }
  const resultLen = count > start ? count - start : 0;
  const result = new NativeArray<string>(resultLen);
  for (let i = 0; i < resultLen; i++) {
    defineIndexProperty(result, i, frames[start + i]);
  }
  return result;
}

const SAFE_CALLSITE_METHODS = [
  "getTypeName",
  "getFunctionName",
  "getMethodName",
  "getFileName",
  "getScriptNameOrSourceURL",
  "getScriptHash",
  "getLineNumber",
  "getColumnNumber",
  "getEvalOrigin",
  "isToplevel",
  "isEval",
  "isNative",
  "isConstructor",
  "isAsync",
  "isPromiseAll",
  "getPromiseIndex",
  "getPosition",
  "getEnclosingLineNumber",
  "getEnclosingColumnNumber",
  "toString",
] as const;

/**
 * Read a CallSite method from the site or its CallSite prototype chain without
 * touching `Object.prototype` or invoking accessor getters.
 */
function readSafeCallSiteMethod(
  site: object,
  methodName: string,
): ((...a: unknown[]) => unknown) | undefined {
  let current: object | null = site;
  let depth = 0;
  while (current !== null && current !== nativeObjectProto && depth < 16) {
    depth++;
    const desc = nativeGetOwnPropertyDescriptor(current, methodName);
    if (desc !== undefined) {
      return safeHasOwn(desc, "value") && typeof desc.value === "function"
        ? (desc.value as (...a: unknown[]) => unknown)
        : undefined;
    }
    current = nativeGetPrototypeOf(current);
  }
  return undefined;
}

const callSiteToRaw = new NativeWeakMap<object, object>();

function resolveSanitizedRawCallSite(receiver: unknown): object | undefined {
  let current: unknown = receiver;
  while (isObjectLike(current)) {
    const raw = safeWeakMapGet(callSiteToRaw, current);
    if (raw !== undefined) {
      return raw;
    }
    current = nativeGetPrototypeOf(current);
  }
  return undefined;
}

/**
 * Shared frozen null-prototype prototype for all sanitized V8 CallSite facades.
 *
 * Pre-populating the 21 safe CallSite delegators + blocked `getFunction` /
 * `getThis` once at module load avoids per-frame `Object.defineProperty` loops
 * (~10x faster `new Error().stack`) while preserving compatibility with
 * Vite/Vitest `Object.getOwnPropertyNames(Object.getPrototypeOf(site))` and
 * `Object.create(site)` cloning without ever exposing the raw `CallSite`.
 *
 * Uses only saved native primordials so tampering with `Array.prototype`,
 * `Object.prototype`, `Function.prototype`, or `WeakMap.prototype` cannot
 * intercept raw CallSite objects.
 */
const SHARED_CALLSITE_PROTO: object = (() => {
  const proto = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    proto,
    "getFunction",
    createNullProtoDataDescriptor(
      (): undefined => undefined,
      false,
      true,
      false,
    ),
  );
  nativeDefineProperty(
    proto,
    "getThis",
    createNullProtoDataDescriptor(
      (): undefined => undefined,
      false,
      true,
      false,
    ),
  );
  for (let i = 0; i < SAFE_CALLSITE_METHODS.length; i++) {
    const methodName = SAFE_CALLSITE_METHODS[i];
    nativeDefineProperty(
      proto,
      methodName,
      createNullProtoDataDescriptor(
        function noEvalSafeCallSiteMethod(this: unknown): unknown {
          const rawSite = resolveSanitizedRawCallSite(this);
          if (rawSite === undefined) {
            return undefined;
          }
          const fn = readSafeCallSiteMethod(rawSite, methodName);
          if (fn === undefined) {
            return undefined;
          }
          return nativeReflectApply(fn, rawSite, EMPTY_ARGS);
        },
        false,
        true,
        false,
      ),
    );
  }
  return nativeObjectFreeze(proto);
})();

function sanitizeCallSite(site: unknown): unknown {
  if (!isObjectLike(site)) {
    return site;
  }
  const facade = nativeObjectCreate(SHARED_CALLSITE_PROTO) as object;
  safeWeakMapSet(callSiteToRaw, facade, site as object);
  return nativeObjectFreeze(facade);
}

type InternalPrepareMode = "none" | "native" | "structured";

let internalPrepareMode: InternalPrepareMode = "none";
const trustedPrepareStackTraceGetters = new NativeSet<() => unknown>();

const structuredStackFormatter = function noEvalStructuredFormatter(
  _err: unknown,
  structuredStackTrace: unknown,
): unknown {
  return structuredStackTrace;
};

function isTrustedPrepareStackTraceActive(): boolean {
  const desc = nativeGetOwnPropertyDescriptor(nativeError, "prepareStackTrace");
  return (
    desc !== undefined &&
    safeHasOwn(desc, "get") &&
    typeof desc.get === "function" &&
    safeSetHas(trustedPrepareStackTraceGetters, desc.get)
  );
}

function withInternalPrepareMode<T>(mode: InternalPrepareMode, fn: () => T): T {
  const previous = internalPrepareMode;
  internalPrepareMode = mode;
  // Temporarily ensure Error.stackTraceLimit is a numeric data property >= 64
  // (V8 ignores accessor properties for Error.stackTraceLimit, so we keep it
  // as a native data property and override it only during internal capture).
  let savedLimitDesc: PropertyDescriptor | undefined;
  let restoredLimit = false;
  if (mode !== "none") {
    const desc = nativeGetOwnPropertyDescriptor(nativeError, "stackTraceLimit");
    const needsOverride =
      !desc ||
      !nativeObjectHasOwn(desc, "value") ||
      typeof desc.value !== "number" ||
      !nativeNumberIsFinite(desc.value) ||
      desc.value < 64;
    if (needsOverride && (!desc || desc.configurable)) {
      savedLimitDesc = cloneDescriptorNullProto(desc);
      try {
        nativeDefineProperty(
          nativeError,
          "stackTraceLimit",
          createNullProtoDataDescriptor(64, true, true, true),
        );
        restoredLimit = true;
      } catch {
        // Non-extensible Error; proceed best-effort
      }
    }
  }
  try {
    return fn();
  } finally {
    if (restoredLimit) {
      try {
        if (savedLimitDesc) {
          nativeDefineProperty(nativeError, "stackTraceLimit", savedLimitDesc);
        } else {
          nativeReflectDeleteProperty(nativeError, "stackTraceLimit");
        }
      } catch {
        // Best-effort restoration
      }
    }
    internalPrepareMode = previous;
  }
}

function isUntrustedCallerLocation(fileName: string): boolean {
  if (
    fileName === "" ||
    fileName === "eval" ||
    fileName === "<anonymous>" ||
    nativeReflectApply(nativeStringIndexOf, fileName, ["\n"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, fileName, ["\r"]) !== -1 ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["data:"]) ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["blob:"]) ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["eval "])
  ) {
    return true;
  }
  return false;
}

/**
 * Extract an authentic location-only string (`<normalizedFile>:<line>:<col>`)
 * from a raw V8 `CallSite` without including attacker-controlled function names.
 * Returns `undefined` for pseudo-URLs (`data:`, `blob:`, `eval`, `<anonymous>`,
 * or newline-bearing names) so they can never match an `allowCallers` rule.
 */
function extractCallSiteLocation(site: unknown): string | undefined {
  if (!isObjectLike(site)) {
    return undefined;
  }
  const rawSite = site as object;
  let fileName: unknown;
  const getFileName = readSafeCallSiteMethod(rawSite, "getFileName");
  if (getFileName !== undefined) {
    fileName = nativeReflectApply(getFileName, site, EMPTY_ARGS);
  }
  if (typeof fileName !== "string" || fileName === "") {
    const getScriptName = readSafeCallSiteMethod(
      rawSite,
      "getScriptNameOrSourceURL",
    );
    if (getScriptName !== undefined) {
      fileName = nativeReflectApply(getScriptName, site, EMPTY_ARGS);
    }
  }
  if (typeof fileName !== "string" || isUntrustedCallerLocation(fileName)) {
    return undefined;
  }
  const normalizedFile = replaceBackslashes(fileName);
  let linePart = "";
  const getLineNumber = readSafeCallSiteMethod(rawSite, "getLineNumber");
  if (getLineNumber !== undefined) {
    const line = nativeReflectApply(getLineNumber, site, EMPTY_ARGS);
    if (typeof line === "number") {
      linePart = `:${line}`;
      const getColumnNumber = readSafeCallSiteMethod(
        rawSite,
        "getColumnNumber",
      );
      if (getColumnNumber !== undefined) {
        const col = nativeReflectApply(getColumnNumber, site, EMPTY_ARGS);
        if (typeof col === "number") {
          linePart += `:${col}`;
        }
      }
    }
  }
  return `${normalizedFile}${linePart}`;
}

/**
 * Strip attacker-controlled function names from a native stack frame line on
 * non-V8 engines (e.g. JSC/Bun or SpiderMonkey), retaining only the trailing
 * file/URL location.
 */
function extractLocationFromStackLine(line: string): string {
  // V8 / JSC format with function name: `at fnName (/path/to/file.js:10:5)`
  if (nativeReflectApply(nativeStringEndsWith, line, [")"])) {
    const openIdx = nativeReflectApply(nativeStringLastIndexOf, line, ["("]);
    if (openIdx !== -1) {
      return nativeReflectApply(nativeStringSlice, line, [
        openIdx + 1,
        line.length - 1,
      ]);
    }
  }
  // V8 / JSC anonymous/top-level format: `at /path/to/file.js:10:5`
  if (nativeReflectApply(nativeStringStartsWith, line, ["at "])) {
    const rest = nativeReflectApply(nativeStringSlice, line, [3]);
    if (
      nativeReflectApply(nativeStringIndexOf, rest, ["/"]) === -1 &&
      nativeReflectApply(nativeStringIndexOf, rest, [":"]) === -1
    ) {
      return "<anonymous>";
    }
    return rest;
  }
  // SpiderMonkey / Safari format: `fnName@https://host/file.js:10:5`
  const atIdx = nativeReflectApply(nativeStringLastIndexOf, line, ["@"]);
  if (atIdx !== -1) {
    return nativeReflectApply(nativeStringSlice, line, [atIdx + 1]);
  }
  return "<anonymous>";
}

function hasUntrustedExternalPrepareStackTrace(): boolean {
  let current: object | null = nativeError;
  let depth = 0;
  while (current !== null && depth < 64) {
    depth++;
    // Fail closed if Error's prototype chain contains any non-intrinsic object
    // (such as a Proxy on Error.__proto__ that can return undefined during
    // inspection and a forged formatter during Error.captureStackTrace!).
    if (
      current !== nativeError &&
      current !== nativeFunctionProto &&
      current !== nativeObjectProto
    ) {
      return true;
    }
    if (current === nativeError && isTrustedPrepareStackTraceActive()) {
      current = nativeGetPrototypeOf(current);
      continue;
    }
    const desc = nativeGetOwnPropertyDescriptor(current, "prepareStackTrace");
    if (desc !== undefined) {
      if (safeHasOwn(desc, "get") || safeHasOwn(desc, "set")) {
        return true;
      }
      if (safeHasOwn(desc, "value") && desc.value !== undefined) {
        return true;
      }
    }
    current = nativeGetPrototypeOf(current);
  }
  return current !== null;
}

function createCleanStackHolder(): { stack?: unknown } {
  const holder = nativeObjectCreate(null) as { stack?: unknown };
  nativeDefineProperty(
    holder,
    "name",
    createNullProtoDataDescriptor("Error", true, true, true),
  );
  nativeDefineProperty(
    holder,
    "message",
    createNullProtoDataDescriptor("", true, true, true),
  );
  return holder;
}

export function captureSafeStackString(): string | undefined {
  return withInternalPrepareMode("native", () => {
    const err = new nativeError();
    nativeDefineProperty(
      err,
      "name",
      createNullProtoDataDescriptor("Error", true, false, true),
    );
    nativeDefineProperty(
      err,
      "message",
      createNullProtoDataDescriptor("", true, false, true),
    );
    const raw = err.stack;
    return typeof raw === "string" ? raw : undefined;
  });
}

function captureExternalNativeStackLines(
  boundaryFn?: (...args: never[]) => unknown,
): string[] {
  if (nativeCaptureStackTrace && boundaryFn) {
    const raw = withInternalPrepareMode("native", () => {
      const holder = createCleanStackHolder();
      nativeCaptureStackTrace(holder, boundaryFn);
      return holder.stack;
    });
    if (typeof raw !== "string") {
      return [];
    }
    return parseStackLines(raw);
  }
  const raw = captureSafeStackString();
  if (typeof raw !== "string") {
    return [];
  }
  if (boundaryFn) {
    const nameDesc = nativeGetOwnPropertyDescriptor(boundaryFn, "name");
    const boundaryName =
      typeof nameDesc?.value === "string" && nameDesc.value.length > 0
        ? nameDesc.value
        : undefined;
    if (boundaryName !== undefined) {
      const allFrames = parseStackLines(raw, 0);
      for (let i = 0; i < allFrames.length; i++) {
        if (
          nativeReflectApply(nativeStringIndexOf, allFrames[i], [
            boundaryName,
          ]) !== -1
        ) {
          return parseStackLines(raw, i + 1);
        }
      }
    }
  }
  return parseStackLines(raw, 5);
}

/**
 * Capture authentic caller source locations for `allowCallers` matching.
 *
 * Always bypasses any user-assigned `Error.prepareStackTrace` (using V8's
 * internal structured CallSites when available, or stripping function names
 * from native stack lines on non-V8 engines) so neither custom stack
 * formatters nor spoofed function names can impersonate an allowlisted file.
 * Fails closed (`[]`) if trustworthy caller metadata cannot be obtained.
 */
function captureAuthenticCallerLocations(
  boundaryFn?: (...args: never[]) => unknown,
): Array<string | undefined> {
  if (hasUntrustedExternalPrepareStackTrace()) {
    return [];
  }

  if (
    isTrustedPrepareStackTraceActive() &&
    nativeCaptureStackTrace &&
    boundaryFn
  ) {
    const rawStructured = withInternalPrepareMode("structured", () => {
      const holder = createCleanStackHolder();
      nativeCaptureStackTrace(holder, boundaryFn);
      return holder.stack;
    });
    if (nativeArrayIsArray(rawStructured)) {
      const len = rawStructured.length;
      const locations = new NativeArray<string | undefined>(len);
      for (let i = 0; i < len; i++) {
        defineIndexProperty(
          locations,
          i,
          extractCallSiteLocation(rawStructured[i]),
        );
      }
      return locations;
    }
  }

  const lines = captureExternalNativeStackLines(boundaryFn);
  const len = lines.length;
  const locations = new NativeArray<string | undefined>(len);
  for (let i = 0; i < len; i++) {
    const loc = extractLocationFromStackLine(lines[i]);
    defineIndexProperty(
      locations,
      i,
      isUntrustedCallerLocation(loc) ? undefined : loc,
    );
  }
  return locations;
}

/**
 * Evaluate whether the current call site matches any `allowCallers` rule for
 * `type`. Only captures a stack trace when at least one rule covers `type`.
 */
export function isAllowedByCaller(
  type: NoEvalViolationType,
  rules: readonly ResolvedCallerAllowRule[],
  boundaryFn?: (...args: never[]) => unknown,
): boolean {
  if (rules.length === 0) {
    return false;
  }
  let hasCandidate = false;
  for (let i = 0; i < rules.length; i++) {
    if (safeSetHas(rules[i].types, type)) {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) {
    return false;
  }
  const locations = captureAuthenticCallerLocations(boundaryFn);
  if (locations.length === 0) {
    return false;
  }
  const immediateCaller = locations[0];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!safeSetHas(rule.types, type)) continue;
    if (rule.match === "caller") {
      if (
        immediateCaller !== undefined &&
        matchesCallerPattern(immediateCaller, rule.pattern)
      ) {
        return true;
      }
    } else {
      for (let j = 0; j < locations.length; j++) {
        const frameLoc = locations[j];
        if (
          frameLoc !== undefined &&
          matchesCallerPattern(frameLoc, rule.pattern)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function getSafeTimestamp(): number {
  if (
    typeof nativePerformanceTimeOrigin === "number" &&
    typeof nativePerformanceNow === "function"
  ) {
    const candidate = nativeMathFloor(
      nativePerformanceTimeOrigin + nativePerformanceNow(),
    );
    if (nativeNumberIsFinite(candidate)) {
      return candidate;
    }
  }
  const fallback = nativeDateNow();
  return nativeNumberIsFinite(fallback) ? fallback : 0;
}

const UUID_TEMPLATE = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx";

export function generateExecutionId(): string {
  if (nativeCryptoRandomUUID) {
    try {
      return nativeCryptoRandomUUID();
    } catch {
      // Fall through to primordial Math.random UUID v4 generator
    }
  }
  let out = "";
  for (let i = 0; i < UUID_TEMPLATE.length; i++) {
    const c = UUID_TEMPLATE[i];
    if (c === "x" || c === "y") {
      const r = (nativeMathRandom() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      out += nativeReflectApply(nativeNumberToString, v, [16]);
    } else {
      out += c;
    }
  }
  return out;
}

export function captureImmediateCaller(
  boundaryFn?: StackBoundaryFn,
): string | undefined {
  const frames = captureExternalNativeStackLines(boundaryFn);
  return frames.length > 0 ? frames[0] : undefined;
}

/**
 * Unmistakable grep- and alert-friendly prefix prepended to every structured
 * violation log line emitted by `no-eval`.
 */
export const NO_EVAL_LOG_PREFIX: string = "[NO_EVAL_VIOLATION]";

function setOwnDataProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  nativeDefineProperty(
    target,
    key,
    createNullProtoDataDescriptor(value, true, true, true),
  );
}

function isViolationEmptyProbe(violation: NoEvalViolation): boolean {
  return safeHasOwn(violation, "emptyProbe") && violation.emptyProbe === true;
}

/**
 * Format a violation as a single grep-friendly, JSON-parseable alert line:
 * `[NO_EVAL_VIOLATION] {"event":"no_eval_violation",...}`
 *
 * Uses captured native `JSON.stringify`, `Date`, `Date.prototype.toISOString`,
 * `Object.hasOwn`, and a null-prototype payload so tampering with
 * `JSON.stringify`, `Date.prototype.toJSON`, or `Object.prototype` cannot
 * corrupt or suppress alerts.
 */
export function formatNoEvalViolationLog(
  violation: NoEvalViolation,
  mode: "block" | "audit",
): string {
  const payload = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(payload, "event", "no_eval_violation");
  setOwnDataProperty(payload, "mode", mode);
  setOwnDataProperty(payload, "type", violation.type);
  setOwnDataProperty(payload, "path", violation.path);
  if (safeHasOwn(violation, "caller") && violation.caller !== undefined) {
    setOwnDataProperty(payload, "caller", violation.caller);
  }
  setOwnDataProperty(payload, "message", violation.message);
  const safeMs = nativeNumberIsFinite(violation.timestamp)
    ? violation.timestamp
    : nativeDateNow();
  const isoTimestamp = nativeReflectApply(
    nativeDateToISOString,
    new NativeDate(safeMs),
    EMPTY_ARGS,
  );
  setOwnDataProperty(payload, "timestamp", isoTimestamp);
  if (
    safeHasOwn(violation, "executionId") &&
    violation.executionId !== undefined
  ) {
    setOwnDataProperty(payload, "executionId", violation.executionId);
  }
  if (isViolationEmptyProbe(violation)) {
    setOwnDataProperty(payload, "emptyProbe", true);
  }
  if (safeHasOwn(violation, "stack") && violation.stack !== undefined) {
    setOwnDataProperty(payload, "stack", violation.stack);
  }
  return `${NO_EVAL_LOG_PREFIX} ${nativeJsonStringify(payload)}`;
}

export function emitNoEvalViolationLog(
  violation: NoEvalViolation,
  mode: "block" | "audit",
  config: Pick<
    ResolvedNoEvalConfig,
    "logViolations" | "logEmptyProbes" | "logger"
  >,
): void {
  if (!config.logViolations) {
    return;
  }
  if (isViolationEmptyProbe(violation) && !config.logEmptyProbes) {
    return;
  }
  const line = formatNoEvalViolationLog(violation, mode);
  if (typeof config.logger === "function") {
    try {
      nativeReflectApply(config.logger, undefined, [line, violation]);
      return;
    } catch {
      // Custom logger failed — fall through to captured native console.error
      // so [NO_EVAL_VIOLATION] alerts are never silently suppressed.
    }
  }
  if (nativeConsoleError && nativeConsole) {
    try {
      nativeReflectApply(nativeConsoleError, nativeConsole, [line]);
    } catch {
      // Best-effort alert emission
    }
  }
}

export interface ResolvedNoEvalConfig {
  readonly enabled: boolean;
  readonly auditMode: boolean;
  readonly onViolation?: (violation: NoEvalViolation) => void;
  readonly excludeViolationTypes: ReadonlySet<NoEvalViolationType>;
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly prepareStackTrace: NoEvalPrepareStackTraceMode;
  readonly logViolations: boolean;
  readonly logEmptyProbes: boolean;
  readonly logger?: (line: string, violation: NoEvalViolation) => void;
  readonly allowOptOut: boolean;
  readonly allowCallers: readonly ResolvedCallerAllowRule[];
}

export function resolveNoEvalConfig(
  options?: InstallNoEvalOptions & { enabled?: boolean },
): ResolvedNoEvalConfig {
  const cfg = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(cfg, "enabled", readOwnOption(options, "enabled") ?? true);
  setOwnDataProperty(
    cfg,
    "auditMode",
    readOwnOption(options, "auditMode") ?? false,
  );
  setOwnDataProperty(cfg, "onViolation", readOwnOption(options, "onViolation"));
  setOwnDataProperty(
    cfg,
    "excludeViolationTypes",
    createSetFromArray(readOwnOption(options, "excludeViolationTypes")),
  );
  setOwnDataProperty(
    cfg,
    "blockStringTimers",
    readOwnOption(options, "blockStringTimers") ?? true,
  );
  setOwnDataProperty(
    cfg,
    "blockShadowRealm",
    readOwnOption(options, "blockShadowRealm") ?? true,
  );
  setOwnDataProperty(
    cfg,
    "blockWebAssembly",
    readOwnOption(options, "blockWebAssembly") ?? false,
  );
  setOwnDataProperty(
    cfg,
    "prepareStackTrace",
    readOwnOption(options, "prepareStackTrace") ?? "sanitize",
  );
  setOwnDataProperty(
    cfg,
    "logViolations",
    readOwnOption(options, "logViolations") ?? true,
  );
  setOwnDataProperty(
    cfg,
    "logEmptyProbes",
    readOwnOption(options, "logEmptyProbes") ?? false,
  );
  setOwnDataProperty(cfg, "logger", readOwnOption(options, "logger"));
  setOwnDataProperty(
    cfg,
    "allowOptOut",
    readOwnOption(options, "allowOptOut") ?? true,
  );
  setOwnDataProperty(
    cfg,
    "allowCallers",
    resolveCallerAllowRules(readOwnOption(options, "allowCallers")),
  );
  return nativeObjectFreeze(cfg) as unknown as ResolvedNoEvalConfig;
}

function callerRulesEqual(
  left: readonly ResolvedCallerAllowRule[],
  right: readonly ResolvedCallerAllowRule[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (a.match !== b.match) return false;
    if (typeof a.pattern !== typeof b.pattern) return false;
    if (typeof a.pattern === "string") {
      if (a.pattern !== b.pattern) return false;
    } else if (typeof b.pattern !== "string") {
      const aSource = nativeRegExpSourceGet
        ? nativeReflectApply(nativeRegExpSourceGet, a.pattern, EMPTY_ARGS)
        : a.pattern.source;
      const bSource = nativeRegExpSourceGet
        ? nativeReflectApply(nativeRegExpSourceGet, b.pattern, EMPTY_ARGS)
        : b.pattern.source;
      const aFlags = nativeRegExpFlagsGet
        ? nativeReflectApply(nativeRegExpFlagsGet, a.pattern, EMPTY_ARGS)
        : a.pattern.flags;
      const bFlags = nativeRegExpFlagsGet
        ? nativeReflectApply(nativeRegExpFlagsGet, b.pattern, EMPTY_ARGS)
        : b.pattern.flags;
      if (aSource !== bSource || aFlags !== bFlags) {
        return false;
      }
    }
    if (!safeSetsEqual(a.types, b.types)) return false;
  }
  return true;
}

export function configsEqual(
  left: ResolvedNoEvalConfig,
  right: ResolvedNoEvalConfig,
): boolean {
  if (
    left.enabled !== right.enabled ||
    left.auditMode !== right.auditMode ||
    left.onViolation !== right.onViolation ||
    left.blockStringTimers !== right.blockStringTimers ||
    left.blockShadowRealm !== right.blockShadowRealm ||
    left.blockWebAssembly !== right.blockWebAssembly ||
    left.prepareStackTrace !== right.prepareStackTrace ||
    left.logViolations !== right.logViolations ||
    left.logEmptyProbes !== right.logEmptyProbes ||
    left.logger !== right.logger ||
    left.allowOptOut !== right.allowOptOut
  ) {
    return false;
  }
  if (!safeSetsEqual(left.excludeViolationTypes, right.excludeViolationTypes)) {
    return false;
  }
  return callerRulesEqual(left.allowCallers, right.allowCallers);
}

export type FeatureFlag =
  | "blockStringTimers"
  | "blockShadowRealm"
  | "blockWebAssembly";

export interface PatchFeatureSet {
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly prepareStackTrace: NoEvalPrepareStackTraceMode;
}

export type StackBoundaryFn = (...args: never[]) => unknown;

export interface RecordViolationMeta {
  readonly boundaryFn?: StackBoundaryFn;
  readonly emptyProbe?: boolean;
  readonly mode?: "block" | "audit";
}

export interface PatchController {
  isActive(): boolean;
  shouldBlock(type: NoEvalViolationType, boundaryFn?: StackBoundaryFn): boolean;
  shouldAudit(type: NoEvalViolationType, boundaryFn?: StackBoundaryFn): boolean;
  isFeatureEnabled(feature: FeatureFlag): boolean;
  getPrepareStackTraceMode(): NoEvalPrepareStackTraceMode;
  shouldSanitizePrepareStackTrace?(boundaryFn?: StackBoundaryFn): boolean;
  isOptOutActive?(): boolean;
  runWithoutOptOut?<T>(fn: () => T): T;
  hasConcurrentEnforcingScope?(): boolean;
  recordViolation(
    type: NoEvalViolationType,
    path: string,
    message: string,
    meta?: RecordViolationMeta,
  ): NoEvalViolation;
}

interface OriginalDescriptorEntry {
  readonly target: object;
  readonly prop: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
  readonly getUpdatedValue?: () => { modified: boolean; value: unknown };
}

export interface AppliedPatchSession {
  readonly patchFailures: readonly string[];
  isTampered(): boolean;
  ensureWebAssemblyPatched(): void;
  ensureShadowRealmPatched(): void;
  ensureStringTimersPatched(): void;
  ensureErrorPrepareStackTracePatched(): void;
  restore(): void;
}

function isObjectLike(value: unknown): value is object {
  return (
    (typeof value === "object" || typeof value === "function") && value !== null
  );
}

/**
 * Coerce a property key once to a primitive `string | symbol` so stateful
 * `toString()` / `[Symbol.toPrimitive]()` objects cannot bypass property
 * allow/deny checks via TOCTOU.
 */
function toPropertyKey(value: unknown): PropertyKey {
  if (typeof value === "string" || typeof value === "symbol") {
    return value;
  }
  if (isObjectLike(value)) {
    const toPrim = (value as Record<PropertyKey, unknown>)[
      nativeSymbolToPrimitive
    ];
    if (typeof toPrim === "function") {
      const prim = nativeReflectApply(
        toPrim as (hint: string) => unknown,
        value,
        ["string"],
      );
      if (typeof prim === "symbol") {
        return prim;
      }
      return nativeString(prim);
    }
  }
  return nativeString(value);
}

function getFunctionFamilyPrototypes(): {
  asyncFnProto: object | null;
  genFnProto: object | null;
  asyncGenFnProto: object | null;
} {
  let asyncFnProto: object | null = null;
  let genFnProto: object | null = null;
  let asyncGenFnProto: object | null = null;

  try {
    const proto = nativeGetPrototypeOf(async () => {});
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      asyncFnProto = proto;
    }
  } catch {
    // Environment does not support async functions
  }

  try {
    const proto = nativeGetPrototypeOf(function* () {});
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      genFnProto = proto;
    }
  } catch {
    // Environment does not support generator functions
  }

  try {
    const proto = nativeGetPrototypeOf(async function* () {});
    if (
      isObjectLike(proto) &&
      proto !== nativeFunctionProto &&
      proto !== asyncFnProto &&
      proto !== genFnProto
    ) {
      asyncGenFnProto = proto;
    }
  } catch {
    // Environment does not support async generator functions
  }

  return { asyncFnProto, genFnProto, asyncGenFnProto };
}

function readOwnValue(target: object, prop: PropertyKey): unknown {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  if (!desc) {
    return (target as Record<PropertyKey, unknown>)[prop];
  }
  if ("value" in desc) {
    return desc.value;
  }
  if (typeof desc.get === "function") {
    return nativeReflectApply(desc.get, target, []);
  }
  return undefined;
}

function isEmptyFunctionProbe(
  violationType: NoEvalViolationType,
  args: readonly unknown[],
): boolean {
  if (
    violationType !== "function_constructor" &&
    violationType !== "async_function_constructor" &&
    violationType !== "generator_function_constructor" &&
    violationType !== "async_generator_function_constructor"
  ) {
    return false;
  }
  if (args.length === 0) {
    return true;
  }
  if (args.length === 1 && typeof args[0] === "string") {
    return nativeReflectApply(nativeStringTrim, args[0], EMPTY_ARGS) === "";
  }
  return false;
}

function createBlockingFunctionProxy<T extends (...args: unknown[]) => unknown>(
  original: T,
  path: string,
  violationType: NoEvalViolationType,
  controller: PatchController,
  featureGate?: FeatureFlag,
  prototypeOverride?: object,
): T {
  const isGatedEnabled = (): boolean =>
    featureGate === undefined || controller.isFeatureEnabled(featureGate);

  const applyTrap = function noEvalApplyTrap(
    target: T,
    thisArg: unknown,
    args: unknown[],
  ): unknown {
    if (
      controller.isActive() &&
      isGatedEnabled() &&
      controller.shouldBlock(violationType, applyTrap as StackBoundaryFn)
    ) {
      const message = `${path} is blocked by no-eval`;
      const violation = controller.recordViolation(
        violationType,
        path,
        message,
        {
          boundaryFn: applyTrap as StackBoundaryFn,
          emptyProbe: isEmptyFunctionProbe(violationType, args),
          mode: "block",
        },
      );
      throw new NoEvalViolationError(message, violation);
    }
    if (
      controller.isActive() &&
      isGatedEnabled() &&
      controller.shouldAudit(violationType, applyTrap as StackBoundaryFn)
    ) {
      controller.recordViolation(
        violationType,
        path,
        `${path} called (audit mode)`,
        {
          boundaryFn: applyTrap as StackBoundaryFn,
          emptyProbe: isEmptyFunctionProbe(violationType, args),
          mode: "audit",
        },
      );
    }
    return nativeReflectApply(target, thisArg, args);
  };

  const constructTrap = function noEvalConstructTrap(
    target: T,
    args: unknown[],
    newTarget: (...ctorArgs: unknown[]) => unknown,
  ): object {
    if (
      controller.isActive() &&
      isGatedEnabled() &&
      controller.shouldBlock(violationType, constructTrap as StackBoundaryFn)
    ) {
      const message = `${path} constructor is blocked by no-eval`;
      const violation = controller.recordViolation(
        violationType,
        path,
        message,
        {
          boundaryFn: constructTrap as StackBoundaryFn,
          emptyProbe: isEmptyFunctionProbe(violationType, args),
          mode: "block",
        },
      );
      throw new NoEvalViolationError(message, violation);
    }
    if (
      controller.isActive() &&
      isGatedEnabled() &&
      controller.shouldAudit(violationType, constructTrap as StackBoundaryFn)
    ) {
      controller.recordViolation(
        violationType,
        path,
        `${path} constructor called (audit mode)`,
        {
          boundaryFn: constructTrap as StackBoundaryFn,
          emptyProbe: isEmptyFunctionProbe(violationType, args),
          mode: "audit",
        },
      );
    }
    return nativeReflectConstruct(target, args, newTarget);
  };

  const traps: ProxyHandler<T> = {
    apply: applyTrap,
    construct: constructTrap,
  };

  if (prototypeOverride !== undefined) {
    traps.getPrototypeOf = () => prototypeOverride;
  }

  return new nativeProxy(original, createNullProtoProxyHandler(traps));
}

/**
 * Apply all `no-eval` runtime patches.
 *
 * When `permanent` is `true`, descriptors are made non-configurable where
 * supported and no restoration state is retained.
 * When `permanent` is `false`, all descriptors stay `configurable: true` and
 * `session.restore()` cleanly restores every original descriptor.
 */
export function applyNoEvalPatches(
  controller: PatchController,
  initialFeatures: PatchFeatureSet,
  permanent: boolean,
  auditMode = false,
): AppliedPatchSession {
  // Hard-lock descriptors (configurable: false / writable: false) only for
  // permanent enforcing lockdown. Permanent `auditMode: true` (`no-eval/audit`)
  // keeps descriptors configurable & writable so polyfills and instrumentation
  // remain genuinely observational.
  const hardLock = permanent && !auditMode;
  let sessionTampered = false;
  const originals: OriginalDescriptorEntry[] = [];
  const originalPrototypes: Array<{
    target: object;
    prototype: object | null;
  }> = [];
  const patchFailures: string[] = [];
  const structuralProtectedTargets = new NativeSet<object>();
  const protectedProperties = new NativeMap<object, Set<PropertyKey>>();
  // Well-known lazily-patched globals so Proxy tracking can ignore ordinary
  // user objects (zero WeakMap allocations) without missing aliases created
  // before a lazy feature (e.g. WebAssembly or ShadowRealm) is activated.
  const lazyProtectedTargets = new NativeSet<object>();
  const addLazyProtectedTarget = (value: unknown): void => {
    if (isObjectLike(value)) {
      safeSetAdd(lazyProtectedTargets, value);
    }
  };
  addLazyProtectedTarget(readOwnValue(globalThis, "setTimeout"));
  addLazyProtectedTarget(readOwnValue(globalThis, "setInterval"));
  const lazyShadowRealm = readOwnValue(globalThis, "ShadowRealm");
  if (typeof lazyShadowRealm === "function") {
    addLazyProtectedTarget(lazyShadowRealm);
    addLazyProtectedTarget(
      readOwnValue(lazyShadowRealm as object, "prototype"),
    );
  }
  const lazyWasm = readOwnValue(globalThis, "WebAssembly");
  if (isObjectLike(lazyWasm)) {
    addLazyProtectedTarget(lazyWasm);
    for (const wasmKey of ["Module", "Instance"] as const) {
      const wasmCtor = readOwnValue(lazyWasm, wasmKey);
      if (typeof wasmCtor === "function") {
        addLazyProtectedTarget(wasmCtor);
        addLazyProtectedTarget(readOwnValue(wasmCtor as object, "prototype"));
      }
    }
  }

  const recordProtectedProxyAlias = (
    proxyObj: object,
    target: object,
  ): void => {
    const root = unwrapProxyTarget(target);
    if (!isObjectLike(root)) {
      return;
    }
    if (
      safeSetHas(structuralProtectedTargets, root) ||
      safeMapGet(protectedProperties, root) !== undefined ||
      safeSetHas(lazyProtectedTargets, root)
    ) {
      recordProxyTarget(proxyObj, root);
    }
  };

  const addProtectedTarget = (target: object): void => {
    safeSetAdd(structuralProtectedTargets, target);
  };

  const addProtectedProperty = (target: object, prop: PropertyKey): void => {
    let props = safeMapGet(protectedProperties, target);
    if (!props) {
      props = new NativeSet<PropertyKey>();
      safeMapSet(protectedProperties, target, props);
    }
    safeSetAdd(props, prop);
  };

  const isTargetProtected = (value: unknown): boolean => {
    if (!isObjectLike(value)) return false;
    if (safeSetHas(structuralProtectedTargets, value)) return true;
    const unwrapped = unwrapProxyTarget(value);
    return (
      unwrapped !== value &&
      isObjectLike(unwrapped) &&
      safeSetHas(structuralProtectedTargets, unwrapped)
    );
  };

  const getProtectedProps = (value: unknown): Set<PropertyKey> | undefined => {
    if (!isObjectLike(value)) return undefined;
    const direct = safeMapGet(protectedProperties, value);
    if (direct) return direct;
    const unwrapped = unwrapProxyTarget(value);
    if (unwrapped !== value && isObjectLike(unwrapped)) {
      return safeMapGet(protectedProperties, unwrapped);
    }
    return undefined;
  };

  const recordOriginal = (
    target: object,
    prop: PropertyKey,
    descriptor: PropertyDescriptor | undefined,
    getUpdatedValue?: () => { modified: boolean; value: unknown },
  ): void => {
    if (!permanent) {
      safeArrayPush(originals, {
        target,
        prop,
        descriptor: cloneDescriptorNullProto(descriptor),
        getUpdatedValue,
      });
    }
  };

  const recordOriginalPrototype = (
    target: object,
    prototype: object | null,
  ): void => {
    if (!permanent) {
      safeArrayPush(originalPrototypes, { target, prototype });
    }
  };

  const installGuardedAccessor = (
    target: object,
    prop: string,
    proxyValue: unknown,
    path: string,
    featureGate?: FeatureFlag | (() => boolean),
  ): boolean => {
    const isGateActive = (): boolean =>
      featureGate === undefined
        ? true
        : typeof featureGate === "function"
          ? featureGate()
          : controller.isFeatureEnabled(featureGate);
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(target, prop);
      if (originalDescriptor && !originalDescriptor.configurable) {
        safeArrayPush(patchFailures, path);
        return false;
      }
      let fallbackValue = readOwnValue(target, prop);
      let fallbackModified = false;
      let assignedWhenUnblocked = false;

      recordOriginal(target, prop, originalDescriptor, () => ({
        modified: fallbackModified,
        value: fallbackValue,
      }));
      addProtectedProperty(target, prop);

      const guardedSet = function noEvalAccessorSet(value: unknown): void {
        const gated = isGateActive();
        // Assigning the exact proxy or original native timer back to
        // `globalThis.setTimeout` / `setInterval` (e.g. Vitest's
        // `withSafeTimers` RPC flush) is a safe no-op while active because our
        // getter continues to return `proxyValue`. Any other value is blocked.
        if (
          featureGate === "blockStringTimers" &&
          !assignedWhenUnblocked &&
          (value === proxyValue || value === fallbackValue)
        ) {
          return;
        }
        if (
          controller.isActive() &&
          gated &&
          controller.shouldBlock(
            "tamper_attempt",
            guardedSet as StackBoundaryFn,
          )
        ) {
          const message = `${path} modification is blocked by no-eval`;
          const violation = controller.recordViolation(
            "tamper_attempt",
            path,
            message,
            { boundaryFn: guardedSet as StackBoundaryFn, mode: "block" },
          );
          throw new NoEvalViolationError(message, violation);
        }
        if (
          controller.isActive() &&
          gated &&
          controller.shouldAudit(
            "tamper_attempt",
            guardedSet as StackBoundaryFn,
          )
        ) {
          controller.recordViolation(
            "tamper_attempt",
            path,
            `${path} modification attempted (audit mode)`,
            { boundaryFn: guardedSet as StackBoundaryFn, mode: "audit" },
          );
          fallbackValue = value;
          fallbackModified = true;
          assignedWhenUnblocked = true;
          return;
        }
        if (!hardLock) {
          fallbackValue = value;
          fallbackModified = true;
          if (controller.isActive() && gated) {
            assignedWhenUnblocked = true;
          }
        }
      };

      nativeDefineProperty(
        target,
        prop,
        createNullProtoAccessorDescriptor(
          () => {
            if (controller.isActive() && isGateActive()) {
              // Expose unblocked assignments (audit mode or explicit
              // `tamper_attempt` exclusion) ONLY inside non-blocking scopes;
              // overlapping enforcing scopes must always receive the proxy.
              if (
                assignedWhenUnblocked &&
                !controller.shouldBlock("tamper_attempt")
              ) {
                return fallbackValue;
              }
              return proxyValue;
            }
            return fallbackValue;
          },
          guardedSet,
          originalDescriptor?.enumerable ?? false,
          !hardLock,
        ),
      );
      return true;
    } catch {
      safeArrayPush(patchFailures, path);
      return false;
    }
  };

  // 1. Capture Function-family constructors before patching `.prototype.constructor`
  const { asyncFnProto, genFnProto, asyncGenFnProto } =
    getFunctionFamilyPrototypes();
  const rawEval = readOwnValue(globalThis, "eval");
  const rawFunction = readOwnValue(globalThis, "Function") ?? nativeFunction;
  const rawAsyncFunction = asyncFnProto
    ? readOwnValue(asyncFnProto, "constructor")
    : undefined;
  const rawGeneratorFunction = genFnProto
    ? readOwnValue(genFnProto, "constructor")
    : undefined;
  const rawAsyncGeneratorFunction = asyncGenFnProto
    ? readOwnValue(asyncGenFnProto, "constructor")
    : undefined;

  // 2. Build blocking proxies for eval & all 4 Function-family constructors
  const evalProxy =
    typeof rawEval === "function"
      ? createBlockingFunctionProxy(
          rawEval as (...args: unknown[]) => unknown,
          "globalThis.eval",
          "eval",
          controller,
        )
      : undefined;

  const functionProxy =
    typeof rawFunction === "function"
      ? createBlockingFunctionProxy(
          rawFunction as (...args: unknown[]) => unknown,
          "globalThis.Function",
          "function_constructor",
          controller,
        )
      : undefined;

  const asyncFunctionProxy =
    typeof rawAsyncFunction === "function"
      ? createBlockingFunctionProxy(
          rawAsyncFunction as (...args: unknown[]) => unknown,
          "AsyncFunction",
          "async_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  const generatorFunctionProxy =
    typeof rawGeneratorFunction === "function"
      ? createBlockingFunctionProxy(
          rawGeneratorFunction as (...args: unknown[]) => unknown,
          "GeneratorFunction",
          "generator_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  const asyncGeneratorFunctionProxy =
    typeof rawAsyncGeneratorFunction === "function"
      ? createBlockingFunctionProxy(
          rawAsyncGeneratorFunction as (...args: unknown[]) => unknown,
          "AsyncGeneratorFunction",
          "async_generator_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  // 3. Patch globalThis.eval and globalThis.Function
  if (evalProxy !== undefined) {
    installGuardedAccessor(globalThis, "eval", evalProxy, "globalThis.eval");
    addProtectedTarget(rawEval as object);
    addProtectedTarget(evalProxy as object);
  }
  if (functionProxy !== undefined) {
    installGuardedAccessor(
      globalThis,
      "Function",
      functionProxy,
      "globalThis.Function",
    );
    addProtectedTarget(rawFunction as object);
    addProtectedTarget(functionProxy as object);
    addProtectedProperty(rawFunction as object, "prototype");
    addProtectedProperty(functionProxy as object, "prototype");
  }

  // 4. Patch all 4 Function-family `.prototype.constructor` chains
  const patchPrototypeConstructor = (
    prototype: object,
    proxyCtor: unknown,
    path: string,
  ): void => {
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        prototype,
        "constructor",
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        safeArrayPush(patchFailures, path);
        return;
      }
      let fallbackValue = readOwnValue(prototype, "constructor");
      let fallbackModified = false;
      let assignedWhenUnblocked = false;
      recordOriginal(prototype, "constructor", originalDescriptor, () => ({
        modified: fallbackModified,
        value: fallbackValue,
      }));
      addProtectedProperty(prototype, "constructor");
      addProtectedTarget(prototype);

      const ctorSet = function noEvalCtorSet(
        this: unknown,
        value: unknown,
      ): void {
        const unwrapped = unwrapProxyTarget(this);
        const targetProtectedProps = getProtectedProps(unwrapped);
        const isProtectedReceiver =
          unwrapped === prototype ||
          isTargetProtected(unwrapped) ||
          (targetProtectedProps !== undefined &&
            safeSetHas(targetProtectedProps, "constructor"));

        // Preserve legitimate subclass / instance `this.constructor = ...`
        // assignments ONLY when receiver (after unwrapping proxies) is not a
        // protected prototype or target.
        if (!isProtectedReceiver && isObjectLike(this)) {
          nativeDefineProperty(
            this,
            "constructor",
            createNullProtoDataDescriptor(value, true, true, true),
          );
          return;
        }
        if (
          controller.isActive() &&
          controller.shouldBlock("tamper_attempt", ctorSet as StackBoundaryFn)
        ) {
          const message = `${path} modification is blocked by no-eval`;
          const violation = controller.recordViolation(
            "tamper_attempt",
            path,
            message,
            { boundaryFn: ctorSet as StackBoundaryFn, mode: "block" },
          );
          throw new NoEvalViolationError(message, violation);
        }
        if (
          controller.isActive() &&
          controller.shouldAudit("tamper_attempt", ctorSet as StackBoundaryFn)
        ) {
          controller.recordViolation(
            "tamper_attempt",
            path,
            `${path} modification attempted (audit mode)`,
            { boundaryFn: ctorSet as StackBoundaryFn, mode: "audit" },
          );
        }
        if (!hardLock) {
          fallbackValue = value;
          fallbackModified = true;
          assignedWhenUnblocked = true;
        }
      };

      const ctorGet = function noEvalCtorGet(): unknown {
        if (
          assignedWhenUnblocked &&
          !controller.shouldBlock("tamper_attempt", ctorGet as StackBoundaryFn)
        ) {
          return fallbackValue;
        }
        return proxyCtor;
      };

      nativeDefineProperty(
        prototype,
        "constructor",
        createNullProtoAccessorDescriptor(
          ctorGet,
          ctorSet,
          originalDescriptor?.enumerable ?? false,
          !hardLock,
        ),
      );
    } catch {
      safeArrayPush(patchFailures, path);
    }
  };

  if (functionProxy !== undefined) {
    patchPrototypeConstructor(
      nativeFunctionProto,
      functionProxy,
      "Function.prototype.constructor",
    );
  }
  if (asyncFnProto && asyncFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      asyncFnProto,
      asyncFunctionProxy,
      "AsyncFunction.prototype.constructor",
    );
    addProtectedTarget(rawAsyncFunction as object);
    addProtectedTarget(asyncFunctionProxy as object);
    addProtectedProperty(rawAsyncFunction as object, "prototype");
    addProtectedProperty(asyncFunctionProxy as object, "prototype");
  }
  if (genFnProto && generatorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      genFnProto,
      generatorFunctionProxy,
      "GeneratorFunction.prototype.constructor",
    );
    addProtectedTarget(rawGeneratorFunction as object);
    addProtectedTarget(generatorFunctionProxy as object);
    addProtectedProperty(rawGeneratorFunction as object, "prototype");
    addProtectedProperty(generatorFunctionProxy as object, "prototype");
  }
  if (asyncGenFnProto && asyncGeneratorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      asyncGenFnProto,
      asyncGeneratorFunctionProxy,
      "AsyncGeneratorFunction.prototype.constructor",
    );
    addProtectedTarget(rawAsyncGeneratorFunction as object);
    addProtectedTarget(asyncGeneratorFunctionProxy as object);
    addProtectedProperty(rawAsyncGeneratorFunction as object, "prototype");
    addProtectedProperty(asyncGeneratorFunctionProxy as object, "prototype");
  }

  // 5. Error.prepareStackTrace & Error.stackTraceLimit protection
  // Always protect nativeError and Error.stackTraceLimit even when
  // `prepareStackTrace: "allow"` is configured so callers cannot lock
  // `Error.stackTraceLimit = 0` or mutate Error's prototype chain.
  addProtectedTarget(nativeError);
  addProtectedProperty(nativeError, "stackTraceLimit");

  let errorPrepareStackTracePatched = false;
  let installedPrepareStackTraceGetter: (() => unknown) | undefined;
  let installedPrepareStackTraceSetter: ((value: unknown) => void) | undefined;
  const ensureErrorPrepareStackTracePatched = (): void => {
    if (errorPrepareStackTracePatched) {
      if (installedPrepareStackTraceGetter !== undefined) {
        const descriptor = nativeGetOwnPropertyDescriptor(
          nativeError,
          "prepareStackTrace",
        );
        if (
          !safeHasOwn(descriptor, "get") ||
          !safeHasOwn(descriptor, "set") ||
          descriptor?.get !== installedPrepareStackTraceGetter ||
          descriptor?.set !== installedPrepareStackTraceSetter
        ) {
          throw new nativeError(
            "no-eval: Error.prepareStackTrace guard was modified; refusing to activate another protected scope",
          );
        }
      }
      return;
    }
    errorPrepareStackTracePatched = true;

    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        nativeError,
        "prepareStackTrace",
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        safeArrayPush(patchFailures, "Error.prepareStackTrace");
      } else {
        type PrepareFn = (
          err: unknown,
          structuredStackTrace: unknown,
        ) => unknown;

        let rawPrepareValue: unknown = originalDescriptor
          ? "value" in originalDescriptor
            ? originalDescriptor.value
            : typeof originalDescriptor.get === "function"
              ? nativeReflectApply(originalDescriptor.get, nativeError, [])
              : undefined
          : undefined;
        let prepareValueModified = false;

        recordOriginal(
          nativeError,
          "prepareStackTrace",
          originalDescriptor,
          () => ({
            modified: prepareValueModified,
            value: rawPrepareValue,
          }),
        );
        addProtectedProperty(nativeError, "prepareStackTrace");
        addProtectedTarget(nativeError);

        const rawToSanitized = new NativeWeakMap<PrepareFn, PrepareFn>();
        const rawToOptOutSuspended = new NativeWeakMap<PrepareFn, PrepareFn>();
        const sanitizedToRaw = new NativeWeakMap<PrepareFn, PrepareFn>();

        const getOrCreateOptOutSuspendedPrepare = (
          fn: PrepareFn,
        ): PrepareFn => {
          const existing = safeWeakMapGet(rawToOptOutSuspended, fn);
          if (existing) {
            return existing;
          }
          const wrapped: PrepareFn = function noEvalSuspendedPrepareStackTrace(
            this: unknown,
            err: unknown,
            structuredStackTrace: unknown,
          ): unknown {
            const invoke = (): unknown =>
              nativeReflectApply(fn, this, [err, structuredStackTrace]);
            return controller.runWithoutOptOut
              ? controller.runWithoutOptOut(invoke)
              : invoke();
          };
          safeWeakMapSet(rawToOptOutSuspended, fn, wrapped);
          safeWeakMapSet(sanitizedToRaw, wrapped, fn);
          return wrapped;
        };

        const getOrCreateSanitizedPrepare = (fn: PrepareFn): PrepareFn => {
          const existing = safeWeakMapGet(rawToSanitized, fn);
          if (existing) {
            return existing;
          }
          const wrapped: PrepareFn = function noEvalSanitizedPrepareStackTrace(
            this: unknown,
            err: unknown,
            structuredStackTrace: unknown,
          ): unknown {
            let safeSites: unknown;
            if (nativeArrayIsArray(structuredStackTrace)) {
              const len = structuredStackTrace.length;
              const arr = new NativeArray<unknown>(len);
              for (let i = 0; i < len; i++) {
                defineIndexProperty(
                  arr,
                  i,
                  sanitizeCallSite(structuredStackTrace[i]),
                );
              }
              safeSites = arr;
            } else if (isObjectLike(structuredStackTrace)) {
              // Never pass a non-array object through unsanitized
              safeSites = undefined;
            } else {
              safeSites = structuredStackTrace;
            }
            const invoke = (): unknown =>
              nativeReflectApply(fn, this, [err, safeSites]);
            return controller.runWithoutOptOut
              ? controller.runWithoutOptOut(invoke)
              : invoke();
          };
          safeWeakMapSet(rawToSanitized, fn, wrapped);
          safeWeakMapSet(sanitizedToRaw, wrapped, fn);
          return wrapped;
        };

        const prepareStackTraceSet = function noEvalPrepareStackTraceSet(
          value: unknown,
        ): void {
          if (
            controller.isActive() &&
            controller.getPrepareStackTraceMode() === "block"
          ) {
            if (
              controller.shouldBlock(
                "error_prepare_stack_trace",
                prepareStackTraceSet as StackBoundaryFn,
              )
            ) {
              const message =
                "Error.prepareStackTrace modification is blocked by no-eval";
              const violation = controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                message,
                {
                  boundaryFn: prepareStackTraceSet as StackBoundaryFn,
                  mode: "block",
                },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (
              controller.shouldAudit(
                "error_prepare_stack_trace",
                prepareStackTraceSet as StackBoundaryFn,
              )
            ) {
              controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                "Error.prepareStackTrace set (audit mode)",
                {
                  boundaryFn: prepareStackTraceSet as StackBoundaryFn,
                  mode: "audit",
                },
              );
            }
          }
          if (typeof value === "function") {
            const fn = value as PrepareFn;
            rawPrepareValue = safeWeakMapGet(sanitizedToRaw, fn) ?? fn;
          } else {
            rawPrepareValue = value;
          }
          prepareValueModified = true;
        };

        const prepareStackTraceGet =
          function noEvalPrepareStackTraceGet(): unknown {
            if (internalPrepareMode === "native") {
              return undefined;
            }
            if (internalPrepareMode === "structured") {
              return structuredStackFormatter;
            }
            if (typeof rawPrepareValue !== "function") {
              return rawPrepareValue;
            }
            const checkShouldSanitize = (): boolean => {
              if (!controller.isActive()) {
                return false;
              }
              if (controller.shouldSanitizePrepareStackTrace) {
                return controller.shouldSanitizePrepareStackTrace(
                  prepareStackTraceGet as StackBoundaryFn,
                );
              }
              return (
                controller.getPrepareStackTraceMode() === "sanitize" &&
                controller.shouldBlock(
                  "error_prepare_stack_trace",
                  prepareStackTraceGet as StackBoundaryFn,
                )
              );
            };
            const shouldSanitize = withInternalPrepareMode("native", () =>
              controller.runWithoutOptOut
                ? controller.runWithoutOptOut(checkShouldSanitize)
                : checkShouldSanitize(),
            );
            if (shouldSanitize) {
              return getOrCreateSanitizedPrepare(rawPrepareValue as PrepareFn);
            }
            if (
              controller.isActive() &&
              controller.isOptOutActive?.() &&
              controller.runWithoutOptOut
            ) {
              return getOrCreateOptOutSuspendedPrepare(
                rawPrepareValue as PrepareFn,
              );
            }
            return rawPrepareValue;
          };

        nativeDefineProperty(
          nativeError,
          "prepareStackTrace",
          createNullProtoAccessorDescriptor(
            prepareStackTraceGet,
            prepareStackTraceSet,
            originalDescriptor?.enumerable ?? false,
            !hardLock,
          ),
        );
        installedPrepareStackTraceGetter = prepareStackTraceGet;
        installedPrepareStackTraceSetter = prepareStackTraceSet;
        safeSetAdd(trustedPrepareStackTraceGetters, prepareStackTraceGet);
      }

      // Protect Error.stackTraceLimit from being redefined as a non-configurable
      // or non-writable property (keeping it a native numeric data property so
      // V8's C++ stack capture recognizes it; `withInternalPrepareMode`
      // temporarily overrides small/zero values during internal stack capture).
      addProtectedProperty(nativeError, "stackTraceLimit");

      // Wrap globalThis.Error with a Proxy so `delete Error.prepareStackTrace`,
      // `Object.defineProperty(Error, "prepareStackTrace", ...)`, and
      // `Object.setPrototypeOf(Error, ...)` are blocked even in reversible mode.
      const errorGlobalDesc = nativeGetOwnPropertyDescriptor(
        globalThis,
        "Error",
      );
      const currentErrorGlobal = readOwnValue(globalThis, "Error");
      if (
        errorGlobalDesc?.configurable &&
        typeof currentErrorGlobal === "function"
      ) {
        const guardPrepareStackTraceMutation = (
          action: "deletion" | "redefinition",
          pastTense: "deleted" | "redefined",
          boundaryFn: StackBoundaryFn,
        ): void => {
          const mode = controller.getPrepareStackTraceMode();
          if (
            mode === "block" &&
            controller.shouldBlock("error_prepare_stack_trace", boundaryFn)
          ) {
            const message = `Error.prepareStackTrace ${action} is blocked by no-eval`;
            const violation = controller.recordViolation(
              "error_prepare_stack_trace",
              "Error.prepareStackTrace",
              message,
              { boundaryFn, mode: "block" },
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            (mode !== "allow" &&
              controller.shouldBlock("tamper_attempt", boundaryFn)) ||
            controller.shouldSanitizePrepareStackTrace?.(boundaryFn) ||
            controller.hasConcurrentEnforcingScope?.()
          ) {
            const message = `Error.prepareStackTrace ${action} is blocked by no-eval`;
            const violation = controller.recordViolation(
              "tamper_attempt",
              "Error.prepareStackTrace",
              message,
              { boundaryFn, mode: "block" },
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (mode !== "allow") {
            const violationType: NoEvalViolationType =
              mode === "block" ? "error_prepare_stack_trace" : "tamper_attempt";
            if (controller.shouldAudit(violationType, boundaryFn)) {
              controller.recordViolation(
                violationType,
                "Error.prepareStackTrace",
                `Error.prepareStackTrace ${pastTense} (audit mode)`,
                { boundaryFn, mode: "audit" },
              );
            }
          }
          sessionTampered = true;
        };

        const errorDeleteTrap = function noEvalErrorDelete(
          target: ErrorConstructor,
          prop: PropertyKey,
        ): boolean {
          if (prop === "prepareStackTrace" && controller.isActive()) {
            guardPrepareStackTraceMutation(
              "deletion",
              "deleted",
              errorDeleteTrap as StackBoundaryFn,
            );
          }
          return nativeReflectDeleteProperty(target, prop);
        };

        const errorDefineTrap = function noEvalErrorDefine(
          target: ErrorConstructor,
          prop: PropertyKey,
          descriptor: PropertyDescriptor,
        ): boolean {
          if (prop === "prepareStackTrace" && controller.isActive()) {
            guardPrepareStackTraceMutation(
              "redefinition",
              "redefined",
              errorDefineTrap as StackBoundaryFn,
            );
          }
          return nativeReflectDefineProperty(target, prop, descriptor);
        };

        const errorSetProtoTrap = function noEvalErrorSetProto(
          target: ErrorConstructor,
          proto: object | null,
        ): boolean {
          if (controller.isActive()) {
            if (
              controller.shouldBlock(
                "tamper_attempt",
                errorSetProtoTrap as StackBoundaryFn,
              ) ||
              controller.hasConcurrentEnforcingScope?.()
            ) {
              const message = "Error setPrototypeOf is blocked by no-eval";
              const violation = controller.recordViolation(
                "tamper_attempt",
                "Error",
                message,
                {
                  boundaryFn: errorSetProtoTrap as StackBoundaryFn,
                  mode: "block",
                },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (
              controller.shouldAudit(
                "tamper_attempt",
                errorSetProtoTrap as StackBoundaryFn,
              )
            ) {
              controller.recordViolation(
                "tamper_attempt",
                "Error",
                "Error setPrototypeOf attempted (audit mode)",
                {
                  boundaryFn: errorSetProtoTrap as StackBoundaryFn,
                  mode: "audit",
                },
              );
            }
            sessionTampered = true;
          }
          return nativeReflectSetPrototypeOf(target, proto);
        };

        const errorProxy = new nativeProxy(
          currentErrorGlobal as ErrorConstructor,
          createNullProtoProxyHandler({
            deleteProperty: errorDeleteTrap,
            defineProperty: errorDefineTrap,
            setPrototypeOf: errorSetProtoTrap,
          }),
        );
        installGuardedAccessor(
          globalThis,
          "Error",
          errorProxy,
          "globalThis.Error",
          () =>
            controller.getPrepareStackTraceMode() !== "allow" ||
            controller.hasConcurrentEnforcingScope?.() === true,
        );
        addProtectedProperty(errorProxy, "prepareStackTrace");
        addProtectedProperty(errorProxy, "stackTraceLimit");
        addProtectedProperty(nativeError, "prototype");
        addProtectedProperty(errorProxy, "prototype");
        addProtectedTarget(errorProxy);
        patchPrototypeConstructor(
          nativeError.prototype,
          errorProxy,
          "Error.prototype.constructor",
        );
        if (currentErrorGlobal === nativeError) {
          const origViolationProto = nativeGetPrototypeOf(NoEvalViolationError);
          if (origViolationProto === nativeError) {
            recordOriginalPrototype(NoEvalViolationError, origViolationProto);
            nativeReflectSetPrototypeOf(NoEvalViolationError, errorProxy);
          }
        }

        // Re-parent built-in Error subclasses to errorProxy so
        // `Object.getPrototypeOf(TypeError)` / `WebAssembly.CompileError` /
        // `DOMException` (etc.) return errorProxy instead of leaking raw
        // unproxied nativeError.
        const reparentErrorSubclass = (subCtor: unknown): void => {
          if (typeof subCtor !== "function") return;
          const currentProto = nativeGetPrototypeOf(subCtor);
          if (currentProto === nativeError) {
            recordOriginalPrototype(subCtor as object, currentProto);
            nativeReflectSetPrototypeOf(subCtor as object, errorProxy);
          }
          addProtectedTarget(subCtor as object);
        };

        for (const subName of [
          "TypeError",
          "RangeError",
          "SyntaxError",
          "ReferenceError",
          "EvalError",
          "URIError",
          "AggregateError",
          "SuppressedError",
          "DOMException",
        ] as const) {
          reparentErrorSubclass(readOwnValue(globalThis, subName));
        }

        const rawWasmForErrors = readOwnValue(globalThis, "WebAssembly");
        if (isObjectLike(rawWasmForErrors)) {
          for (const wasmErrName of [
            "CompileError",
            "LinkError",
            "RuntimeError",
          ] as const) {
            reparentErrorSubclass(readOwnValue(rawWasmForErrors, wasmErrName));
          }
        }
      }
    } catch {
      safeArrayPush(patchFailures, "Error.prepareStackTrace");
    }
  };

  if (initialFeatures.prepareStackTrace !== "allow") {
    ensureErrorPrepareStackTracePatched();
  }

  // 6. String-form setTimeout / setInterval protection
  let stringTimersPatched = false;
  const ensureStringTimersPatched = (): void => {
    if (stringTimersPatched) return;
    stringTimersPatched = true;

    for (const timerName of ["setTimeout", "setInterval"] as const) {
      const rawTimer = readOwnValue(globalThis, timerName);
      if (typeof rawTimer !== "function") continue;

      const path = `globalThis.${timerName}`;
      const timerApplyTrap = function noEvalTimerApply(
        target: (...args: unknown[]) => unknown,
        thisArg: unknown,
        args: unknown[],
      ): unknown {
        if (
          controller.isActive() &&
          controller.isFeatureEnabled("blockStringTimers") &&
          args.length > 0 &&
          typeof args[0] !== "function"
        ) {
          if (
            controller.shouldBlock(
              "timer_string_eval",
              timerApplyTrap as StackBoundaryFn,
            )
          ) {
            const message = `${path} with a non-function callback is blocked by no-eval`;
            const violation = controller.recordViolation(
              "timer_string_eval",
              path,
              message,
              { boundaryFn: timerApplyTrap as StackBoundaryFn, mode: "block" },
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            controller.shouldAudit(
              "timer_string_eval",
              timerApplyTrap as StackBoundaryFn,
            )
          ) {
            controller.recordViolation(
              "timer_string_eval",
              path,
              `${path} called with a non-function callback (audit mode)`,
              { boundaryFn: timerApplyTrap as StackBoundaryFn, mode: "audit" },
            );
          }
        }
        return nativeReflectApply(target, thisArg, args);
      };
      const timerProxy = new nativeProxy(
        rawTimer as (...args: unknown[]) => unknown,
        createNullProtoProxyHandler({ apply: timerApplyTrap }),
      );
      installGuardedAccessor(
        globalThis,
        timerName,
        timerProxy,
        path,
        "blockStringTimers",
      );
      addProtectedTarget(rawTimer as object);
      addProtectedTarget(timerProxy as object);
    }
  };

  if (initialFeatures.blockStringTimers) {
    ensureStringTimersPatched();
  }

  // 7. ShadowRealm protection
  let shadowRealmPatched = false;
  const ensureShadowRealmPatched = (): void => {
    if (shadowRealmPatched) return;
    const rawShadowRealm = readOwnValue(globalThis, "ShadowRealm");
    if (typeof rawShadowRealm !== "function") return;
    shadowRealmPatched = true;

    const shadowRealmProxy = createBlockingFunctionProxy(
      rawShadowRealm as (...args: unknown[]) => unknown,
      "globalThis.ShadowRealm",
      "shadow_realm",
      controller,
      "blockShadowRealm",
    );
    installGuardedAccessor(
      globalThis,
      "ShadowRealm",
      shadowRealmProxy,
      "globalThis.ShadowRealm",
      "blockShadowRealm",
    );
    addProtectedTarget(rawShadowRealm as object);
    addProtectedTarget(shadowRealmProxy as object);
    addProtectedProperty(rawShadowRealm as object, "prototype");
    addProtectedProperty(shadowRealmProxy as object, "prototype");

    const srProto = readOwnValue(rawShadowRealm as object, "prototype");
    if (isObjectLike(srProto)) {
      patchPrototypeConstructor(
        srProto,
        shadowRealmProxy,
        "ShadowRealm.prototype.constructor",
      );
      for (const methodName of ["evaluate", "importValue"] as const) {
        const rawSrMethod = readOwnValue(srProto, methodName);
        if (typeof rawSrMethod !== "function") continue;
        const srPath = `ShadowRealm.prototype.${methodName}`;
        const srMethodProxy = createBlockingFunctionProxy(
          rawSrMethod as (...args: unknown[]) => unknown,
          srPath,
          "shadow_realm",
          controller,
          "blockShadowRealm",
        );
        installGuardedAccessor(
          srProto,
          methodName,
          srMethodProxy,
          srPath,
          "blockShadowRealm",
        );
      }
    }
  };

  if (initialFeatures.blockShadowRealm) {
    ensureShadowRealmPatched();
  }

  // 8. Opt-in WebAssembly protection
  let webAssemblyPatched = false;
  const ensureWebAssemblyPatched = (): void => {
    if (webAssemblyPatched) return;
    const rawWasm = readOwnValue(globalThis, "WebAssembly");
    if (!isObjectLike(rawWasm)) return;
    webAssemblyPatched = true;

    addProtectedTarget(rawWasm);
    installGuardedAccessor(
      globalThis,
      "WebAssembly",
      rawWasm,
      "globalThis.WebAssembly",
      "blockWebAssembly",
    );

    for (const methodName of [
      "compile",
      "compileStreaming",
      "instantiate",
      "instantiateStreaming",
      "Module",
      "Instance",
    ] as const) {
      const rawMethod = readOwnValue(rawWasm, methodName);
      if (typeof rawMethod !== "function") continue;
      const path = `WebAssembly.${methodName}`;
      const methodProxy = createBlockingFunctionProxy(
        rawMethod as (...args: unknown[]) => unknown,
        path,
        "webassembly",
        controller,
        "blockWebAssembly",
      );
      installGuardedAccessor(
        rawWasm,
        methodName,
        methodProxy,
        path,
        "blockWebAssembly",
      );
      if (methodName === "Module" || methodName === "Instance") {
        addProtectedTarget(rawMethod as object);
        addProtectedTarget(methodProxy as object);
        addProtectedProperty(rawMethod as object, "prototype");
        addProtectedProperty(methodProxy as object, "prototype");
        const ctorProto = readOwnValue(rawMethod as object, "prototype");
        if (isObjectLike(ctorProto)) {
          patchPrototypeConstructor(
            ctorProto,
            methodProxy,
            `${path}.prototype.constructor`,
          );
        }
      }
    }
  };

  if (initialFeatures.blockWebAssembly) {
    ensureWebAssemblyPatched();
  }

  // 9. Tamper-resistance guards on Object, Reflect, Proxy, and Object.prototype.__proto__
  addProtectedTarget(globalThis);
  addProtectedTarget(nativeObject);
  addProtectedTarget(nativeObjectProto);
  addProtectedTarget(nativeReflect);
  addProtectedTarget(nativeProxy);

  addProtectedProperty(globalThis, "Object");
  addProtectedProperty(globalThis, "Reflect");
  addProtectedProperty(globalThis, "Proxy");
  addProtectedProperty(nativeProxy, "revocable");

  const blockTamper = (
    path: string,
    detail: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    if (
      controller.shouldBlock("tamper_attempt", boundaryFn) ||
      controller.hasConcurrentEnforcingScope?.()
    ) {
      const message = `${path} ${detail} is blocked by no-eval`;
      const violation = controller.recordViolation(
        "tamper_attempt",
        path,
        message,
        { boundaryFn, mode: "block" },
      );
      throw new NoEvalViolationError(message, violation);
    }
    if (controller.shouldAudit("tamper_attempt", boundaryFn)) {
      controller.recordViolation(
        "tamper_attempt",
        path,
        `${path} ${detail} attempted (audit mode)`,
        { boundaryFn, mode: "audit" },
      );
    }
    sessionTampered = true;
  };

  // Track user-created Proxy and Proxy.revocable instances in `proxyToTarget`
  // so forwarding proxies cannot disguise protected targets in Object/Reflect/
  // __proto__/.constructor guards. Normal `new Proxy(...)` and
  // `Proxy.revocable(...)` remain 100% functional for application code.
  try {
    const revocableDesc = nativeGetOwnPropertyDescriptor(
      nativeProxy,
      "revocable",
    );
    if (
      revocableDesc &&
      "value" in revocableDesc &&
      typeof revocableDesc.value === "function" &&
      revocableDesc.configurable
    ) {
      recordOriginal(nativeProxy, "revocable", revocableDesc);
      const trackedRevocable = function revocable<T extends object>(
        target: T,
        handler: ProxyHandler<T>,
      ): { proxy: T; revoke: () => void } {
        const res = nativeProxyRevocable(target, handler);
        if (
          isObjectLike(target) &&
          isObjectLike(res) &&
          isObjectLike(res.proxy)
        ) {
          recordProtectedProxyAlias(res.proxy, target);
        }
        return res;
      };
      nativeDefineProperty(
        nativeProxy,
        "revocable",
        createNullProtoDataDescriptor(
          trackedRevocable,
          !hardLock,
          revocableDesc.enumerable === true,
          !hardLock,
        ),
      );
    }

    const proxyGlobalDesc = nativeGetOwnPropertyDescriptor(globalThis, "Proxy");
    if (proxyGlobalDesc?.configurable) {
      const proxyDeleteTrap = function noEvalProxyDelete(
        target: (...args: unknown[]) => unknown,
        prop: PropertyKey,
      ): boolean {
        if (controller.isActive() && prop === "revocable") {
          blockTamper(
            "Proxy.revocable",
            "deletion",
            proxyDeleteTrap as StackBoundaryFn,
          );
        }
        return nativeReflectDeleteProperty(target, prop);
      };
      const proxyDefineTrap = function noEvalProxyDefine(
        target: (...args: unknown[]) => unknown,
        prop: PropertyKey,
        descriptor: PropertyDescriptor,
      ): boolean {
        if (controller.isActive() && prop === "revocable") {
          blockTamper(
            "Proxy.revocable",
            "redefinition",
            proxyDefineTrap as StackBoundaryFn,
          );
        }
        return nativeReflectDefineProperty(target, prop, descriptor);
      };
      const proxySetProtoTrap = function noEvalProxySetProto(
        target: (...args: unknown[]) => unknown,
        proto: object | null,
      ): boolean {
        if (controller.isActive()) {
          blockTamper(
            "Proxy",
            "setPrototypeOf",
            proxySetProtoTrap as StackBoundaryFn,
          );
        }
        return nativeReflectSetPrototypeOf(target, proto);
      };
      const proxyCtorWrapper = new nativeProxy(
        nativeProxy as unknown as (...args: unknown[]) => unknown,
        createNullProtoProxyHandler({
          construct(
            targetCtor: (...args: unknown[]) => unknown,
            args: unknown[],
            newTarget: (...ctorArgs: unknown[]) => unknown,
          ): object {
            const created = nativeReflectConstruct(targetCtor, args, newTarget);
            if (
              args.length > 0 &&
              isObjectLike(args[0]) &&
              isObjectLike(created)
            ) {
              recordProtectedProxyAlias(created, args[0]);
            }
            return created;
          },
          deleteProperty: proxyDeleteTrap,
          defineProperty: proxyDefineTrap,
          setPrototypeOf: proxySetProtoTrap,
        }),
      );
      installGuardedAccessor(
        globalThis,
        "Proxy",
        proxyCtorWrapper,
        "globalThis.Proxy",
      );
      addProtectedTarget(proxyCtorWrapper as object);
      addProtectedProperty(proxyCtorWrapper as object, "revocable");
    }
  } catch {
    safeArrayPush(patchFailures, "globalThis.Proxy");
  }

  const wrapMutationMethod = (
    owner: object,
    prop: string,
    ownerName: "Object" | "Reflect",
  ): void => {
    const path = `${ownerName}.${prop}`;
    try {
      const descriptor = nativeGetOwnPropertyDescriptor(owner, prop);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        typeof descriptor.value !== "function"
      ) {
        return;
      }
      if (!descriptor.configurable) {
        safeArrayPush(patchFailures, path);
        return;
      }
      recordOriginal(owner, prop, descriptor);
      addProtectedProperty(owner, prop);

      const original = descriptor.value as (...args: unknown[]) => unknown;
      let guarded: (...args: unknown[]) => unknown;

      // Use zero-allocation fixed-arity fast paths per method and check
      // protected-target membership BEFORE `controller.isActive()` so ordinary
      // user objects never allocate rest arrays or touch AsyncLocalStorage.
      // Per ECMAScript spec, all wrapped Object.* / Reflect.* built-ins ignore
      // `this`, so direct `original(...)` calls are both primordial-safe and
      // allocation-free.
      if (
        prop === "freeze" ||
        prop === "seal" ||
        prop === "preventExtensions"
      ) {
        const unaryGuard = function noEvalMutationGuard(
          target: unknown,
        ): unknown {
          if (isTargetProtected(target) && controller.isActive()) {
            blockTamper(
              path,
              "on a protected target",
              unaryGuard as StackBoundaryFn,
            );
          }
          return original(target);
        };
        guarded = unaryGuard;
      } else if (prop === "setPrototypeOf") {
        const setProtoGuard = function noEvalMutationGuard(
          target: unknown,
          proto: unknown,
        ): unknown {
          if (isTargetProtected(target) && controller.isActive()) {
            blockTamper(
              path,
              "on a protected target",
              setProtoGuard as StackBoundaryFn,
            );
          }
          return original(target, proto);
        };
        guarded = setProtoGuard;
      } else if (prop === "deleteProperty") {
        const deletePropGuard = function noEvalMutationGuard(
          target: unknown,
          propKey: unknown,
        ): unknown {
          const props = getProtectedProps(target);
          if (props !== undefined && controller.isActive()) {
            const key = toPropertyKey(propKey);
            if (safeSetHas(props, key)) {
              blockTamper(
                path,
                `on protected property "${nativeString(key)}"`,
                deletePropGuard as StackBoundaryFn,
              );
            }
            return original(target, key);
          }
          return original(target, propKey);
        };
        guarded = deletePropGuard;
      } else if (prop === "defineProperty") {
        const definePropGuard = function noEvalMutationGuard(
          target: unknown,
          propKey: unknown,
          attrDesc: unknown,
        ): unknown {
          const props = getProtectedProps(target);
          if (props !== undefined && controller.isActive()) {
            const key = toPropertyKey(propKey);
            if (safeSetHas(props, key)) {
              blockTamper(
                path,
                `on protected property "${nativeString(key)}"`,
                definePropGuard as StackBoundaryFn,
              );
            }
            // Forward the already-coerced primitive key to prevent TOCTOU
            // via stateful `toString()` / `[Symbol.toPrimitive]()`.
            return original(target, key, attrDesc);
          }
          return original(target, propKey, attrDesc);
        };
        guarded = definePropGuard;
      } else if (prop === "set") {
        const reflectSetGuard = function noEvalMutationGuard(
          target: unknown,
          propKey: unknown,
          value: unknown,
          receiver?: unknown,
        ): unknown {
          // biome-ignore lint/complexity/noArguments: zero-allocation arity check distinguishing 3-arg vs 4-arg Reflect.set
          const argCount = arguments.length;
          const props = getProtectedProps(target);
          if (props !== undefined && controller.isActive()) {
            const key = toPropertyKey(propKey);
            if (safeSetHas(props, key)) {
              blockTamper(
                path,
                `on protected property "${nativeString(key)}"`,
                reflectSetGuard as StackBoundaryFn,
              );
            }
            return argCount >= 4
              ? original(target, key, value, receiver)
              : original(target, key, value);
          }
          if (argCount >= 4) {
            return original(target, propKey, value, receiver);
          }
          if (argCount === 3) {
            return original(target, propKey, value);
          }
          if (argCount === 2) {
            return original(target, propKey);
          }
          return argCount === 1 ? original(target) : original();
        };
        guarded = reflectSetGuard;
      } else if (prop === "defineProperties") {
        const definePropsGuard = function noEvalMutationGuard(
          target: unknown,
          descriptors: unknown,
        ): unknown {
          const props = getProtectedProps(target);
          if (
            props !== undefined &&
            isObjectLike(descriptors) &&
            controller.isActive()
          ) {
            const snapshot = nativeObjectCreate(null) as Record<
              PropertyKey,
              PropertyDescriptor
            >;
            const ownKeys = nativeReflectOwnKeys(descriptors);
            for (let i = 0; i < ownKeys.length; i++) {
              const key = ownKeys[i];
              const descMeta = nativeGetOwnPropertyDescriptor(descriptors, key);
              if (!descMeta?.enumerable) continue;
              if (safeSetHas(props, key)) {
                blockTamper(
                  path,
                  `on protected property "${nativeString(key)}"`,
                  definePropsGuard as StackBoundaryFn,
                );
              }
              const entry = (descriptors as Record<PropertyKey, unknown>)[key];
              if (isObjectLike(entry)) {
                nativeDefineProperty(
                  snapshot,
                  key,
                  createNullProtoDataDescriptor(
                    entry as PropertyDescriptor,
                    true,
                    true,
                    true,
                  ),
                );
              }
            }
            return original(target, snapshot);
          }
          return original(target, descriptors);
        };
        guarded = definePropsGuard;
      } else {
        // Object.assign — zero-allocation fast path for 1..4 arguments on
        // ordinary objects; full source snapshotting on protected targets.
        const assignGuard = function noEvalMutationGuard(
          target: unknown,
          s1?: unknown,
          s2?: unknown,
          s3?: unknown,
        ): unknown {
          // biome-ignore lint/complexity/noArguments: zero-allocation fast path avoiding rest-array allocation on hot Object.assign calls
          const argCount = arguments.length;
          const props = getProtectedProps(target);
          if (props !== undefined && controller.isActive()) {
            const safeAssignArgs = new NativeArray<unknown>(argCount);
            defineIndexProperty(safeAssignArgs, 0, target);
            for (let i = 1; i < argCount; i++) {
              // biome-ignore lint/complexity/noArguments: read source argument without rest-array allocation
              const source = arguments[i];
              if (!isObjectLike(source)) {
                defineIndexProperty(safeAssignArgs, i, source);
                continue;
              }
              const snapshot = nativeObjectCreate(null) as Record<
                PropertyKey,
                unknown
              >;
              const sourceKeys = nativeReflectOwnKeys(source);
              for (let j = 0; j < sourceKeys.length; j++) {
                const key = sourceKeys[j];
                const sourceMeta = nativeGetOwnPropertyDescriptor(source, key);
                if (!sourceMeta?.enumerable) continue;
                if (safeSetHas(props, key)) {
                  blockTamper(
                    path,
                    `on protected property "${nativeString(key)}"`,
                    assignGuard as StackBoundaryFn,
                  );
                }
                const val = (source as Record<PropertyKey, unknown>)[key];
                nativeDefineProperty(
                  snapshot,
                  key,
                  createNullProtoDataDescriptor(val, true, true, true),
                );
              }
              defineIndexProperty(safeAssignArgs, i, snapshot);
            }
            return nativeReflectApply(original, undefined, safeAssignArgs);
          }
          if (argCount === 2) return original(target, s1);
          if (argCount === 3) return original(target, s1, s2);
          if (argCount === 1) return original(target);
          if (argCount === 4) return original(target, s1, s2, s3);
          if (argCount === 0) return original();
          // biome-ignore lint/complexity/noArguments: forward >4 arguments without allocating on hot 1..4 arg calls
          return nativeReflectApply(original, undefined, arguments);
        };
        guarded = assignGuard;
      }

      nativeDefineProperty(
        owner,
        prop,
        createNullProtoDataDescriptor(
          guarded,
          !hardLock,
          descriptor.enumerable === true,
          !hardLock,
        ),
      );
    } catch {
      safeArrayPush(patchFailures, path);
    }
  };

  for (const prop of [
    "assign",
    "defineProperties",
    "defineProperty",
    "freeze",
    "preventExtensions",
    "seal",
    "setPrototypeOf",
  ]) {
    wrapMutationMethod(nativeObject, prop, "Object");
  }

  for (const prop of [
    "defineProperty",
    "deleteProperty",
    "preventExtensions",
    "set",
    "setPrototypeOf",
  ]) {
    wrapMutationMethod(nativeReflect, prop, "Reflect");
  }

  // Guard Object.prototype.__proto__ setter so `target.__proto__ = ...` and
  // extracted `Object.getOwnPropertyDescriptor(Object.prototype, "__proto__").set.call(...)`
  // cannot bypass Object.setPrototypeOf / Reflect.setPrototypeOf guards.
  try {
    const protoDescriptor = nativeGetOwnPropertyDescriptor(
      nativeObjectProto,
      "__proto__",
    );
    if (protoDescriptor && typeof protoDescriptor.set === "function") {
      if (!protoDescriptor.configurable) {
        safeArrayPush(patchFailures, "Object.prototype.__proto__");
      } else {
        const originalProtoSet = protoDescriptor.set;
        recordOriginal(nativeObjectProto, "__proto__", protoDescriptor);
        addProtectedProperty(nativeObjectProto, "__proto__");

        const protoSet = function noEvalProtoSet(
          this: unknown,
          value: unknown,
        ): unknown {
          if (controller.isActive() && isTargetProtected(this)) {
            blockTamper(
              "Object.prototype.__proto__",
              "modification on a protected target",
              protoSet as StackBoundaryFn,
            );
          }
          return nativeReflectApply(originalProtoSet, this, [value]);
        };

        nativeDefineProperty(
          nativeObjectProto,
          "__proto__",
          createNullProtoAccessorDescriptor(
            protoDescriptor.get,
            protoSet,
            protoDescriptor.enumerable === true,
            !hardLock,
          ),
        );
      }
    }
  } catch {
    safeArrayPush(patchFailures, "Object.prototype.__proto__");
  }

  for (const annexProp of ["__defineGetter__", "__defineSetter__"] as const) {
    const path = `Object.prototype.${annexProp}`;
    try {
      const annexDesc = nativeGetOwnPropertyDescriptor(
        nativeObjectProto,
        annexProp,
      );
      if (
        !annexDesc ||
        !safeHasOwn(annexDesc, "value") ||
        typeof annexDesc.value !== "function"
      ) {
        continue;
      }
      if (!annexDesc.configurable) {
        safeArrayPush(patchFailures, path);
        continue;
      }
      const originalAnnex = annexDesc.value as (
        this: unknown,
        prop: unknown,
        fn: unknown,
      ) => unknown;
      recordOriginal(nativeObjectProto, annexProp, annexDesc);
      addProtectedProperty(nativeObjectProto, annexProp);

      const annexGuard = function noEvalAnnexDefineGuard(
        this: unknown,
        propKey: unknown,
        fn: unknown,
      ): unknown {
        // Validate callable before key coercion to match Annex B step order.
        if (typeof fn !== "function") {
          return nativeReflectApply(originalAnnex, this, [propKey, fn]);
        }
        const props = getProtectedProps(this);
        if (props !== undefined && controller.isActive()) {
          const key = toPropertyKey(propKey);
          if (safeSetHas(props, key)) {
            blockTamper(
              path,
              `on protected property "${nativeString(key)}"`,
              annexGuard as StackBoundaryFn,
            );
          }
          return nativeReflectApply(originalAnnex, this, [key, fn]);
        }
        return nativeReflectApply(originalAnnex, this, [propKey, fn]);
      };

      nativeDefineProperty(
        nativeObjectProto,
        annexProp,
        createNullProtoDataDescriptor(
          annexGuard,
          !hardLock,
          annexDesc.enumerable === true,
          !hardLock,
        ),
      );
    } catch {
      safeArrayPush(patchFailures, path);
    }
  }

  const restore = (): void => {
    if (permanent) return;
    if (installedPrepareStackTraceGetter) {
      safeSetDelete(
        trustedPrepareStackTraceGetters,
        installedPrepareStackTraceGetter,
      );
      installedPrepareStackTraceGetter = undefined;
      installedPrepareStackTraceSetter = undefined;
    }
    for (let i = originalPrototypes.length - 1; i >= 0; i--) {
      const entry = originalPrototypes[i];
      try {
        nativeReflectSetPrototypeOf(entry.target, entry.prototype);
      } catch {
        // Best-effort restoration
      }
    }
    originalPrototypes.length = 0;
    for (let i = originals.length - 1; i >= 0; i--) {
      const entry = originals[i];
      try {
        const updated = entry.getUpdatedValue?.();
        if (updated?.modified) {
          if (updated.value === undefined && !entry.descriptor) {
            nativeReflectDeleteProperty(entry.target, entry.prop);
          } else {
            nativeDefineProperty(
              entry.target,
              entry.prop,
              createNullProtoDataDescriptor(
                updated.value,
                entry.descriptor?.writable ?? true,
                entry.descriptor?.enumerable ??
                  entry.prop !== "prepareStackTrace",
                entry.descriptor?.configurable ?? true,
              ),
            );
          }
        } else if (entry.descriptor) {
          nativeDefineProperty(entry.target, entry.prop, entry.descriptor);
        } else {
          nativeReflectDeleteProperty(entry.target, entry.prop);
        }
      } catch {
        // Best-effort restoration
      }
    }
    originals.length = 0;
  };

  return {
    patchFailures,
    isTampered: () => sessionTampered,
    ensureWebAssemblyPatched,
    ensureShadowRealmPatched,
    ensureStringTimersPatched,
    ensureErrorPrepareStackTracePatched,
    restore,
  };
}

// ============================================================================
// Permanent Realm Lockdown API (zero AsyncLocalStorage overhead when allowOptOut: false)
// ============================================================================

const NO_EVAL_LOCKED_SYMBOL: unique symbol = Symbol.for(
  "no-eval.permanentlyLocked",
) as never;
const NO_EVAL_POLICY_SYMBOL: unique symbol = Symbol.for(
  "no-eval.permanentPolicy",
) as never;

interface InstalledPermanentPolicy {
  readonly auditMode: boolean;
  readonly locked: boolean;
  readonly excludeViolationTypes: readonly NoEvalViolationType[];
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly prepareStackTrace: NoEvalPrepareStackTraceMode;
  readonly allowOptOut: boolean;
  readonly allowCallerFingerprints: readonly string[];
  readonly logViolations: boolean;
}

function fingerprintCallerRule(rule: ResolvedCallerAllowRule): string {
  const patternStr =
    typeof rule.pattern === "string"
      ? `s:${rule.pattern}`
      : `r:${
          nativeRegExpSourceGet
            ? nativeReflectApply(
                nativeRegExpSourceGet,
                rule.pattern,
                EMPTY_ARGS,
              )
            : rule.pattern.source
        }/${
          nativeRegExpFlagsGet
            ? nativeReflectApply(nativeRegExpFlagsGet, rule.pattern, EMPTY_ARGS)
            : rule.pattern.flags
        }`;
  const typesArr = safeSetToArray(rule.types);
  // Deterministic insertion-order-independent fingerprint using fixed canonical order
  let typeMask = "";
  for (let i = 0; i < typesArr.length; i++) {
    if (i > 0) typeMask += ",";
    typeMask += typesArr[i];
  }
  return `${rule.match}|${patternStr}|${typeMask}`;
}

function fingerprintCallerRules(
  rules: readonly ResolvedCallerAllowRule[],
): readonly string[] {
  const out = new NativeArray<string>(rules.length);
  for (let i = 0; i < rules.length; i++) {
    defineIndexProperty(out, i, fingerprintCallerRule(rules[i]));
  }
  return nativeObjectFreeze(out);
}

const CRITICAL_PATCH_PATH_TYPES: ReadonlyArray<
  readonly [string, NoEvalViolationType]
> = nativeObjectFreeze([
  nativeObjectFreeze(["globalThis.eval", "eval"] as const),
  nativeObjectFreeze(["globalThis.Function", "function_constructor"] as const),
  nativeObjectFreeze([
    "Function.prototype.constructor",
    "function_constructor",
  ] as const),
  nativeObjectFreeze([
    "AsyncFunction.prototype.constructor",
    "async_function_constructor",
  ] as const),
  nativeObjectFreeze([
    "GeneratorFunction.prototype.constructor",
    "generator_function_constructor",
  ] as const),
  nativeObjectFreeze([
    "AsyncGeneratorFunction.prototype.constructor",
    "async_generator_function_constructor",
  ] as const),
]);

function findCriticalPatchFailures(
  patchFailures: readonly string[],
  excludeViolationTypes: ReadonlySet<NoEvalViolationType>,
): string[] {
  const critical = new NativeArray<string>();
  let count = 0;
  for (let i = 0; i < patchFailures.length; i++) {
    const failedPath = patchFailures[i];
    for (let j = 0; j < CRITICAL_PATCH_PATH_TYPES.length; j++) {
      const pair = CRITICAL_PATCH_PATH_TYPES[j];
      if (
        pair[0] === failedPath &&
        !safeSetHas(excludeViolationTypes, pair[1])
      ) {
        defineIndexProperty(critical, count++, failedPath);
        break;
      }
    }
  }
  return critical;
}

function prepareStackTraceRank(mode: NoEvalPrepareStackTraceMode): number {
  if (mode === "block") return 2;
  if (mode === "sanitize") return 1;
  return 0;
}

function describePolicyDowngrade(
  active: InstalledPermanentPolicy,
  requested: ResolvedNoEvalConfig,
): string | null {
  if (active.auditMode && !requested.auditMode) {
    return "auditMode is active (requested enforcing lockdown)";
  }
  if (!active.locked && !requested.auditMode) {
    return "realm lock failed critical patch installation";
  }
  for (let i = 0; i < active.excludeViolationTypes.length; i++) {
    const excluded = active.excludeViolationTypes[i];
    if (!safeSetHas(requested.excludeViolationTypes, excluded)) {
      return `violation type "${excluded}" is excluded by active policy`;
    }
  }
  if (requested.blockStringTimers && !active.blockStringTimers) {
    return "blockStringTimers is disabled by active policy";
  }
  if (requested.blockShadowRealm && !active.blockShadowRealm) {
    return "blockShadowRealm is disabled by active policy";
  }
  if (requested.blockWebAssembly && !active.blockWebAssembly) {
    return "blockWebAssembly is disabled by active policy";
  }
  if (
    prepareStackTraceRank(requested.prepareStackTrace) >
    prepareStackTraceRank(active.prepareStackTrace)
  ) {
    return `prepareStackTrace is "${active.prepareStackTrace}" (requested "${requested.prepareStackTrace}")`;
  }
  if (active.allowOptOut && !requested.allowOptOut) {
    return "allowOptOut is enabled by active policy (requested allowOptOut: false)";
  }
  if (!active.logViolations && requested.logViolations) {
    return "logViolations is disabled by active policy (requested logViolations: true)";
  }
  if (active.allowCallerFingerprints.length > 0) {
    const requestedFingerprints = createSetFromArray(
      fingerprintCallerRules(requested.allowCallers),
    );
    for (let i = 0; i < active.allowCallerFingerprints.length; i++) {
      const fp = active.allowCallerFingerprints[i];
      if (!safeSetHas(requestedFingerprints, fp)) {
        return "allowCallers has broader allowlist rules in active policy";
      }
    }
  }
  return null;
}

function createPolicySnapshot(
  resolved: ResolvedNoEvalConfig,
  locked: boolean,
): InstalledPermanentPolicy {
  const obj = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(obj, "auditMode", resolved.auditMode);
  setOwnDataProperty(obj, "locked", locked);
  setOwnDataProperty(
    obj,
    "excludeViolationTypes",
    nativeObjectFreeze(safeSetToArray(resolved.excludeViolationTypes)),
  );
  setOwnDataProperty(obj, "blockStringTimers", resolved.blockStringTimers);
  setOwnDataProperty(obj, "blockShadowRealm", resolved.blockShadowRealm);
  setOwnDataProperty(obj, "blockWebAssembly", resolved.blockWebAssembly);
  setOwnDataProperty(obj, "prepareStackTrace", resolved.prepareStackTrace);
  setOwnDataProperty(obj, "allowOptOut", resolved.allowOptOut);
  setOwnDataProperty(
    obj,
    "allowCallerFingerprints",
    fingerprintCallerRules(resolved.allowCallers),
  );
  setOwnDataProperty(obj, "logViolations", resolved.logViolations);
  return nativeObjectFreeze(obj) as unknown as InstalledPermanentPolicy;
}

function readCrossBundlePolicy(): InstalledPermanentPolicy | null {
  const desc = nativeGetOwnPropertyDescriptor(
    globalThis,
    NO_EVAL_POLICY_SYMBOL,
  );
  if (
    !desc ||
    desc.configurable !== false ||
    desc.writable !== false ||
    !isObjectLike(desc.value)
  ) {
    return null;
  }
  return desc.value as InstalledPermanentPolicy;
}

function assertNoPolicyDowngrade(
  active: InstalledPermanentPolicy,
  requested: ResolvedNoEvalConfig,
  boundaryFn?: StackBoundaryFn,
): void {
  const reason = describePolicyDowngrade(active, requested);
  if (reason === null) {
    return;
  }
  const message = `no-eval: cannot silently downgrade enforcement — realm was already initialized with a weaker policy (${reason})`;
  const caller = captureImmediateCaller(boundaryFn);
  const violation: NoEvalViolation = {
    timestamp: getSafeTimestamp(),
    type: "tamper_attempt",
    path: "installNoEval",
    message,
    ...(caller !== undefined ? { caller } : {}),
    stack: captureSafeStackString(),
  };
  emitNoEvalViolationLog(violation, "block", requested);
  throw new nativeError(message);
}

let permanentReadOnlyHandle: NoEvalLockHandle | null = null;
let permanentInstalledPolicy: InstalledPermanentPolicy | null = null;
let permanentLocked = false;
let beforePermanentLockHook:
  | ((incoming: { readonly auditMode: boolean }) => void)
  | null = null;

function isNonConfigurableAccessor(target: object, prop: PropertyKey): boolean {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  return (
    desc !== undefined &&
    desc.configurable === false &&
    typeof desc.get === "function"
  );
}

function isRealmLockedAcrossBundles(): boolean {
  const markerDesc = nativeGetOwnPropertyDescriptor(
    globalThis,
    NO_EVAL_LOCKED_SYMBOL,
  );
  if (
    !markerDesc ||
    markerDesc.value !== true ||
    markerDesc.configurable !== false ||
    markerDesc.writable !== false
  ) {
    return false;
  }
  return (
    isNonConfigurableAccessor(nativeFunctionProto, "constructor") &&
    isNonConfigurableAccessor(globalThis, "eval") &&
    isNonConfigurableAccessor(globalThis, "Function")
  );
}

/**
 * Internal hook so `NoEvalBox` can cleanly release reversible patches before
 * permanent lockdown captures true originals.
 */
export function registerBeforePermanentLockHook(
  hook: (incoming: { readonly auditMode: boolean }) => void,
): void {
  beforePermanentLockHook = hook;
}

/**
 * Returns `true` if permanent lockdown via `installNoEval()` is active
 * (including across separate bundled copies in the same JS realm).
 */
export function isNoEvalLocked(): boolean {
  return permanentLocked || isRealmLockedAcrossBundles();
}

function createDeniedOptOutMethods(
  recordTamper: (
    methodName: string,
    boundaryFn?: StackBoundaryFn,
  ) => NoEvalViolation,
): Pick<NoEvalLockHandle, "allowEval" | "allowEvalAsync"> {
  const deniedAllowEval = function noEvalDeniedAllowEval<T>(
    _fn: () => T,
    _options?: NoEvalAllowOptions,
  ): T {
    const violation = recordTamper(
      "allowEval",
      deniedAllowEval as StackBoundaryFn,
    );
    throw new NoEvalViolationError(violation.message, violation);
  };
  const deniedAllowEvalAsync = async function noEvalDeniedAllowEvalAsync<T>(
    _fn: () => Promise<T>,
    _options?: NoEvalAllowOptions,
  ): Promise<T> {
    const violation = recordTamper(
      "allowEvalAsync",
      deniedAllowEvalAsync as StackBoundaryFn,
    );
    throw new NoEvalViolationError(violation.message, violation);
  };
  return {
    allowEval: deniedAllowEval,
    allowEvalAsync: deniedAllowEvalAsync,
  };
}

/**
 * Permanently lock down the current JavaScript realm against dynamic code
 * generation (`eval`, `Function` constructors, `.constructor` escape chains,
 * string-form timers, `ShadowRealm`, `Error.prepareStackTrace`, and optional
 * `WebAssembly`).
 *
 * Security invariants:
 * - Only the **first** caller receives a capability handle with working
 *   `allowEval()` / `allowEvalAsync()` (when `allowOptOut` is `true`, the
 *   default). Any subsequent call to `installNoEval()` returns a read-only
 *   handle whose `allowEval()` / `allowEvalAsync()` throw `NoEvalViolationError`
 *   (`"tamper_attempt"`), so third-party code cannot mint an opt-out handle.
 * - When `allowOptOut: false` (used by `no-eval/lock`), even the returned
 *   handle has opt-out permanently disabled with zero `AsyncLocalStorage`
 *   allocation.
 */
export function installNoEval(
  options?: InstallNoEvalOptions,
): NoEvalLockHandle {
  const requested = resolveNoEvalConfig(options);

  if (permanentReadOnlyHandle !== null) {
    if (permanentInstalledPolicy !== null) {
      assertNoPolicyDowngrade(
        permanentInstalledPolicy,
        requested,
        installNoEval as StackBoundaryFn,
      );
    }
    return permanentReadOnlyHandle;
  }

  // Another bundled copy of `no-eval` (e.g. a separate Next.js server chunk
  // or CJS/ESM pair) already initialized permanent state in this realm.
  const crossBundlePolicy = readCrossBundlePolicy();
  const lockedAcrossBundles = isRealmLockedAcrossBundles();
  if (crossBundlePolicy !== null) {
    assertNoPolicyDowngrade(
      crossBundlePolicy,
      requested,
      installNoEval as StackBoundaryFn,
    );
  }
  if (lockedAcrossBundles || crossBundlePolicy?.auditMode) {
    const isEffectivelyLocked =
      lockedAcrossBundles &&
      (crossBundlePolicy === null || crossBundlePolicy.locked);
    const recordCrossBundleTamper = (
      methodName: string,
      boundaryFn?: StackBoundaryFn,
    ): NoEvalViolation => {
      const caller = captureImmediateCaller(boundaryFn);
      const violation: NoEvalViolation = {
        timestamp: getSafeTimestamp(),
        type: "tamper_attempt",
        path: `NoEvalLockHandle.${methodName}`,
        message: `NoEvalLockHandle.${methodName} is unavailable on a secondary read-only handle`,
        ...(caller !== undefined ? { caller } : {}),
        stack: captureSafeStackString(),
      };
      emitNoEvalViolationLog(violation, "block", {
        logViolations: true,
        logEmptyProbes: false,
      });
      return violation;
    };
    const denied = createDeniedOptOutMethods(recordCrossBundleTamper);
    const existingHandle: NoEvalLockHandle = nativeObjectFreeze({
      isLocked(): boolean {
        return isEffectivelyLocked;
      },
      getViolations(): readonly NoEvalViolation[] {
        return [];
      },
      clearViolations(): void {
        // Violations are owned by the installing bundle instance
      },
      getPatchFailures(): readonly string[] {
        return [];
      },
      allowEval: denied.allowEval,
      allowEvalAsync: denied.allowEvalAsync,
    });
    permanentLocked = isEffectivelyLocked;
    permanentInstalledPolicy = crossBundlePolicy;
    permanentReadOnlyHandle = existingHandle;
    return existingHandle;
  }

  // If a reversible NoEvalBox is currently active, refuse downgrading active
  // enforcing scopes into auditMode, and otherwise restore reversible patches
  // first so permanent lockdown wraps the true native descriptors cleanly.
  if (beforePermanentLockHook !== null) {
    beforePermanentLockHook({ auditMode: requested.auditMode });
  }

  const resolved = requested;
  const violationStore = createViolationStore(MAX_STORED_VIOLATIONS);
  let inCallback = false;

  interface OptOutToken {
    active: boolean;
    readonly types: ReadonlySet<NoEvalViolationType>;
  }

  const EMPTY_OPT_OUT_TYPES: ReadonlySet<NoEvalViolationType> =
    new NativeSet<NoEvalViolationType>();
  const SUSPENDED_OPT_OUT_TOKEN: OptOutToken = nativeObjectFreeze(
    (() => {
      const token = nativeObjectCreate(null) as Record<string, unknown>;
      setOwnDataProperty(token, "active", false);
      setOwnDataProperty(token, "types", EMPTY_OPT_OUT_TYPES);
      return token;
    })(),
  ) as unknown as OptOutToken;

  const createOptOutToken = (
    types: ReadonlySet<NoEvalViolationType>,
  ): OptOutToken => {
    const token = nativeObjectCreate(null) as Record<string, unknown>;
    setOwnDataProperty(token, "active", true);
    nativeDefineProperty(
      token,
      "types",
      createNullProtoDataDescriptor(types, false, true, false),
    );
    return token as unknown as OptOutToken;
  };

  const allowOptOut = resolved.allowOptOut;
  const optOutAls: AsyncContextStorage<OptOutToken> | null = allowOptOut
    ? createAsyncContextStorage<OptOutToken>()
    : null;
  const syncAllowStack: Array<ReadonlySet<NoEvalViolationType>> = [];

  const isOptedOut = (type: NoEvalViolationType): boolean => {
    if (!allowOptOut) {
      return false;
    }
    if (optOutAls !== null) {
      const token = optOutAls.getStore();
      return (
        token !== undefined &&
        safeHasOwn(token, "active") &&
        token.active === true &&
        safeSetHas(token.types, type)
      );
    }
    if (syncAllowStack.length > 0) {
      return safeSetHas(syncAllowStack[syncAllowStack.length - 1], type);
    }
    return false;
  };

  const controller: PatchController = {
    isActive(): boolean {
      return true;
    },
    shouldBlock(
      type: NoEvalViolationType,
      boundaryFn?: StackBoundaryFn,
    ): boolean {
      if (
        resolved.auditMode ||
        safeSetHas(resolved.excludeViolationTypes, type)
      ) {
        return false;
      }
      if (isOptedOut(type)) {
        return false;
      }
      if (isAllowedByCaller(type, resolved.allowCallers, boundaryFn)) {
        return false;
      }
      return true;
    },
    shouldAudit(
      type: NoEvalViolationType,
      boundaryFn?: StackBoundaryFn,
    ): boolean {
      if (
        !resolved.auditMode ||
        safeSetHas(resolved.excludeViolationTypes, type)
      ) {
        return false;
      }
      if (isOptedOut(type)) {
        return false;
      }
      if (isAllowedByCaller(type, resolved.allowCallers, boundaryFn)) {
        return false;
      }
      return true;
    },
    isFeatureEnabled(feature: FeatureFlag): boolean {
      return resolved[feature];
    },
    getPrepareStackTraceMode(): NoEvalPrepareStackTraceMode {
      return resolved.prepareStackTrace;
    },
    isOptOutActive(): boolean {
      if (!allowOptOut) {
        return false;
      }
      if (optOutAls !== null) {
        const currentToken = optOutAls.getStore();
        return (
          currentToken !== undefined &&
          safeHasOwn(currentToken, "active") &&
          currentToken.active === true
        );
      }
      return syncAllowStack.length > 0;
    },
    runWithoutOptOut<T>(fn: () => T): T {
      if (!allowOptOut) {
        return fn();
      }
      if (optOutAls !== null) {
        const currentToken = optOutAls.getStore();
        if (
          !currentToken ||
          !safeHasOwn(currentToken, "active") ||
          currentToken.active !== true
        ) {
          return fn();
        }
        return optOutAls.run(SUSPENDED_OPT_OUT_TOKEN, fn);
      }
      if (syncAllowStack.length === 0) {
        return fn();
      }
      defineIndexProperty(
        syncAllowStack,
        syncAllowStack.length,
        EMPTY_OPT_OUT_TYPES,
      );
      try {
        return fn();
      } finally {
        if (syncAllowStack.length > 0) {
          syncAllowStack.length -= 1;
        }
      }
    },
    recordViolation(
      type: NoEvalViolationType,
      path: string,
      message: string,
      meta?: RecordViolationMeta,
    ): NoEvalViolation {
      const caller = captureImmediateCaller(meta?.boundaryFn);
      const isEmptyProbe =
        meta !== undefined &&
        safeHasOwn(meta, "emptyProbe") &&
        meta.emptyProbe === true;
      const violation = violationStore.record({
        timestamp: getSafeTimestamp(),
        type,
        path,
        message,
        ...(caller !== undefined ? { caller } : {}),
        stack: captureSafeStackString(),
        ...(isEmptyProbe ? { emptyProbe: true } : {}),
      });
      const mode: "block" | "audit" =
        meta?.mode ?? (resolved.auditMode ? "audit" : "block");
      if (!inCallback) {
        inCallback = true;
        try {
          emitNoEvalViolationLog(violation, mode, resolved);
          if (resolved.onViolation) {
            resolved.onViolation(violation);
          }
        } catch {
          // Never let user telemetry break runtime enforcement
        } finally {
          inCallback = false;
        }
      }
      return violation;
    },
  };

  const session = applyNoEvalPatches(
    controller,
    {
      blockStringTimers: resolved.blockStringTimers,
      blockShadowRealm: resolved.blockShadowRealm,
      blockWebAssembly: resolved.blockWebAssembly,
      prepareStackTrace: resolved.prepareStackTrace,
    },
    true,
    resolved.auditMode,
  );

  const patchFailuresSnapshot: readonly string[] = cloneArray(
    session.patchFailures,
  );
  const criticalFailures = findCriticalPatchFailures(
    patchFailuresSnapshot,
    resolved.excludeViolationTypes,
  );
  const hasCriticalFailure = criticalFailures.length > 0;
  const isEffectivelyLocked = !resolved.auditMode && !hasCriticalFailure;

  if (hasCriticalFailure) {
    let failedList = "";
    for (let i = 0; i < criticalFailures.length; i++) {
      if (i > 0) failedList += ", ";
      failedList += criticalFailures[i];
    }
    const criticalMessage = `installNoEval failed to patch critical enforcement target(s): ${failedList}`;
    controller.recordViolation(
      "tamper_attempt",
      "installNoEval",
      criticalMessage,
      {
        boundaryFn: installNoEval as StackBoundaryFn,
        mode: resolved.auditMode ? "audit" : "block",
      },
    );
  }

  const installedPolicy = createPolicySnapshot(resolved, isEffectivelyLocked);
  permanentInstalledPolicy = installedPolicy;
  permanentLocked = isEffectivelyLocked;

  if (isEffectivelyLocked) {
    try {
      nativeDefineProperty(
        globalThis,
        NO_EVAL_LOCKED_SYMBOL,
        createNullProtoDataDescriptor(true, false, false, false),
      );
    } catch {
      // Non-extensible globalThis; local permanentLocked still tracks lock state
    }
  }
  try {
    nativeDefineProperty(
      globalThis,
      NO_EVAL_POLICY_SYMBOL,
      createNullProtoDataDescriptor(installedPolicy, false, false, false),
    );
  } catch {
    // Non-extensible globalThis; local permanentInstalledPolicy still tracks policy
  }

  const deniedOptOut = createDeniedOptOutMethods((methodName, boundaryFn) => {
    const path = `NoEvalLockHandle.${methodName}`;
    const message = allowOptOut
      ? `${path} is unavailable on a secondary read-only handle`
      : `${path} is disabled because allowOptOut is false`;
    return controller.recordViolation("tamper_attempt", path, message, {
      boundaryFn,
      mode: "block",
    });
  });

  // Always hand subsequent callers a separate frozen read-only handle whose
  // `clearViolations()` is a no-op — even when `allowOptOut: false`.
  permanentReadOnlyHandle = nativeObjectFreeze({
    isLocked(): boolean {
      return isEffectivelyLocked;
    },
    getViolations(): readonly NoEvalViolation[] {
      return violationStore.getAll();
    },
    clearViolations(): void {
      // Secondary read-only handles cannot clear the primary owner's violations
    },
    getPatchFailures(): readonly string[] {
      return cloneArray(patchFailuresSnapshot);
    },
    allowEval: deniedOptOut.allowEval,
    allowEvalAsync: deniedOptOut.allowEvalAsync,
  });

  if (!allowOptOut) {
    const lockedHandle: NoEvalLockHandle = nativeObjectFreeze({
      isLocked(): boolean {
        return isEffectivelyLocked;
      },
      getViolations(): readonly NoEvalViolation[] {
        return violationStore.getAll();
      },
      clearViolations(): void {
        violationStore.clear();
      },
      getPatchFailures(): readonly string[] {
        return cloneArray(patchFailuresSnapshot);
      },
      allowEval: deniedOptOut.allowEval,
      allowEvalAsync: deniedOptOut.allowEvalAsync,
    });
    return lockedHandle;
  }

  const capabilityHandle: NoEvalLockHandle = nativeObjectFreeze({
    isLocked(): boolean {
      return isEffectivelyLocked;
    },
    getViolations(): readonly NoEvalViolation[] {
      return violationStore.getAll();
    },
    clearViolations(): void {
      violationStore.clear();
    },
    getPatchFailures(): readonly string[] {
      return cloneArray(patchFailuresSnapshot);
    },
    allowEval<T>(fn: () => T, allowOptions?: NoEvalAllowOptions): T {
      const allowedTypes = resolveAllowTypes(
        readOwnOption(allowOptions, "types"),
      );
      if (optOutAls !== null) {
        const token = createOptOutToken(allowedTypes);
        try {
          return optOutAls.run(token, fn);
        } finally {
          token.active = false;
        }
      }
      defineIndexProperty(syncAllowStack, syncAllowStack.length, allowedTypes);
      try {
        return fn();
      } finally {
        if (syncAllowStack.length > 0) {
          syncAllowStack.length -= 1;
        }
      }
    },
    async allowEvalAsync<T>(
      fn: () => Promise<T>,
      allowOptions?: NoEvalAllowOptions,
    ): Promise<T> {
      if (optOutAls === null) {
        throw new nativeError(
          "no-eval: allowEvalAsync() requires AsyncLocalStorage, which is unavailable in this environment (use synchronous allowEval() or allowCallers instead)",
        );
      }
      const allowedTypes = resolveAllowTypes(
        readOwnOption(allowOptions, "types"),
      );
      const token = createOptOutToken(allowedTypes);
      try {
        return await optOutAls.run(token, fn);
      } finally {
        token.active = false;
      }
    },
  });

  return capabilityHandle;
}
