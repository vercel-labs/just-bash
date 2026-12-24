/**
 * Node / Bun / Deno AsyncLocalStorage provider.
 *
 * Captures `AsyncLocalStorage.prototype.getStore` and `.run` at module load
 * time inside a frozen null-prototype facade so post-load tampering with
 * `AsyncLocalStorage.prototype` cannot disable scoped lockdown or opt-outs.
 *
 * Replaced with `async-context.browser.ts` in browser builds via esbuild alias.
 */

import * as nodeAsyncHooks from "node:async_hooks";
import type { ResolvedNoEvalConfig } from "./core.js";

export interface AsyncScopeStore {
  readonly protectedActive: true;
  readonly executionId: string;
  readonly config: ResolvedNoEvalConfig;
  readonly trusted: boolean;
  /** Handle executionId that a `runTrusted` frame is authorized to suspend. */
  readonly trustedExecutionId?: string;
  /** Suspends enclosing `trusted` frames while running untrusted callbacks (e.g. `Error.prepareStackTrace`). */
  readonly suspendTrusted?: boolean;
  /** Mutable liveness flag (flipped to `false` on `runTrusted` exit). */
  active: boolean;
  /** Enclosing scope store so nested scopes remain monotonic and `runTrusted` exit restores parents. */
  readonly parent?: AsyncScopeStore;
}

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

const nativeAlsGetStore:
  | ((this: NativeAlsInstance<unknown>) => unknown)
  | undefined =
  NativeALS && typeof NativeALS.prototype.getStore === "function"
    ? (NativeALS.prototype.getStore as (
        this: NativeAlsInstance<unknown>,
      ) => unknown)
    : undefined;

const nativeAlsRun:
  | ((
      this: NativeAlsInstance<unknown>,
      store: unknown,
      callback: () => unknown,
    ) => unknown)
  | undefined =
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
  try {
    if (!NativeALS || !nativeAlsGetStore || !nativeAlsRun) {
      return null;
    }
    const instance = new NativeALS<T>();
    const facade = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      facade,
      "getStore",
      createDataDesc(
        (): T | undefined =>
          nativeReflectApply(
            nativeAlsGetStore,
            instance as NativeAlsInstance<unknown>,
            [],
          ) as T | undefined,
      ),
    );
    nativeDefineProperty(
      facade,
      "run",
      createDataDesc(
        <R>(store: T, callback: () => R): R =>
          nativeReflectApply(
            nativeAlsRun,
            instance as NativeAlsInstance<unknown>,
            [store, callback],
          ) as R,
      ),
    );
    return nativeObjectFreeze(facade) as unknown as AsyncContextStorage<T>;
  } catch {
    return null;
  }
}

let cachedStorage: AsyncContextStorage<AsyncScopeStore> | null | undefined;

export function getAsyncContextStorage(): AsyncContextStorage<AsyncScopeStore> | null {
  if (cachedStorage !== undefined) {
    return cachedStorage;
  }
  cachedStorage = createAsyncContextStorage<AsyncScopeStore>();
  return cachedStorage;
}

export function isAsyncContextSupported(): boolean {
  return getAsyncContextStorage() !== null;
}
