/**
 * Side-effect entrypoint: immediately and permanently locks down the current
 * JavaScript realm against dynamic code generation with alert logging enabled.
 *
 * Usage:
 *   import "no-eval/lock";
 *   node --import no-eval/lock app.js
 *   require("no-eval/lock");
 */

import { installNoEval } from "./install.js";
import type { NoEvalLockHandle } from "./types.js";

export const handle: NoEvalLockHandle = installNoEval({
  allowOptOut: false,
  logViolations: true,
});
export default handle;
