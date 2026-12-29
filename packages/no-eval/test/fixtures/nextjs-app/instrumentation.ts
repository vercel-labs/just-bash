import { handle } from "no-eval/lock";

(globalThis as Record<string, unknown>).__NO_EVAL_PATCH_FAILURES__ =
  handle.getPatchFailures();

export function register(): void {
  // Realm is already locked on line 1 via `import "no-eval/lock"` before any
  // other module loads, so JIT libraries (such as Zod v4) detect blocked
  // codegen on first evaluation and fall back cleanly to JIT-less mode.
}
