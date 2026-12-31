// Browser shim for Node-only builtins aliased by the browser build.
export const AsyncLocalStorage = undefined;
export const Module = undefined;

export function lookup() {
  throw new Error("node:dns is not available in browser environments");
}

export const constants = {
  Z_BEST_COMPRESSION: 9,
  Z_BEST_SPEED: 1,
  Z_DEFAULT_COMPRESSION: -1,
};

export function gzipSync() {
  throw new Error("node:zlib is not available in browser environments");
}

export function gunzipSync() {
  throw new Error("node:zlib is not available in browser environments");
}
