import { awaitWithDefenseContext } from "../../../security/defense-context.js";
import { _setTimeout } from "../../../timers.js";
import type { AwkRuntimeContext } from "./context.js";

/** How long awk may run before it lets the host's timers fire. */
const YIELD_INTERVAL_MS = 50;

/**
 * Charge one loop iteration or function call to the exec() budget, which also
 * checks the deadline and the abort signal. Loops with synchronous bodies only
 * queue microtasks, so yield now and then or an abort timer could never fire.
 */
export async function chargeStep(ctx: AwkRuntimeContext): Promise<void> {
  ctx.executionScope?.consumeWork(1, "awk");
  if (Date.now() - ctx.lastYield >= YIELD_INTERVAL_MS) {
    await awaitWithDefenseContext(
      ctx.requireDefenseContext,
      "awk",
      "cooperative yield",
      () => new Promise<void>((resolve) => _setTimeout(resolve, 0)),
    );
    ctx.lastYield = Date.now();
    ctx.executionScope?.throwIfAborted("awk");
  }
}
