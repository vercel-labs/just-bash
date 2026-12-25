/**
 * Side-effect entrypoint: immediately enables realm-wide audit mode, emitting
 * structured `[NO_EVAL_VIOLATION]` JSON alerts without throwing.
 *
 * Usage:
 *   import "no-eval/audit";
 *   node --import no-eval/audit app.js
 *   require("no-eval/audit");
 */

import { installNoEval } from "./install.js";
import type { NoEvalLockHandle } from "./types.js";

export const handle: NoEvalLockHandle = installNoEval({
  auditMode: true,
  allowOptOut: false,
  logViolations: true,
});
export default handle;
