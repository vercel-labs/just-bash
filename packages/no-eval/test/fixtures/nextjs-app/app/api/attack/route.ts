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

function runNativeLockProbe(name: string, fn: () => unknown): ProbeResult {
  try {
    fn();
    return {
      name,
      blocked: false,
      violationType: null,
      errorName: null,
    };
  } catch (err) {
    const isTypeError = err instanceof TypeError;
    return {
      name,
      blocked: isTypeError,
      violationType: null,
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
    runProbe("assign_global_eval", () => {
      (globalThis as unknown as { eval: unknown }).eval = () => 1;
    }),
    runNativeLockProbe("define_property_function", () =>
      Object.defineProperty(globalThis, "Function", { value: () => {} }),
    ),
    runNativeLockProbe("define_property_stack_trace_limit", () =>
      Object.defineProperty(Error, "stackTraceLimit", {
        get: () => 0,
      }),
    ),
  ];

  // Verify default `prepareStackTrace: "allow"` keeps Error.prepareStackTrace native
  // (zero overhead on new Error().stack) while stack formatters work cleanly.
  const prevPrepare = Error.prepareStackTrace;
  let prepareStackTraceWorking = false;
  try {
    Error.prepareStackTrace = (_err, stack) => stack;
    const sites = new Error("nextjs-depd-probe").stack as unknown as Array<{
      getLineNumber(): number | null | undefined;
      toString(): string;
    }>;
    prepareStackTraceWorking =
      Array.isArray(sites) &&
      sites.length > 0 &&
      typeof sites[0]?.getLineNumber() === "number" &&
      typeof sites[0]?.toString() === "string";
  } finally {
    Error.prepareStackTrace = prevPrepare;
  }

  const allBlocked = results.every((r) => r.blocked);
  return NextResponse.json({
    allBlocked,
    prepareStackTraceWorking,
    results,
  });
}
