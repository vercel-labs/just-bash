/**
 * Node / Bun / Deno AsyncLocalStorage and stderr provider.
 *
 * Captures `AsyncLocalStorage.prototype` methods at module load and pins them
 * as non-configurable, non-writable own properties on each private ALS instance
 * so post-load prototype tampering cannot leak or hijack opt-out storage.
 * Also captures `process.stderr.write` so mutable `console._stderr` / internal
 * console symbols cannot mute `[NO_EVAL_VIOLATION]` alerts.
 *
 * Replaced with `async-context.browser.ts` in browser builds via esbuild alias.
 */

import * as nodeAsyncHooks from "node:async_hooks";

export interface AsyncContextStorage<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

const nativeObjectCreate = Object.create;
const nativeObjectFreeze = Object.freeze;
const nativeDefineProperty = Object.defineProperty;
const nativeReflectApply = Reflect.apply;

type NativeAlsInstance<U> = {
  run<R>(store: U, callback: () => R): R;
  getStore(): U | undefined;
};

type NativeAlsConstructor = new <U>() => NativeAlsInstance<U>;

const NativeALS: NativeAlsConstructor | undefined =
  typeof nodeAsyncHooks.AsyncLocalStorage === "function"
    ? (nodeAsyncHooks.AsyncLocalStorage as unknown as NativeAlsConstructor)
    : undefined;

const ALS_PINNED_METHODS = [
  "getStore",
  "_enable",
  "_propagate",
  "run",
  "disable",
  "enterWith",
] as const;

const capturedAlsMethods: Array<
  readonly [string, (...args: unknown[]) => unknown]
> = [];

if (NativeALS) {
  const proto = NativeALS.prototype as unknown as Record<string, unknown>;
  for (let i = 0; i < ALS_PINNED_METHODS.length; i++) {
    const name = ALS_PINNED_METHODS[i];
    const fn = proto[name];
    if (typeof fn === "function") {
      capturedAlsMethods.push([name, fn as (...args: unknown[]) => unknown]);
    }
  }
}

const nativeAlsGetStore =
  NativeALS && typeof NativeALS.prototype.getStore === "function"
    ? (NativeALS.prototype.getStore as (
        this: NativeAlsInstance<unknown>,
      ) => unknown)
    : undefined;

const nativeAlsRun =
  NativeALS && typeof NativeALS.prototype.run === "function"
    ? (NativeALS.prototype.run as (
        this: NativeAlsInstance<unknown>,
        store: unknown,
        callback: () => unknown,
      ) => unknown)
    : undefined;

const nativeStderr: { write?: (...args: unknown[]) => unknown } | undefined =
  typeof process !== "undefined" && process !== null && process.stderr
    ? (process.stderr as unknown as { write?: (...args: unknown[]) => unknown })
    : undefined;

const nativeStderrWrite: ((...args: unknown[]) => unknown) | undefined =
  nativeStderr && typeof nativeStderr.write === "function"
    ? nativeStderr.write
    : undefined;

function createDataDesc(
  value: unknown,
  enumerable: boolean,
): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = false;
  desc.enumerable = enumerable;
  desc.configurable = false;
  return desc;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  if (!NativeALS || !nativeAlsGetStore || !nativeAlsRun) {
    return null;
  }
  const instance = new NativeALS<T>();
  for (let i = 0; i < capturedAlsMethods.length; i++) {
    const [name, fn] = capturedAlsMethods[i];
    try {
      nativeDefineProperty(instance, name, createDataDesc(fn, false));
    } catch {
      // Best-effort pinning if an engine defines a non-configurable own slot
    }
  }
  const facade = nativeObjectCreate(null) as AsyncContextStorage<T>;
  nativeDefineProperty(
    facade,
    "getStore",
    createDataDesc(
      (): T | undefined =>
        nativeReflectApply(nativeAlsGetStore, instance, []) as T | undefined,
      true,
    ),
  );
  nativeDefineProperty(
    facade,
    "run",
    createDataDesc(
      <R>(store: T, callback: () => R): R =>
        nativeReflectApply(nativeAlsRun, instance, [store, callback]) as R,
      true,
    ),
  );
  return nativeObjectFreeze(facade);
}

/**
 * Write a `[NO_EVAL_VIOLATION]` line directly to captured `process.stderr`
 * bypassing mutable `console._stderr` / internal console symbols.
 */
export function writeFallbackAlertLine(line: string): boolean {
  if (!nativeStderr || !nativeStderrWrite) {
    return false;
  }
  try {
    nativeReflectApply(nativeStderrWrite, nativeStderr, [`${line}\n`]);
    return true;
  } catch {
    return false;
  }
}
