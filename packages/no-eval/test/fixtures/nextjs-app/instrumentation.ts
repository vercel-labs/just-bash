export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NO_EVAL_MODE === "install") {
      const { installNoEval } = await import("no-eval");
      const handle = installNoEval();
      (globalThis as Record<string, unknown>).__NO_EVAL_PATCH_FAILURES__ =
        handle.getPatchFailures();
    } else {
      const mod = await import("no-eval/lock");
      (globalThis as Record<string, unknown>).__NO_EVAL_PATCH_FAILURES__ =
        mod.handle.getPatchFailures();
    }
  }
}
