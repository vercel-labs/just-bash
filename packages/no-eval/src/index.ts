/**
 * `no-eval` — Runtime defense-in-depth blocking `eval`, `Function` constructors,
 * `.constructor` escape chains, string-form timers, `ShadowRealm`, and V8
 * `Error.prepareStackTrace` escapes.
 */

export {
  NoEvalBox,
  runTrusted,
  runTrustedAsync,
  withNoEval,
  withNoEvalSync,
} from "./box.js";
export {
  formatNoEvalViolationLog,
  installNoEval,
  isNoEvalLocked,
  NO_EVAL_LOG_PREFIX,
} from "./core.js";
export {
  type InstallNoEvalOptions,
  type NoEvalAllowOptions,
  type NoEvalCallerAllowRule,
  type NoEvalConfig,
  type NoEvalHandle,
  type NoEvalLockHandle,
  type NoEvalPrepareStackTraceMode,
  type NoEvalStatus,
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";
