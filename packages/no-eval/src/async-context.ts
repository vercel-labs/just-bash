/**
 * Node / Bun / Deno / Edge AsyncLocalStorage provider.
 *
 * Replaced with `async-context.browser.ts` in browser builds via esbuild alias.
 */

import * as nodeAsyncHooks from "node:async_hooks";
import type { ResolvedNoEvalConfig } from "./core.js";

export interface AsyncScopeStore {
  readonly protectedActive: true;
  readonly executionId: string;
  readonly config: ResolvedNoEvalConfig;
  readonly trusted?: boolean;
}

export interface AsyncContextStorage<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  try {
    const ALS = nodeAsyncHooks.AsyncLocalStorage as
      | (new <U>() => AsyncContextStorage<U>)
      | undefined;
    return typeof ALS === "function" ? new ALS<T>() : null;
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
