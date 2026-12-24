/**
 * Node / Bun / Deno AsyncLocalStorage provider.
 *
 * Captures `AsyncLocalStorage.prototype.getStore` and `.run` at module load
 * inside a frozen null-prototype facade so post-load tampering cannot break
 * capability-scoped `allowEval` / `allowEvalAsync` isolation.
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

function createDataDesc(value: unknown): PropertyDescriptor {
  const desc = nativeObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = false;
  desc.enumerable = true;
  desc.configurable = false;
  return desc;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  if (!NativeALS || !nativeAlsGetStore || !nativeAlsRun) {
    return null;
  }
  const instance = new NativeALS<T>();
  const facade = nativeObjectCreate(null) as AsyncContextStorage<T>;
  nativeDefineProperty(
    facade,
    "getStore",
    createDataDesc(
      (): T | undefined =>
        nativeReflectApply(nativeAlsGetStore, instance, []) as T | undefined,
    ),
  );
  nativeDefineProperty(
    facade,
    "run",
    createDataDesc(
      <R>(store: T, callback: () => R): R =>
        nativeReflectApply(nativeAlsRun, instance, [store, callback]) as R,
    ),
  );
  return nativeObjectFreeze(facade);
}
