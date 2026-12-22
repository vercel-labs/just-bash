/**
 * Public types and error classes for `no-eval`.
 *
 * Keep this module free of Node-only imports so browser and edge bundles
 * can import it directly.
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

export interface NoEvalViolation {
  readonly timestamp: number;
  readonly type: NoEvalViolationType;
  readonly path: string;
  readonly message: string;
  readonly stack?: string;
  readonly executionId?: string;
}

const NO_EVAL_ERROR_BRAND: unique symbol = Symbol.for(
  "no-eval.NoEvalViolationError",
) as never;

export class NoEvalViolationError extends Error {
  public readonly violation: NoEvalViolation;

  constructor(message: string, violation: NoEvalViolation) {
    super(message);
    this.name = "NoEvalViolationError";
    this.violation = violation;
    Object.defineProperty(this, NO_EVAL_ERROR_BRAND, {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  public static [Symbol.hasInstance](instance: unknown): boolean {
    return (
      typeof instance === "object" &&
      instance !== null &&
      NO_EVAL_ERROR_BRAND in instance
    );
  }
}

export interface NoEvalAllowOptions {
  /**
   * Optional subset of violation types to allow in this scope.
   * Defaults to all code-generation types (`tamper_attempt` remains blocked
   * unless explicitly listed).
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
   * Defaults to all code-generation types (`tamper_attempt` remains blocked
   * unless explicitly listed).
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

export type NoEvalPrepareStackTraceMode = "sanitize" | "block";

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
  /** Guard `Error.prepareStackTrace` against V8 CallSite escapes (default: `true`). */
  blockErrorPrepareStackTrace?: boolean;
  /**
   * How `Error.prepareStackTrace` is hardened when `blockErrorPrepareStackTrace`
   * is enabled (default: `"sanitize"`):
   * - `"sanitize"`: allows libraries like `depd`, `source-map-support`, and
   *   `callsites` to assign `Error.prepareStackTrace`, while wrapping every V8
   *   `CallSite` so `getFunction()` and `getThis()` always return `undefined`.
   * - `"block"`: throws `NoEvalViolationError` (`"error_prepare_stack_trace"`)
   *   on any write/deletion of `Error.prepareStackTrace`.
   */
  prepareStackTraceMode?: NoEvalPrepareStackTraceMode;
  /**
   * Whether the capability handle returned by `installNoEval()` may temporarily
   * opt out scoped executions via `handle.allowEval()` / `handle.allowEvalAsync()`
   * (default: `true`; `no-eval/lock` sets this to `false`).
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
