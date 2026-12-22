/**
 * Side-effect entrypoint: immediately enables realm-wide audit mode, logging
 * dynamic code generation attempts to `console.warn` without throwing.
 *
 * Usage:
 *   import "no-eval/audit";
 *   node --import no-eval/audit app.js
 *   require("no-eval/audit");
 */
import type { NoEvalLockHandle } from "./types.js";
export declare const handle: NoEvalLockHandle;
export default handle;
