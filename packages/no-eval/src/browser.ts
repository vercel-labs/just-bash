/**
 * Browser entrypoint for `no-eval` (zero Node.js imports).
 *
 * Use `installNoEval()` (or `import "no-eval/lock"`) for permanent realm
 * lockdown in browsers.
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
