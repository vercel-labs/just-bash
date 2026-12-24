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
  | "error_prepare_stack_trace"
  | "webassembly"
  | "tamper_attempt";

export type NoEvalPrepareStackTraceMode = "sanitize" | "block" | "allow";

export interface NoEvalViolation {
  readonly timestamp: number;
  readonly type: NoEvalViolationType;
  readonly path: string;
  readonly message: string;
  /** Immediate external (non-`no-eval`) stack frame that triggered this violation, when available. */
  readonly caller?: string;
  readonly stack?: string;
  readonly executionId?: string;
  /**
   * `true` when this violation was an empty-body Function capability probe
   * (`Function()` or `new Function("")`, such as Zod v4's `allowsEval` check).
   * Empty probes are still blocked, recorded, and passed to `onViolation`, but
   * do not emit alert logs by default unless `logEmptyProbes: true` is set.
   */
  readonly emptyProbe?: boolean;
}

const NO_EVAL_ERROR_BRAND: unique symbol = Symbol.for(
  "no-eval.NoEvalViolationError",
) as never;

const nativeDefineProperty = Object.defineProperty;
const nativeObjectCreate = Object.create;
const nativeObjectFreeze = Object.freeze;
const nativeReflectApply = Reflect.apply;
const nativeFunctionHasInstance = Function.prototype[Symbol.hasInstance];
const nativeHasOwnProperty = Object.prototype.hasOwnProperty;
const nativeObjectHasOwn: (obj: object, prop: PropertyKey) => boolean =
  typeof Object.hasOwn === "function"
    ? Object.hasOwn
    : (obj: object, prop: PropertyKey): boolean =>
        nativeReflectApply(nativeHasOwnProperty, obj, [prop]);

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

const BRAND_DESCRIPTOR: PropertyDescriptor = nativeObjectFreeze(
  createNullProtoDataDesc(true, false, false, false),
);

const NAME_DESCRIPTOR: PropertyDescriptor = nativeObjectFreeze(
  createNullProtoDataDesc("NoEvalViolationError", true, false, true),
);

const NativeWeakSet = WeakSet;
const nativeWeakSetAdd = WeakSet.prototype.add;
const nativeWeakSetHas = WeakSet.prototype.has;
const constructedNoEvalErrors = new NativeWeakSet<object>();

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

  public static [Symbol.hasInstance](instance: unknown): boolean {
    // biome-ignore lint/complexity/noThisInStatic: static [Symbol.hasInstance] receives the subclass constructor as `this`
    if (this !== NoEvalViolationError) {
      // biome-ignore lint/complexity/noThisInStatic: delegate subclass instanceof checks with the subclass constructor as receiver
      return nativeReflectApply(nativeFunctionHasInstance, this, [instance]);
    }
    if (typeof instance !== "object" || instance === null) {
      return false;
    }
    if (
      nativeReflectApply(nativeWeakSetHas, constructedNoEvalErrors, [instance])
    ) {
      return true;
    }
    const rec = instance as Record<PropertyKey, unknown>;
    return (
      nativeObjectHasOwn(rec, NO_EVAL_ERROR_BRAND) &&
      rec[NO_EVAL_ERROR_BRAND] === true &&
      nativeObjectHasOwn(rec, "violation") &&
      isValidViolationShape(rec.violation)
    );
  }
}

export interface NoEvalAllowOptions {
  /**
   * Optional subset of violation types to allow in this scope.
   * Defaults to code-generation types (`tamper_attempt` and
   * `error_prepare_stack_trace` remain protected unless explicitly listed).
   */
  types?: readonly NoEvalViolationType[];
}

export interface NoEvalCallerAllowRule {
  /**
   * Pattern matched against normalized caller frame strings (backslashes
   * normalized to `/`). String patterns match via substring inclusion.
   */
  // biome-ignore lint/style/noRestrictedGlobals: public API accepts user-supplied RegExp caller patterns
  pattern: RegExp | string;
  /**
   * Optional subset of violation types permitted for this caller.
   * Defaults to code-generation types (`tamper_attempt` and
   * `error_prepare_stack_trace` remain protected unless explicitly listed).
   */
  types?: readonly NoEvalViolationType[];
  /**
   * `"caller"` (default, safest): matches ONLY the immediate non-`no-eval`
   * caller frame that directly invoked the blocked API. Prevents an attacker
   * from invoking `eval`/`Function` inside a callback passed to an allowlisted
   * library.
   * `"stack"`: matches any non-`no-eval` frame in the stack trace (use sparingly).
   */
  match?: "caller" | "stack";
}

export interface InstallNoEvalOptions {
  /** Log/record violations without throwing (default: `false`). */
  auditMode?: boolean;
  /** Optional callback invoked whenever a violation is detected. */
  onViolation?: (violation: NoEvalViolation) => void;
  /** Violation types to exclude from blocking and auditing. */
  excludeViolationTypes?: readonly NoEvalViolationType[];
  /** Block non-function first arguments to `setTimeout`/`setInterval` (default: `true`). */
  blockStringTimers?: boolean;
  /** Block `ShadowRealm` when present in the runtime (default: `true`). */
  blockShadowRealm?: boolean;
  /** Block `WebAssembly` compilation/instantiation APIs (default: `false`). */
  blockWebAssembly?: boolean;
  /**
   * How `Error.prepareStackTrace` is hardened (default: `"sanitize"`):
   * - `"sanitize"`: allows libraries like `depd`, `source-map-support`, and
   *   `callsites` to assign `Error.prepareStackTrace`, while wrapping every V8
   *   `CallSite` so `getFunction()` and `getThis()` always return `undefined`.
   * - `"block"`: throws `NoEvalViolationError` (`"error_prepare_stack_trace"`)
   *   on any write/deletion of `Error.prepareStackTrace`.
   * - `"allow"`: leaves `Error.prepareStackTrace` untouched.
   */
  prepareStackTrace?: NoEvalPrepareStackTraceMode;
  /**
   * Emit a structured `[NO_EVAL_VIOLATION] {...}` JSON log line via captured
   * native `console.error` (or custom `logger`) whenever a violation occurs
   * (default: `true`).
   */
  logViolations?: boolean;
  /**
   * Emit alert logs for empty-body Function capability probes (`Function()` or
   * `new Function("")`, such as Zod v4's `allowsEval` check). Even when
   * `false` (default), empty probes are still blocked, recorded in
   * `getViolations()`, and passed to `onViolation`.
   */
  logEmptyProbes?: boolean;
  /**
   * Optional custom log sink replacing captured native `console.error` when
   * `logViolations` is `true`.
   */
  logger?: (line: string, violation: NoEvalViolation) => void;
  /**
   * Whether the capability handle returned by `installNoEval()` may temporarily
   * opt out scoped executions via `handle.allowEval()` / `handle.allowEvalAsync()`
   * (default: `true`; `no-eval/lock` and `no-eval/audit` set this to `false`).
   */
  allowOptOut?: boolean;
  /**
   * Minimal stack-trace allow-list for unavoidable third-party callers
   * (e.g. `{ pattern: "node_modules/ajv/", types: ["function_constructor"] }`).
   */
  allowCallers?: readonly NoEvalCallerAllowRule[];
}

export interface NoEvalLockHandle {
  /** Returns `true` when permanent lockdown is installed. */
  isLocked(): boolean;
  /** Returns a snapshot of recorded violations (capped at 1000). */
  getViolations(): readonly NoEvalViolation[];
  /** Clears recorded violations. */
  clearViolations(): void;
  /** Returns any paths that could not be patched during installation. */
  getPatchFailures(): readonly string[];
  /**
   * Opt out of global lockdown for the duration of `fn` (scoped via
   * `AsyncLocalStorage` when available, or a synchronous stack guard in
   * browsers). Only holders of the original capability handle returned by
   * `installNoEval()` can opt out.
   *
   * By default, `tamper_attempt` remains blocked unless explicitly listed in
   * `options.types`.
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

export interface NoEvalConfig extends InstallNoEvalOptions {
  /** Enable or disable scoped protection (default: `true`). */
  enabled?: boolean;
}

export interface NoEvalHandle {
  /** Execute a sync or async callback inside this protected async scope. */
  run<T>(fn: () => T): T;
  /**
   * Temporarily suspend scoped blocking for trusted synchronous infrastructure
   * code inside this handle's async context. Capability-scoped to holders of
   * this handle; does NOT bypass permanent `installNoEval()`.
   */
  runTrusted<T>(fn: () => T): T;
  /**
   * Async variant of `handle.runTrusted()`.
   */
  runTrustedAsync<T>(fn: () => Promise<T>): Promise<T>;
  /** Release this activation handle and restore patches once the final handle deactivates. */
  deactivate(): void;
  /** Unique identifier for correlating violations to this execution scope. */
  readonly executionId: string;
}

export interface NoEvalStatus {
  readonly supported: boolean;
  readonly active: boolean;
  readonly permanentlyLocked: boolean;
  readonly reason?: string;
}
