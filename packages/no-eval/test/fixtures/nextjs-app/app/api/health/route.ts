import { NextResponse } from "next/server";
import { isNoEvalLocked } from "no-eval";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const timerValue = await new Promise<number>((resolve) => {
    setTimeout(() => resolve(42), 1);
  });
  const stack = new Error("health-check").stack;
  const patchFailures =
    (globalThis as Record<string, unknown>).__NO_EVAL_PATCH_FAILURES__ ?? null;

  return NextResponse.json({
    ok: true,
    locked: isNoEvalLocked(),
    timerValue,
    hasStack: typeof stack === "string" && stack.includes("health-check"),
    patchFailures,
  });
}
