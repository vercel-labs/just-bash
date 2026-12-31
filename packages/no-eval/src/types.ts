/**
 * Public types and error classes for `no-eval`.
 *
 * Keep this module free of Node-only imports so browser bundles can import it
 * directly.
 */

export type NoEvalViolationType =
  | "eval"
  | "function_constructor"
  | "async_function_constructor"
  | "generator_function_constructor"
  | "async_generator_function_constructor"
  | "timer_string_eval"
  | "shadow_realm"
  | "webassembly"
  | "error_prepare_stack_trace"
  | "tamper_attempt"
  | "proto_pollution"
  | "data_import"
  | "builtin_module"
  | "native_addon";

export type NoEvalPrepareStackTraceMode = "sanitize" | "block" | "allow";

export type NoEvalProtoPollutionMode = "allow" | "seal" | "strict";

export type NoEvalBuiltinName =
  | "vm"
  | "child_process"
  | "worker_threads"
  | "inspector"
  | "inspector/promises"
  | "repl"
  | "module"
  | (string & {});

export interface NoEvalBuiltinPackageAllowRule {
  /**
   * Exact package name (e.g. `"pino"` or `"@scope/pkg"`) or RegExp matched
   * against the package name or normalized importer path.
   */
  // biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package accepts caller RegExp patterns
  readonly package: string | RegExp;
  /** Built-in module names permitted for this package. */
  readonly builtins: readonly NoEvalBuiltinName[];
}

export interface NoEvalBuiltinsOptions {
  /** Built-in modules to block (defaults to `DEFAULT_BLOCKED_BUILTINS`). */
  readonly modules?: readonly NoEvalBuiltinName[];
  /** Per-package allowlist rules permitting specific built-ins. */
  readonly allowPackages?: readonly NoEvalBuiltinPackageAllowRule[];
  /** Block native `.node` addon loading via `process.dlopen` (default: `false`). */
  readonly blockNativeAddons?: boolean;
  /**
   * Optional override for top-level `blockWorkerEval`. When omitted, inherits
   * the top-level `blockWorkerEval` option (default: `true`).
   */
  readonly blockWorkerEval?: boolean;
}

/**
 * Default dangerous Node.js built-in modules blocked when `blockBuiltins: true`
 * or `blockBuiltins: { ... }` (without explicit `modules`) is configured.
 */
export const DEFAULT_BLOCKED_BUILTINS: readonly NoEvalBuiltinName[] =
  Object.freeze([
    "vm",
    "child_process",
    "worker_threads",
    "inspector",
    "inspector/promises",
    "repl",
  ]);

export interface NoEvalViolation {
  readonly timestamp: number;
  readonly type: NoEvalViolationType;
  readonly path: string;
  readonly message: string;
  /** Immediate external (non-`no-eval`) stack frame that triggered this violation, when available. */
  readonly caller?: string;
  readonly stack?: string;
  /**
   * `true` when this violation was an empty-body Function capability probe
   * (`Function()` or `new Function("")`, such as Zod v4's `allowsEval` check).
   * Empty probes are still blocked, recorded, and passed to `onViolation`, but
   * do not emit alert logs by default unless `logEmptyProbes: true` is set.
   */
  readonly emptyProbe?: boolean;
}

export type NoEvalViolationCallback = (
  violation: NoEvalViolation,
) => void | Promise<void>;

export type NoEvalViolationLogger = (
  line: string,
  violation: NoEvalViolation,
) => void | Promise<void>;

/**
 * Stack-trace caller allow-list rule.
 *
 * Default `match: "caller"` only inspects the **immediate** external frame
 * invoking `eval` / `Function` so callback trampolines cannot piggyback on an
 * allowlisted library. Set `match: "stack"` only when an allowlisted library
 * legitimately delegates to internal helper frames.
 */
export interface NoEvalCallerAllowRule {
  /** Substring or RegExp matched against normalized `/` file paths (prefer anchored RegExps). */
  // biome-ignore lint/style/noRestrictedGlobals: standalone zero-dependency package accepts caller RegExp patterns
  readonly pattern: string | RegExp;
  /**
   * Violation types permitted for this caller. Defaults to code-generation
   * types (`eval`, `*_function_constructor`, `timer_string_eval`,
   * `shadow_realm`, `webassembly`). Never permits `tamper_attempt` or
   * `error_prepare_stack_trace` unless explicitly listed.
   */
  readonly types?: readonly NoEvalViolationType[];
  /** `"caller"` (default, safest) checks frame 0 only; `"stack"` checks any frame. */
  readonly match?: "caller" | "stack";
}

export interface NoEvalAllowOptions {
  /**
   * Violation types permitted inside `allowEval()` / `allowEvalAsync()`.
   * Defaults to code-generation types only (`tamper_attempt` and
   * `error_prepare_stack_trace` remain blocked unless explicitly listed).
   */
  readonly types?: readonly NoEvalViolationType[];
}

export interface InstallNoEvalOptions {
  /**
   * Log and record violations without throwing (`no-eval/audit` uses `true`).
   * Keeps patched descriptors configurable so polyfills and fake timers remain
   * observational. Default: `false`.
   */
  auditMode?: boolean;
  /** Optional telemetry callback invoked on every violation (sync or async errors are isolated). */
  onViolation?: NoEvalViolationCallback;
  /** Violation types to exclude from blocking/auditing. */
  excludeViolationTypes?: readonly NoEvalViolationType[];
  /** Block string-form `setTimeout("...")` / `setInterval("...")` (default: `true`). */
  blockStringTimers?: boolean;
  /** Block `ShadowRealm` and `ShadowRealm.prototype.{evaluate,importValue}` (default: `true`). */
  blockShadowRealm?: boolean;
  /** Block `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` (default: `false`). */
  blockWebAssembly?: boolean;
  /**
   * Prototype-pollution hardening mode for `Object.prototype` (default: `"seal"`):
   * - `"allow"`: leaves `Object.prototype` untouched.
   * - `"seal"`: calls `Object.seal(Object.prototype)` in enforcing mode (native V8 speed, zero override mistake, blocks all new properties and deletions).
   * - `"strict"`: additionally guards `Object.prototype.__proto__` setter and core `Object.prototype` methods with override-mistake-safe accessors before sealing.
   */
  protoPollution?: NoEvalProtoPollutionMode;
  /**
   * Block dynamic ESM `import("data:...")` and `import("blob:...")` via
   * synchronous `module.registerHooks` on Node.js >= 22.15 / 24 (default: `true`).
   */
  blockDataImports?: boolean;
  /**
   * Block `new worker_threads.Worker(code, { eval: true })` and eval flags
   * (`-e` / `--eval` / `-p` / `--print`) in `Worker` `execArgv` / `NODE_OPTIONS`
   * without blocking legitimate file-based `worker_threads` usage (default: `true`).
   */
  blockWorkerEval?: boolean;
  /**
   * Opt-in Node.js built-in module and native addon gating (default: `false`).
   * Pass `true` to block `DEFAULT_BLOCKED_BUILTINS`, an explicit array of
   * built-in module names, or a `NoEvalBuiltinsOptions` object.
   */
  blockBuiltins?:
    | boolean
    | readonly NoEvalBuiltinName[]
    | NoEvalBuiltinsOptions;
  /**
   * How to handle V8 `Error.prepareStackTrace` (default: `"allow"`):
   * - `"allow"`: leaves `Error.prepareStackTrace` untouched for zero overhead on `new Error().stack`.
   * - `"sanitize"`: allows stack formatters while forcing `CallSite.getFunction()` / `getThis()` to `undefined` (recommended if running legacy sloppy-mode CJS code).
   * - `"block"`: throws `NoEvalViolationError` on any write to `Error.prepareStackTrace`.
   */
  prepareStackTrace?: NoEvalPrepareStackTraceMode;
  /**
   * Allow the returned primary `NoEvalLockHandle` to call `allowEval()` /
   * `allowEvalAsync()` (default: `true`). `no-eval/lock` sets this to `false`.
   */
  allowOptOut?: boolean;
  /** Stack-trace allow-list rules for trusted libraries (default: `[]`). */
  allowCallers?: readonly NoEvalCallerAllowRule[];
  /**
   * Emit alert-ready `[NO_EVAL_VIOLATION] {...}` JSON lines to native
   * `console.error` (or custom `logger`) on every violation (default: `true`).
   */
  logViolations?: boolean;
  /**
   * Also emit `[NO_EVAL_VIOLATION]` logs for empty-body Function capability
   * probes (`Function()` / `new Function("")`, default: `false`).
   */
  logEmptyProbes?: boolean;
  /** Optional custom sink replacing captured native `console.error`. */
  logger?: NoEvalViolationLogger;
}

export interface NoEvalLockHandle {
  /** Returns `true` when permanent enforcing lockdown succeeded on all critical targets. */
  isLocked(): boolean;
  /** Returns a shallow copy of recorded violations (each violation object is frozen). */
  getViolations(): readonly NoEvalViolation[];
  /** Clears recorded violations (no-op on secondary read-only handles). */
  clearViolations(): void;
  /** Returns any paths that could not be patched during installation. */
  getPatchFailures(): readonly string[];
  /**
   * Capability-scoped opt-out for the synchronous dynamic extent of `fn`
   * (isolated via `AsyncLocalStorage` in Node/Bun/Deno, or a synchronous guard
   * in browsers). Only the primary handle can opt out; secondary handles throw.
   */
  allowEval<T>(fn: () => T, options?: NoEvalAllowOptions): T;
  /**
   * Async variant of `allowEval()` isolated to the current async execution
   * context via `AsyncLocalStorage`. Concurrent tasks remain blocked.
   */
  allowEvalAsync<T>(
    fn: () => Promise<T>,
    options?: NoEvalAllowOptions,
  ): Promise<T>;
}

const NO_EVAL_ERROR_BRAND: unique symbol = Symbol.for(
  "no-eval.NoEvalViolationError",
) as never;

const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeObjectCreate = Object.create;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeReflectApply = Reflect.apply;
const nativeHasOwnProp = Object.prototype.hasOwnProperty;
const nativeObjToString = Object.prototype.toString;
const NativeError = Error;
const nativeErrorIsError: ((value: unknown) => boolean) | undefined =
  typeof (Error as ErrorConstructor & { isError?: (value: unknown) => boolean })
    .isError === "function"
    ? (Error as ErrorConstructor & { isError: (value: unknown) => boolean })
        .isError
    : undefined;
const nativeObjectHasOwn: (obj: object, prop: PropertyKey) => boolean =
  typeof Object.hasOwn === "function"
    ? Object.hasOwn
    : (obj, prop) => nativeReflectApply(nativeHasOwnProp, obj, [prop]);
const NativeWeakSet = WeakSet;
const nativeWeakSetAdd = WeakSet.prototype.add;
const nativeWeakSetHas = WeakSet.prototype.has;
const constructedNoEvalErrors = new NativeWeakSet<object>();

function isGenuineError(value: object): boolean {
  if (nativeErrorIsError !== undefined) {
    return nativeErrorIsError(value);
  }
  return (
    value instanceof NativeError ||
    nativeReflectApply(nativeObjToString, value, []) === "[object Error]"
  );
}

function createNullProtoDataDesc(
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

const BRAND_DESCRIPTOR: PropertyDescriptor = createNullProtoDataDesc(
  true,
  false,
  false,
  false,
);
const NAME_DESCRIPTOR: PropertyDescriptor = createNullProtoDataDesc(
  "NoEvalViolationError",
  false,
  false,
  false,
);

function isValidViolationShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<PropertyKey, unknown>;
  return (
    nativeObjectHasOwn(rec, "type") &&
    typeof rec.type === "string" &&
    nativeObjectHasOwn(rec, "path") &&
    typeof rec.path === "string" &&
    nativeObjectHasOwn(rec, "message") &&
    typeof rec.message === "string" &&
    nativeObjectHasOwn(rec, "timestamp") &&
    typeof rec.timestamp === "number"
  );
}

/**
 * Error thrown whenever `no-eval` blocks dynamic code generation or a
 * guarded tamper attempt. Supports cross-bundle `instanceof` checks safely.
 */
export class NoEvalViolationError extends Error {
  public declare readonly violation: NoEvalViolation;

  constructor(message: string, violation: NoEvalViolation) {
    super(message);
    nativeDefineProperty(this, "name", NAME_DESCRIPTOR);
    nativeDefineProperty(
      this,
      "violation",
      createNullProtoDataDesc(violation, false, true, false),
    );
    nativeDefineProperty(this, NO_EVAL_ERROR_BRAND, BRAND_DESCRIPTOR);
    nativeReflectApply(nativeWeakSetAdd, constructedNoEvalErrors, [this]);
  }
}

function hasNoEvalViolationErrorInstance(
  this: unknown,
  instance: unknown,
): boolean {
  if (typeof instance !== "object" || instance === null) {
    return false;
  }
  if (this !== NoEvalViolationError) {
    if (typeof this !== "function") {
      return false;
    }
    const targetProto = (this as { prototype?: unknown }).prototype;
    if (typeof targetProto !== "object" || targetProto === null) {
      return false;
    }
    let current = nativeGetPrototypeOf(instance);
    while (current !== null) {
      if (current === targetProto) {
        return true;
      }
      current = nativeGetPrototypeOf(current);
    }
    return false;
  }
  if (
    nativeReflectApply(nativeWeakSetHas, constructedNoEvalErrors, [instance])
  ) {
    return true;
  }
  if (!isGenuineError(instance)) {
    return false;
  }
  const brandDesc = nativeGetOwnPropertyDescriptor(
    instance,
    NO_EVAL_ERROR_BRAND,
  );
  if (
    brandDesc === undefined ||
    !nativeObjectHasOwn(brandDesc, "value") ||
    brandDesc.value !== true ||
    brandDesc.writable !== false ||
    brandDesc.configurable !== false
  ) {
    return false;
  }
  const rec = instance as Record<PropertyKey, unknown>;
  return (
    nativeObjectHasOwn(rec, "violation") && isValidViolationShape(rec.violation)
  );
}

nativeDefineProperty(
  NoEvalViolationError,
  Symbol.hasInstance,
  createNullProtoDataDesc(hasNoEvalViolationErrorInstance, false, false, false),
);
