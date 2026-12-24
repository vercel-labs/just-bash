/**
 * Browser shim for AsyncLocalStorage context tracking (zero Node imports).
 */

import type { ResolvedNoEvalConfig } from "./core.js";

export interface AsyncScopeStore {
  readonly protectedActive: true;
  readonly executionId: string;
  readonly config: ResolvedNoEvalConfig;
  readonly trusted: boolean;
  readonly trustedExecutionId?: string;
  readonly suspendTrusted?: boolean;
  active: boolean;
  readonly parent?: AsyncScopeStore;
}

export interface AsyncContextStorage<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  return null;
}

export function getAsyncContextStorage(): AsyncContextStorage<AsyncScopeStore> | null {
  return null;
}

export function isAsyncContextSupported(): boolean {
  return false;
}
