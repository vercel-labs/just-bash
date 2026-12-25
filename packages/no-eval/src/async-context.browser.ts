/**
 * Browser shim for AsyncLocalStorage and stderr fallback (zero Node imports).
 */

export interface AsyncContextStorage<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

export function createAsyncContextStorage<T>(): AsyncContextStorage<T> | null {
  return null;
}

export function writeFallbackAlertLine(_line: string): boolean {
  return false;
}
