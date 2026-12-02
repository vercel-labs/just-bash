import { ExecutionLimitError } from "../errors.js";
import type { InterpreterContext } from "../types.js";

export function positionalCount(ctx: InterpreterContext): number {
  const count = Number.parseInt(ctx.state.env.get("#") || "0", 10);
  const limit = ctx.limits.maxArrayElements;
  if (count > limit) {
    throw new ExecutionLimitError(
      `positional parameter limit exceeded (${limit})`,
      "array_elements",
    );
  }
  return count;
}
