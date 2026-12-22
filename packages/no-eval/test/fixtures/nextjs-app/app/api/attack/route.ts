import { NextResponse } from "next/server";
import { NoEvalViolationError } from "no-eval";

export const dynamic = "force-dynamic";

interface ProbeResult {
  name: string;
  blocked: boolean;
  violationType: string | null;
  errorName: string | null;
}

function runProbe(name: string, fn: () => unknown): ProbeResult {
  try {
    fn();
    return {
      name,
      blocked: false,
      violationType: null,
      errorName: null,
    };
  } catch (err) {
    const isViolation = err instanceof NoEvalViolationError;
    return {
      name,
      blocked: isViolation,
      violationType: isViolation ? err.violation.type : null,
      errorName: err instanceof Error ? err.name : typeof err,
    };
  }
}

export async function GET(): Promise<Response> {
  const results: ProbeResult[] = [
    runProbe("indirect_eval", () =>
      (Reflect.get(globalThis, "eval") as (c: string) => unknown)("1+1"),
    ),
    runProbe("new_function", () => new Function("return 1+1")()),
    runProbe("object_constructor_chain", () =>
      ({}).constructor.constructor("return 1+1")(),
    ),
    runProbe("async_function_constructor", () =>
      (async () => {}).constructor("return 1")(),
    ),
    runProbe("timer_string_eval", () =>
      setTimeout("1+1" as unknown as () => void, 0),
    ),
    runProbe("define_property_function", () =>
      Object.defineProperty(globalThis, "Function", { value: () => {} }),
    ),
    runProbe("error_prepare_stack_trace", () => {
      Error.prepareStackTrace = (_err, stack) => stack;
    }),
  ];

  const allBlocked = results.every((r) => r.blocked);
  return NextResponse.json({ allBlocked, results });
}
