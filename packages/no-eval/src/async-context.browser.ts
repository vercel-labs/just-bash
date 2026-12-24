/**
 * Browser shim for AsyncLocalStorage context tracking (zero Node imports).
 */

export interface AsyncContextStorage<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  return null;
}
