/**
 * Side-effect entrypoint: immediately enables realm-wide audit mode, logging
 * dynamic code generation attempts to `console.warn` without throwing.
 *
 * Usage:
 *   import "no-eval/audit";
 *   node --import no-eval/audit app.js
 *   require("no-eval/audit");
 */

import { createConsoleViolationCallback, installNoEval } from "./core.js";
import type { NoEvalLockHandle } from "./types.js";

export const handle: NoEvalLockHandle = installNoEval({
  auditMode: true,
  onViolation: createConsoleViolationCallback(),
});
export default handle;
