/**
 * Core runtime hardening engine for `no-eval`.
 *
 * Zero Node-only imports: works natively in Node.js, Bun, Deno, Edge runtimes,
 * and Browsers.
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
const nativeError = Error;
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
const nativeMapGet = Map.prototype.get;
const nativeStringSplit = String.prototype.split;
const nativeStringTrim = String.prototype.trim;
const nativeStringStartsWith = String.prototype.startsWith;
const nativeStringEndsWith = String.prototype.endsWith;
const nativeStringIncludes = String.prototype.includes;
const nativeStringIndexOf = String.prototype.indexOf;
const nativeStringLastIndexOf = String.prototype.lastIndexOf;
const nativeStringSlice = String.prototype.slice;
const nativeStringReplaceAll = String.prototype.replaceAll;
// biome-ignore lint/style/noRestrictedGlobals: captures intrinsic RegExp.prototype.test before user code can tamper with it
const nativeRegExpTest = RegExp.prototype.test;
const NativeDate = Date;
const nativeDateNow = Date.now;
const nativeDateToISOString = Date.prototype.toISOString;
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

export function safeSetHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return nativeReflectApply(
    nativeSetHas as (this: ReadonlySet<T>, v: T) => boolean,
    set,
    [value],
  );
}

function safeMapGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  return nativeReflectApply(
    nativeMapGet as (this: Map<K, V>, k: K) => V | undefined,
    map,
    [key],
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

function cloneArgsArray(args: readonly unknown[]): unknown[] {
  const len = args.length;
  const copy = new NativeArray<unknown>(len);
  for (let i = 0; i < len; i++) {
    defineIndexProperty(copy, i, args[i]);
  }
  return copy;
}

const MAX_STORED_VIOLATIONS = 1000;

/**
 * Default violation types permitted by `handle.allowEval()` / `allowCallers`
 * when `types` is omitted. Intentionally excludes `"tamper_attempt"` so
 * opted-out or allowlisted code cannot unpatch global lockdown.
 */
const DEFAULT_CODEGEN_VIOLATION_TYPES: ReadonlySet<NoEvalViolationType> =
  new Set<NoEvalViolationType>([
    "eval",
    "function_constructor",
    "async_function_constructor",
    "generator_function_constructor",
    "async_generator_function_constructor",
    "timer_string_eval",
    "shadow_realm",
    "error_prepare_stack_trace",
    "webassembly",
  ]);

function resolveAllowTypes(
  types?: readonly NoEvalViolationType[],
): ReadonlySet<NoEvalViolationType> {
  if (types === undefined) {
    return DEFAULT_CODEGEN_VIOLATION_TYPES;
  }
  return new Set(types);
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
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const rawPattern = readOwnOption(rule, "pattern");
    const rawTypes = readOwnOption(rule, "types");
    const rawMatch = readOwnOption(rule, "match");
    const pattern =
      typeof rawPattern === "string"
        ? nativeReflectApply(nativeStringReplaceAll, rawPattern, ["\\", "/"])
        : rawPattern;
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
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return nativeReflectApply(nativeRegExpTest, pattern, [frame]);
}

function parseStackLines(rawStack: string, skipLeading = 0): string[] {
  const lines = nativeReflectApply(nativeStringSplit, rawStack, ["\n"]);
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
    const normalized = nativeReflectApply(nativeStringReplaceAll, trimmed, [
      "\\",
      "/",
    ]);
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
 * Wrap a V8 CallSite object in a frozen facade whose frozen null-prototype
 * prototype exposes bound safe CallSite delegators (preserving compatibility
 * with Vite/Vitest `Object.getOwnPropertyNames(Object.getPrototypeOf(site))`
 * and `source-map-support` `Object.create(Object.getPrototypeOf(site))`),
 * while `getFunction()` and `getThis()` always return `undefined`.
 *
 * Uses only saved native primordials and index loops so tampering with
 * `Array.prototype`, `Object.prototype`, `Function.prototype`, or
 * `WeakMap.prototype` cannot intercept raw CallSite objects.
 */
function sanitizeCallSite(site: unknown): unknown {
  if (!isObjectLike(site)) {
    return site;
  }
  const rawSite = site as Record<string, unknown>;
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
    const fn = rawSite[methodName];
    if (typeof fn === "function") {
      nativeDefineProperty(
        proto,
        methodName,
        createNullProtoDataDescriptor(
          (): unknown =>
            nativeReflectApply(
              fn as (...a: unknown[]) => unknown,
              site,
              EMPTY_ARGS,
            ),
          false,
          true,
          false,
        ),
      );
    }
  }
  nativeObjectFreeze(proto);
  return nativeObjectFreeze(nativeObjectCreate(proto));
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
  try {
    return fn();
  } finally {
    internalPrepareMode = previous;
  }
}

/**
 * Extract an authentic location-only string (`<normalizedFile>:<line>:<col>`)
 * from a raw V8 `CallSite` without including attacker-controlled function names.
 */
function extractCallSiteLocation(site: unknown): string {
  if (!isObjectLike(site)) {
    return "<anonymous>";
  }
  const rawSite = site as Record<string, unknown>;
  let fileName: unknown;
  if (typeof rawSite.getFileName === "function") {
    fileName = nativeReflectApply(
      rawSite.getFileName as () => unknown,
      site,
      EMPTY_ARGS,
    );
  }
  if (
    (typeof fileName !== "string" || fileName === "") &&
    typeof rawSite.getScriptNameOrSourceURL === "function"
  ) {
    fileName = nativeReflectApply(
      rawSite.getScriptNameOrSourceURL as () => unknown,
      site,
      EMPTY_ARGS,
    );
  }
  if (typeof fileName !== "string" || fileName === "") {
    return "<anonymous>";
  }
  const normalizedFile = nativeReflectApply(nativeStringReplaceAll, fileName, [
    "\\",
    "/",
  ]);
  let linePart = "";
  if (typeof rawSite.getLineNumber === "function") {
    const line = nativeReflectApply(
      rawSite.getLineNumber as () => unknown,
      site,
      EMPTY_ARGS,
    );
    if (typeof line === "number") {
      linePart = `:${line}`;
      if (typeof rawSite.getColumnNumber === "function") {
        const col = nativeReflectApply(
          rawSite.getColumnNumber as () => unknown,
          site,
          EMPTY_ARGS,
        );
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
  if (isTrustedPrepareStackTraceActive()) {
    return false;
  }
  let current: object | null = nativeError;
  let depth = 0;
  while (current !== null && depth < 64) {
    depth++;
    const desc = nativeGetOwnPropertyDescriptor(current, "prepareStackTrace");
    if (desc !== undefined) {
      if (safeHasOwn(desc, "get") || safeHasOwn(desc, "set")) {
        // Reject any own or inherited accessor without invoking it so a
        // stateful getter cannot return undefined here and a formatter later.
        return true;
      }
      if (safeHasOwn(desc, "value") && desc.value !== undefined) {
        return true;
      }
      return false;
    }
    current = nativeGetPrototypeOf(current);
  }
  return current !== null;
}

export function captureSafeStackString(): string | undefined {
  return withInternalPrepareMode("native", () => {
    const raw = new nativeError().stack;
    return typeof raw === "string" ? raw : undefined;
  });
}

function captureExternalNativeStackLines(
  boundaryFn?: (...args: never[]) => unknown,
): string[] {
  if (nativeCaptureStackTrace && boundaryFn) {
    const raw = withInternalPrepareMode("native", () => {
      const holder: { stack?: unknown } = {};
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
  return parseStackLines(raw, 4);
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
): string[] {
  if (hasUntrustedExternalPrepareStackTrace()) {
    return [];
  }

  if (
    isTrustedPrepareStackTraceActive() &&
    nativeCaptureStackTrace &&
    boundaryFn
  ) {
    const rawStructured = withInternalPrepareMode("structured", () => {
      const holder: { stack?: unknown } = {};
      nativeCaptureStackTrace(holder, boundaryFn);
      return holder.stack;
    });
    if (nativeArrayIsArray(rawStructured)) {
      const len = rawStructured.length;
      const locations = new NativeArray<string>(len);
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
  const locations = new NativeArray<string>(len);
  for (let i = 0; i < len; i++) {
    defineIndexProperty(locations, i, extractLocationFromStackLine(lines[i]));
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
      if (matchesCallerPattern(immediateCaller, rule.pattern)) {
        return true;
      }
    } else {
      for (let j = 0; j < locations.length; j++) {
        if (matchesCallerPattern(locations[j], rule.pattern)) {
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
    return Math.floor(nativePerformanceTimeOrigin + nativePerformanceNow());
  }
  return nativeDateNow();
}

export function generateExecutionId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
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
  const isoTimestamp = nativeReflectApply(
    nativeDateToISOString,
    new NativeDate(violation.timestamp),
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
  if (config.logger) {
    try {
      config.logger(line, violation);
    } catch {
      // Never let a user logger break enforcement
    }
    return;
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
    new Set(readOwnOption(options, "excludeViolationTypes") ?? []),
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
      if (
        a.pattern.source !== b.pattern.source ||
        a.pattern.flags !== b.pattern.flags
      ) {
        return false;
      }
    }
    if (a.types.size !== b.types.size) return false;
    for (const t of a.types) {
      if (!b.types.has(t)) return false;
    }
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
  if (left.excludeViolationTypes.size !== right.excludeViolationTypes.size) {
    return false;
  }
  for (const item of left.excludeViolationTypes) {
    if (!right.excludeViolationTypes.has(item)) {
      return false;
    }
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
}

export interface AppliedPatchSession {
  readonly patchFailures: readonly string[];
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
    const toPrim = (value as Record<PropertyKey, unknown>)[Symbol.toPrimitive];
    if (typeof toPrim === "function") {
      const prim = nativeReflectApply(
        toPrim as (hint: string) => unknown,
        value,
        ["string"],
      );
      if (typeof prim === "symbol") {
        return prim;
      }
      return String(prim);
    }
  }
  return String(value);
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
): AppliedPatchSession {
  const originals: OriginalDescriptorEntry[] = [];
  const patchFailures: string[] = [];
  const structuralProtectedTargets = new Set<object>();
  const protectedProperties = new Map<object, Set<PropertyKey>>();

  const addProtectedProperty = (target: object, prop: PropertyKey): void => {
    let props = protectedProperties.get(target);
    if (!props) {
      props = new Set<PropertyKey>();
      protectedProperties.set(target, props);
    }
    props.add(prop);
  };

  const recordOriginal = (
    target: object,
    prop: PropertyKey,
    descriptor: PropertyDescriptor | undefined,
  ): void => {
    if (!permanent) {
      originals.push({ target, prop, descriptor });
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
        patchFailures.push(path);
        return false;
      }
      recordOriginal(target, prop, originalDescriptor);
      addProtectedProperty(target, prop);

      let fallbackValue = readOwnValue(target, prop);

      const guardedSet = function noEvalAccessorSet(value: unknown): void {
        const gated = isGateActive();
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
        }
        if (!permanent) {
          fallbackValue = value;
        }
      };

      nativeDefineProperty(target, prop, {
        get() {
          if (controller.isActive() && isGateActive()) {
            return proxyValue;
          }
          return fallbackValue;
        },
        set: guardedSet,
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent,
      });
      return true;
    } catch {
      patchFailures.push(path);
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
    structuralProtectedTargets.add(rawEval as object);
    structuralProtectedTargets.add(evalProxy as object);
  }
  if (functionProxy !== undefined) {
    installGuardedAccessor(
      globalThis,
      "Function",
      functionProxy,
      "globalThis.Function",
    );
    structuralProtectedTargets.add(rawFunction as object);
    structuralProtectedTargets.add(functionProxy as object);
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
        patchFailures.push(path);
        return;
      }
      recordOriginal(prototype, "constructor", originalDescriptor);
      addProtectedProperty(prototype, "constructor");
      structuralProtectedTargets.add(prototype);

      const ctorSet = function noEvalCtorSet(
        this: unknown,
        value: unknown,
      ): void {
        // Preserve legitimate subclass / instance `this.constructor = ...`
        // assignments when `this` is NOT the prototype itself.
        if (this !== prototype && isObjectLike(this)) {
          nativeDefineProperty(this, "constructor", {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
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
        if (!permanent) {
          nativeDefineProperty(prototype, "constructor", {
            value,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
      };

      nativeDefineProperty(prototype, "constructor", {
        get() {
          return proxyCtor;
        },
        set: ctorSet,
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent,
      });
    } catch {
      patchFailures.push(path);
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
    structuralProtectedTargets.add(rawAsyncFunction as object);
    structuralProtectedTargets.add(asyncFunctionProxy as object);
    addProtectedProperty(rawAsyncFunction as object, "prototype");
    addProtectedProperty(asyncFunctionProxy as object, "prototype");
  }
  if (genFnProto && generatorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      genFnProto,
      generatorFunctionProxy,
      "GeneratorFunction.prototype.constructor",
    );
    structuralProtectedTargets.add(rawGeneratorFunction as object);
    structuralProtectedTargets.add(generatorFunctionProxy as object);
    addProtectedProperty(rawGeneratorFunction as object, "prototype");
    addProtectedProperty(generatorFunctionProxy as object, "prototype");
  }
  if (asyncGenFnProto && asyncGeneratorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      asyncGenFnProto,
      asyncGeneratorFunctionProxy,
      "AsyncGeneratorFunction.prototype.constructor",
    );
    structuralProtectedTargets.add(rawAsyncGeneratorFunction as object);
    structuralProtectedTargets.add(asyncGeneratorFunctionProxy as object);
    addProtectedProperty(rawAsyncGeneratorFunction as object, "prototype");
    addProtectedProperty(asyncGeneratorFunctionProxy as object, "prototype");
  }

  // 5. Error.prepareStackTrace protection
  let errorPrepareStackTracePatched = false;
  let installedPrepareStackTraceGetter: (() => unknown) | undefined;
  const ensureErrorPrepareStackTracePatched = (): void => {
    if (errorPrepareStackTracePatched) return;
    errorPrepareStackTracePatched = true;

    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        nativeError,
        "prepareStackTrace",
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        patchFailures.push("Error.prepareStackTrace");
      } else {
        recordOriginal(nativeError, "prepareStackTrace", originalDescriptor);
        addProtectedProperty(nativeError, "prepareStackTrace");
        structuralProtectedTargets.add(nativeError);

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

        const rawToSanitized = new NativeWeakMap<PrepareFn, PrepareFn>();
        const sanitizedToRaw = new NativeWeakMap<PrepareFn, PrepareFn>();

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
            return nativeReflectApply(fn, this, [err, safeSites]);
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
            const shouldSanitize = withInternalPrepareMode(
              "native",
              () =>
                controller.isActive() &&
                controller.getPrepareStackTraceMode() === "sanitize" &&
                controller.shouldBlock("error_prepare_stack_trace"),
            );
            if (shouldSanitize) {
              return getOrCreateSanitizedPrepare(rawPrepareValue as PrepareFn);
            }
            return rawPrepareValue;
          };

        nativeDefineProperty(nativeError, "prepareStackTrace", {
          get: prepareStackTraceGet,
          set: prepareStackTraceSet,
          enumerable: originalDescriptor?.enumerable ?? false,
          configurable: !permanent,
        });
        installedPrepareStackTraceGetter = prepareStackTraceGet;
        nativeReflectApply(nativeSetAdd, trustedPrepareStackTraceGetters, [
          prepareStackTraceGet,
        ]);
      }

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
        const errorDeleteTrap = function noEvalErrorDelete(
          target: ErrorConstructor,
          prop: PropertyKey,
        ): boolean {
          if (
            prop === "prepareStackTrace" &&
            controller.isActive() &&
            controller.getPrepareStackTraceMode() !== "allow"
          ) {
            const violationType: NoEvalViolationType =
              controller.getPrepareStackTraceMode() === "block"
                ? "error_prepare_stack_trace"
                : "tamper_attempt";
            if (
              controller.shouldBlock(
                violationType,
                errorDeleteTrap as StackBoundaryFn,
              )
            ) {
              const message =
                "Error.prepareStackTrace deletion is blocked by no-eval";
              const violation = controller.recordViolation(
                violationType,
                "Error.prepareStackTrace",
                message,
                {
                  boundaryFn: errorDeleteTrap as StackBoundaryFn,
                  mode: "block",
                },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (
              controller.shouldAudit(
                violationType,
                errorDeleteTrap as StackBoundaryFn,
              )
            ) {
              controller.recordViolation(
                violationType,
                "Error.prepareStackTrace",
                "Error.prepareStackTrace deleted (audit mode)",
                {
                  boundaryFn: errorDeleteTrap as StackBoundaryFn,
                  mode: "audit",
                },
              );
            }
          }
          return nativeReflectDeleteProperty(target, prop);
        };

        const errorDefineTrap = function noEvalErrorDefine(
          target: ErrorConstructor,
          prop: PropertyKey,
          descriptor: PropertyDescriptor,
        ): boolean {
          if (
            prop === "prepareStackTrace" &&
            controller.isActive() &&
            controller.getPrepareStackTraceMode() !== "allow"
          ) {
            const violationType: NoEvalViolationType =
              controller.getPrepareStackTraceMode() === "block"
                ? "error_prepare_stack_trace"
                : "tamper_attempt";
            if (
              controller.shouldBlock(
                violationType,
                errorDefineTrap as StackBoundaryFn,
              )
            ) {
              const message =
                "Error.prepareStackTrace redefinition is blocked by no-eval";
              const violation = controller.recordViolation(
                violationType,
                "Error.prepareStackTrace",
                message,
                {
                  boundaryFn: errorDefineTrap as StackBoundaryFn,
                  mode: "block",
                },
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (
              controller.shouldAudit(
                violationType,
                errorDefineTrap as StackBoundaryFn,
              )
            ) {
              controller.recordViolation(
                violationType,
                "Error.prepareStackTrace",
                "Error.prepareStackTrace redefined (audit mode)",
                {
                  boundaryFn: errorDefineTrap as StackBoundaryFn,
                  mode: "audit",
                },
              );
            }
          }
          return nativeReflectDefineProperty(target, prop, descriptor);
        };

        const errorSetProtoTrap = function noEvalErrorSetProto(
          target: ErrorConstructor,
          proto: object | null,
        ): boolean {
          if (
            controller.isActive() &&
            controller.shouldBlock(
              "tamper_attempt",
              errorSetProtoTrap as StackBoundaryFn,
            )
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
            controller.isActive() &&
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
          () => controller.getPrepareStackTraceMode() !== "allow",
        );
        addProtectedProperty(errorProxy, "prepareStackTrace");
        addProtectedProperty(nativeError, "prototype");
        addProtectedProperty(errorProxy, "prototype");
        structuralProtectedTargets.add(errorProxy);
        patchPrototypeConstructor(
          nativeError.prototype,
          errorProxy,
          "Error.prototype.constructor",
        );
      }
    } catch {
      patchFailures.push("Error.prepareStackTrace");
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
    structuralProtectedTargets.add(rawShadowRealm as object);
    structuralProtectedTargets.add(shadowRealmProxy as object);
    addProtectedProperty(rawShadowRealm as object, "prototype");
    addProtectedProperty(shadowRealmProxy as object, "prototype");

    const srProto = readOwnValue(rawShadowRealm as object, "prototype");
    if (isObjectLike(srProto)) {
      patchPrototypeConstructor(
        srProto,
        shadowRealmProxy,
        "ShadowRealm.prototype.constructor",
      );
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

    structuralProtectedTargets.add(rawWasm);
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
        structuralProtectedTargets.add(rawMethod as object);
        structuralProtectedTargets.add(methodProxy as object);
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
  structuralProtectedTargets.add(globalThis);
  structuralProtectedTargets.add(nativeObject);
  structuralProtectedTargets.add(nativeObjectProto);
  structuralProtectedTargets.add(nativeReflect);
  structuralProtectedTargets.add(nativeProxy);

  addProtectedProperty(globalThis, "Object");
  addProtectedProperty(globalThis, "Reflect");
  addProtectedProperty(globalThis, "Proxy");
  addProtectedProperty(nativeProxy, "revocable");

  const blockTamper = (
    path: string,
    detail: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    if (controller.shouldBlock("tamper_attempt", boundaryFn)) {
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
  };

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
        patchFailures.push(path);
        return;
      }
      recordOriginal(owner, prop, descriptor);
      addProtectedProperty(owner, prop);

      const original = descriptor.value as (...args: unknown[]) => unknown;

      const guarded = function noEvalMutationGuard(
        this: unknown,
        ...args: unknown[]
      ): unknown {
        const target = args[0];
        if (controller.isActive() && isObjectLike(target)) {
          if (
            prop === "setPrototypeOf" ||
            prop === "freeze" ||
            prop === "seal" ||
            prop === "preventExtensions"
          ) {
            if (safeSetHas(structuralProtectedTargets, target)) {
              blockTamper(
                path,
                "on a protected target",
                guarded as StackBoundaryFn,
              );
            }
          } else if (
            prop === "defineProperty" ||
            prop === "deleteProperty" ||
            prop === "set"
          ) {
            const props = safeMapGet(protectedProperties, target);
            if (props) {
              const key = toPropertyKey(args[1]);
              if (safeSetHas(props, key)) {
                blockTamper(
                  path,
                  `on protected property "${String(key)}"`,
                  guarded as StackBoundaryFn,
                );
              }
              // Forward the already-coerced primitive key to prevent TOCTOU
              // via stateful `toString()` / `[Symbol.toPrimitive]()`.
              const safeArgs = cloneArgsArray(args);
              defineIndexProperty(safeArgs, 1, key);
              return nativeReflectApply(original, this, safeArgs);
            }
          } else if (prop === "defineProperties") {
            const props = safeMapGet(protectedProperties, target);
            const descriptors = args[1];
            if (props && isObjectLike(descriptors)) {
              const snapshot = nativeObjectCreate(null) as Record<
                PropertyKey,
                PropertyDescriptor
              >;
              const ownKeys = nativeReflectOwnKeys(descriptors);
              for (let i = 0; i < ownKeys.length; i++) {
                const key = ownKeys[i];
                const descMeta = nativeGetOwnPropertyDescriptor(
                  descriptors,
                  key,
                );
                if (!descMeta?.enumerable) continue;
                if (safeSetHas(props, key)) {
                  blockTamper(
                    path,
                    `on protected property "${String(key)}"`,
                    guarded as StackBoundaryFn,
                  );
                }
                const entry = (descriptors as Record<PropertyKey, unknown>)[
                  key
                ];
                if (isObjectLike(entry)) {
                  nativeDefineProperty(snapshot, key, {
                    value: entry as PropertyDescriptor,
                    writable: true,
                    enumerable: true,
                    configurable: true,
                  });
                }
              }
              return nativeReflectApply(original, this, [target, snapshot]);
            }
          } else if (prop === "assign") {
            const props = safeMapGet(protectedProperties, target);
            if (props) {
              for (let i = 1; i < args.length; i++) {
                const source = args[i];
                if (!isObjectLike(source)) continue;
                const sourceKeys = nativeReflectOwnKeys(source);
                for (let j = 0; j < sourceKeys.length; j++) {
                  const key = sourceKeys[j];
                  const sourceMeta = nativeGetOwnPropertyDescriptor(
                    source,
                    key,
                  );
                  if (sourceMeta?.enumerable && safeSetHas(props, key)) {
                    blockTamper(
                      path,
                      `on protected property "${String(key)}"`,
                      guarded as StackBoundaryFn,
                    );
                  }
                }
              }
            }
          }
        }
        return nativeReflectApply(original, this, args);
      };

      nativeDefineProperty(owner, prop, {
        ...descriptor,
        value: guarded,
        writable: false,
        configurable: !permanent,
      });
    } catch {
      patchFailures.push(path);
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
        patchFailures.push("Object.prototype.__proto__");
      } else {
        const originalProtoSet = protoDescriptor.set;
        recordOriginal(nativeObjectProto, "__proto__", protoDescriptor);
        addProtectedProperty(nativeObjectProto, "__proto__");

        const protoSet = function noEvalProtoSet(
          this: unknown,
          value: unknown,
        ): unknown {
          if (
            controller.isActive() &&
            isObjectLike(this) &&
            safeSetHas(structuralProtectedTargets, this)
          ) {
            blockTamper(
              "Object.prototype.__proto__",
              "modification on a protected target",
              protoSet as StackBoundaryFn,
            );
          }
          return nativeReflectApply(originalProtoSet, this, [value]);
        };

        nativeDefineProperty(nativeObjectProto, "__proto__", {
          ...protoDescriptor,
          set: protoSet,
          configurable: !permanent,
        });
      }
    }
  } catch {
    patchFailures.push("Object.prototype.__proto__");
  }

  const restore = (): void => {
    if (permanent) return;
    if (installedPrepareStackTraceGetter) {
      nativeReflectApply(nativeSetDelete, trustedPrepareStackTraceGetters, [
        installedPrepareStackTraceGetter,
      ]);
      installedPrepareStackTraceGetter = undefined;
    }
    for (let i = originals.length - 1; i >= 0; i--) {
      const entry = originals[i];
      try {
        if (entry.descriptor) {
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

let permanentReadOnlyHandle: NoEvalLockHandle | null = null;
let permanentLocked = false;
let beforePermanentLockHook: (() => void) | null = null;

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
  const ctorDesc = nativeGetOwnPropertyDescriptor(
    nativeFunctionProto,
    "constructor",
  );
  return (
    ctorDesc !== undefined &&
    ctorDesc.configurable === false &&
    typeof ctorDesc.get === "function"
  );
}

/**
 * Internal hook so `NoEvalBox` can cleanly release reversible patches before
 * permanent lockdown captures true originals.
 */
export function registerBeforePermanentLockHook(hook: () => void): void {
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
  if (permanentReadOnlyHandle !== null) {
    return permanentReadOnlyHandle;
  }

  // Another bundled copy of `no-eval` (e.g. a separate Next.js server chunk
  // or CJS/ESM pair) already permanently locked this realm.
  if (isRealmLockedAcrossBundles()) {
    const recordCrossBundleTamper = (
      methodName: string,
      boundaryFn?: StackBoundaryFn,
    ): NoEvalViolation => ({
      timestamp: getSafeTimestamp(),
      type: "tamper_attempt",
      path: `NoEvalLockHandle.${methodName}`,
      message: `NoEvalLockHandle.${methodName} is unavailable on a secondary read-only handle`,
      caller: captureImmediateCaller(boundaryFn),
      stack: captureSafeStackString(),
    });
    const denied = createDeniedOptOutMethods(recordCrossBundleTamper);
    const existingHandle: NoEvalLockHandle = Object.freeze({
      isLocked(): boolean {
        return true;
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
    permanentLocked = true;
    permanentReadOnlyHandle = existingHandle;
    return existingHandle;
  }

  // If a reversible NoEvalBox is currently active, restore its patches first
  // so permanent lockdown patches the true native descriptors cleanly.
  if (beforePermanentLockHook !== null) {
    beforePermanentLockHook();
  }

  const resolved = resolveNoEvalConfig(options);
  const violations: NoEvalViolation[] = [];
  let inCallback = false;

  const allowOptOut = resolved.allowOptOut;
  const optOutAls: AsyncContextStorage<
    ReadonlySet<NoEvalViolationType>
  > | null = allowOptOut
    ? createAsyncContextStorage<ReadonlySet<NoEvalViolationType>>()
    : null;
  const syncAllowStack: Array<ReadonlySet<NoEvalViolationType>> = [];

  const isOptedOut = (type: NoEvalViolationType): boolean => {
    if (!allowOptOut) {
      return false;
    }
    if (optOutAls !== null) {
      const active = optOutAls.getStore();
      return active !== undefined && safeSetHas(active, type);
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
      const violation: NoEvalViolation = {
        timestamp: getSafeTimestamp(),
        type,
        path,
        message,
        ...(caller !== undefined ? { caller } : {}),
        stack: captureSafeStackString(),
        ...(isEmptyProbe ? { emptyProbe: true } : {}),
      };
      if (violations.length < MAX_STORED_VIOLATIONS) {
        safeArrayPush(violations, violation);
      }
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
  );

  const patchFailuresSnapshot: readonly string[] = [...session.patchFailures];

  try {
    nativeDefineProperty(globalThis, NO_EVAL_LOCKED_SYMBOL, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // Non-extensible globalThis; local permanentLocked still tracks lock state
  }

  permanentLocked = true;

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

  if (!allowOptOut) {
    const lockedHandle: NoEvalLockHandle = Object.freeze({
      isLocked(): boolean {
        return true;
      },
      getViolations(): readonly NoEvalViolation[] {
        return [...violations];
      },
      clearViolations(): void {
        violations.length = 0;
      },
      getPatchFailures(): readonly string[] {
        return [...patchFailuresSnapshot];
      },
      allowEval: deniedOptOut.allowEval,
      allowEvalAsync: deniedOptOut.allowEvalAsync,
    });
    permanentReadOnlyHandle = lockedHandle;
    return lockedHandle;
  }

  // Subsequent calls to installNoEval() get a read-only handle without opt-out
  // capability so untrusted dependencies cannot mint their own opt-out handle.
  permanentReadOnlyHandle = Object.freeze({
    isLocked(): boolean {
      return true;
    },
    getViolations(): readonly NoEvalViolation[] {
      return [...violations];
    },
    clearViolations(): void {
      // Secondary read-only handles cannot clear the primary owner's violations
    },
    getPatchFailures(): readonly string[] {
      return [...patchFailuresSnapshot];
    },
    allowEval: deniedOptOut.allowEval,
    allowEvalAsync: deniedOptOut.allowEvalAsync,
  });

  const capabilityHandle: NoEvalLockHandle = Object.freeze({
    isLocked(): boolean {
      return true;
    },
    getViolations(): readonly NoEvalViolation[] {
      return [...violations];
    },
    clearViolations(): void {
      violations.length = 0;
    },
    getPatchFailures(): readonly string[] {
      return [...patchFailuresSnapshot];
    },
    allowEval<T>(fn: () => T, allowOptions?: NoEvalAllowOptions): T {
      const allowedTypes = resolveAllowTypes(
        readOwnOption(allowOptions, "types"),
      );
      if (optOutAls !== null) {
        return optOutAls.run(allowedTypes, fn);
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
      return await optOutAls.run(allowedTypes, fn);
    },
  });

  return capabilityHandle;
}
