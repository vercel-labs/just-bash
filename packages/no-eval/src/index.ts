/**
 * `no-eval` — Runtime defense-in-depth blocking `eval`, `Function` constructors,
 * `.constructor` escape chains, string-form timers, `ShadowRealm`, and V8
 * `Error.prepareStackTrace` escapes.
 */

export { installNoEval, isNoEvalLocked } from "./install.js";
export { formatNoEvalViolationLog, NO_EVAL_LOG_PREFIX } from "./log.js";
export {
  DEFAULT_BLOCKED_BUILTINS,
  type InstallNoEvalOptions,
  type NoEvalAllowOptions,
  type NoEvalBuiltinName,
  type NoEvalBuiltinPackageAllowRule,
  type NoEvalBuiltinsOptions,
  type NoEvalCallerAllowRule,
  type NoEvalLockHandle,
  type NoEvalPrepareStackTraceMode,
  type NoEvalProtoPollutionMode,
  type NoEvalViolation,
  type NoEvalViolationCallback,
  NoEvalViolationError,
  type NoEvalViolationLogger,
  type NoEvalViolationType,
} from "./types.js";
