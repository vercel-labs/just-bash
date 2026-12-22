/**
 * Side-effect entrypoint: immediately and permanently locks down the current
 * JavaScript realm against dynamic code generation.
 *
 * Usage:
 *   import "no-eval/lock";
 *   node --import no-eval/lock app.js
 *   require("no-eval/lock");
 */
import type { NoEvalLockHandle } from "./types.js";
export declare const handle: NoEvalLockHandle;
export default handle;
