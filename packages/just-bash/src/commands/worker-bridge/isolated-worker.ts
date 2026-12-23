/**
 * Centralized isolated Node.js worker factory.
 *
 * Every untrusted WASM worker command (python3, sqlite3, etc.) must spawn
 * workers through this factory so that host `process.env` secrets are never
 * inherited by worker threads.
 */

import {
  type ResourceLimits,
  Worker,
  type WorkerOptions,
} from "node:worker_threads";

const DEFAULT_WORKER_TZ = "UTC";
const SAFE_TZ_RE = /^[A-Za-z0-9_+\-/:.]{1,64}$/;

export interface IsolatedWorkerOptions {
  /** Data cloned into the worker via `worker_threads.workerData`. */
  workerData?: unknown;
  /** Optional timezone string (sanitized; defaults to `"UTC"`). */
  tz?: string;
  /** Optional V8 heap/stack resource limits for the worker thread. */
  resourceLimits?: ResourceLimits;
  /** Optional Node.js `execArgv` flags passed to the worker. */
  execArgv?: string[];
}

/**
 * Sanitize a timezone value for worker `TZ`. Rejects control characters,
 * traversal segments (`..`), whitespace, or oversized strings and falls back
 * to `"UTC"`.
 */
export function sanitizeWorkerTz(tz?: string): string {
  if (typeof tz !== "string" || tz.includes("..") || !SAFE_TZ_RE.test(tz)) {
    return DEFAULT_WORKER_TZ;
  }
  return tz;
}

/**
 * Build a minimal null-prototype environment for an isolated worker thread.
 * Strips all host `process.env` entries and exposes only a sanitized `TZ`.
 */
export function buildIsolatedWorkerEnv(tz?: string): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  env.TZ = sanitizeWorkerTz(tz);
  return env;
}

/**
 * Spawn a Node.js `Worker` with a stripped, null-prototype `env` (no host
 * `process.env` inheritance) and explicit resource limits.
 */
export function createIsolatedWorker(
  workerPath: string | URL,
  options: IsolatedWorkerOptions = {},
): Worker {
  const workerOptions: WorkerOptions = {
    workerData: options.workerData,
    env: buildIsolatedWorkerEnv(options.tz),
  };
  if (options.resourceLimits !== undefined) {
    workerOptions.resourceLimits = options.resourceLimits;
  }
  if (options.execArgv !== undefined) {
    workerOptions.execArgv = options.execArgv;
  }
  // @banned-pattern-ignore: centralized isolated worker factory; callers bind lifetime to WorkerRequestController
  return new Worker(workerPath, workerOptions);
}
