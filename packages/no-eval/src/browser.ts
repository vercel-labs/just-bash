/**
 * Browser / Edge entrypoint for `no-eval` (zero Node.js imports).
 *
 * Use `installNoEval()` (or `import "no-eval/lock"`) for permanent realm
 * lockdown in browsers and edge runtimes. `NoEvalBox` / `withNoEval` are also
 * exported and cleanly report `supported: false` when `AsyncLocalStorage` is
 * unavailable.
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
