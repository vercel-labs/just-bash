/**
 * Test helper representing an allowlisted third-party library module
 * (e.g. a JIT schema compiler like ajv or protobufjs).
 */

export function compileWithFunction(expr: string): unknown {
  return new Function(`return (${expr})`)();
}

export function compileWithReflectConstruct(expr: string): unknown {
  const fn = Reflect.construct(Function, [`return (${expr})`]) as () => unknown;
  return fn();
}

export function callIndirectEval(expr: string): unknown {
  return (Reflect.get(globalThis, "eval") as (code: string) => unknown)(expr);
}

export function attemptTamperFunction(): void {
  Object.defineProperty(globalThis, "Function", {
    value: () => 1,
    configurable: true,
  });
}

export function invokeCallback<T>(cb: () => T): T {
  return cb();
}
