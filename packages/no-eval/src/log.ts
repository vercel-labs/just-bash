/**
 * Tamper-resistant `[NO_EVAL_VIOLATION]` JSON logging, async callback
 * rejection isolation, and bounded frozen violation storage.
 */

import { writeFallbackAlertLine } from "./async-context.js";
import {
  cloneArray,
  defineIndexProperty,
  isObjectLike,
  NativeArray,
  NativeDate,
  NativePromise,
  nativeConsole,
  nativeConsoleError,
  nativeDateNow,
  nativeDateToISOString,
  nativeJsonStringify,
  nativeNumberIsFinite,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativePerformanceNow,
  nativePerformanceTimeOrigin,
  nativePromiseThen,
  nativeReflectApply,
  safeHasOwn,
  setOwnDataProperty,
} from "./primordials.js";
import type { NoEvalViolation, NoEvalViolationLogger } from "./types.js";

/**
 * Unmistakable grep- and alert-friendly prefix prepended to every structured
 * violation log line emitted by `no-eval`.
 */
export const NO_EVAL_LOG_PREFIX: string = "[NO_EVAL_VIOLATION]";

const MAX_UTC_TIMESTAMP_MS = 8_640_000_000_000_000;

export function getSafeTimestamp(): number {
  if (
    typeof nativePerformanceTimeOrigin === "number" &&
    typeof nativePerformanceNow === "function"
  ) {
    const ts = nativePerformanceTimeOrigin + nativePerformanceNow();
    if (
      nativeNumberIsFinite(ts) &&
      ts >= -MAX_UTC_TIMESTAMP_MS &&
      ts <= MAX_UTC_TIMESTAMP_MS
    ) {
      return ts - (ts % 1);
    }
  }
  const now = nativeDateNow();
  return nativeNumberIsFinite(now) ? now : 0;
}

export function isViolationEmptyProbe(violation: NoEvalViolation): boolean {
  return safeHasOwn(violation, "emptyProbe") && violation.emptyProbe === true;
}

/**
 * Format a violation as a single grep-friendly, JSON-parseable alert line:
 * `[NO_EVAL_VIOLATION] {"event":"no_eval_violation",...}`
 *
 * Uses captured native `JSON.stringify`, `Date`, `Date.prototype.toISOString`,
 * `Object.hasOwn`, and a null-prototype payload so tampering with
 * `JSON.stringify`, `Date.prototype.toJSON`, or `Object.prototype` cannot
 * corrupt or suppress alerts.
 */
export function formatNoEvalViolationLog(
  violation: NoEvalViolation,
  mode: "block" | "audit" = "block",
): string {
  const payload = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(payload, "event", "no_eval_violation");
  setOwnDataProperty(payload, "mode", mode);
  setOwnDataProperty(payload, "type", violation.type);
  setOwnDataProperty(payload, "path", violation.path);
  if (safeHasOwn(violation, "caller") && violation.caller !== undefined) {
    setOwnDataProperty(payload, "caller", violation.caller);
  }
  setOwnDataProperty(payload, "message", violation.message);
  const rawTs = violation.timestamp;
  const safeMs =
    typeof rawTs === "number" &&
    nativeNumberIsFinite(rawTs) &&
    rawTs >= -MAX_UTC_TIMESTAMP_MS &&
    rawTs <= MAX_UTC_TIMESTAMP_MS
      ? rawTs
      : getSafeTimestamp();
  const isoTimestamp = nativeReflectApply(
    nativeDateToISOString,
    new NativeDate(safeMs),
    [],
  );
  setOwnDataProperty(payload, "timestamp", isoTimestamp);
  if (isViolationEmptyProbe(violation)) {
    setOwnDataProperty(payload, "emptyProbe", true);
  }
  if (safeHasOwn(violation, "stack") && violation.stack !== undefined) {
    setOwnDataProperty(payload, "stack", violation.stack);
  }
  return `${NO_EVAL_LOG_PREFIX} ${nativeJsonStringify(payload)}`;
}

export function emitFallbackConsoleError(line: string): void {
  if (writeFallbackAlertLine(line)) {
    return;
  }
  if (nativeConsoleError && nativeConsole) {
    try {
      nativeReflectApply(nativeConsoleError, nativeConsole, [line]);
    } catch {
      // Best-effort alert emission
    }
  }
}

export function observeAsyncCallback(
  result: unknown,
  onRejected?: () => void,
): void {
  if (!isObjectLike(result)) {
    return;
  }
  const handleRejected = (): void => {
    if (onRejected) {
      onRejected();
    }
  };
  let isNativePromise = false;
  try {
    isNativePromise = result instanceof NativePromise;
  } catch {
    isNativePromise = false;
  }
  if (isNativePromise) {
    try {
      nativeReflectApply(nativePromiseThen, result, [
        undefined,
        handleRejected,
      ]);
      return;
    } catch {
      handleRejected();
      return;
    }
  }
  // Handle cross-realm native Promises without invoking mutated Promise.prototype.then.
  try {
    nativeReflectApply(nativePromiseThen, result, [undefined, handleRejected]);
    return;
  } catch {
    // Not a native Promise; inspect custom thenable below.
  }
  try {
    const then = (result as { then?: unknown }).then;
    if (typeof then === "function") {
      nativeReflectApply(then, result, [undefined, handleRejected]);
    }
  } catch {
    handleRejected();
  }
}

export interface ViolationLogConfig {
  readonly logViolations: boolean;
  readonly logEmptyProbes: boolean;
  readonly logger?: NoEvalViolationLogger;
}

export function emitNoEvalViolationLog(
  violation: NoEvalViolation,
  mode: "block" | "audit",
  config: ViolationLogConfig,
): void {
  if (!config.logViolations) {
    return;
  }
  if (isViolationEmptyProbe(violation) && !config.logEmptyProbes) {
    return;
  }
  const line = formatNoEvalViolationLog(violation, mode);
  if (typeof config.logger === "function") {
    try {
      const result = nativeReflectApply(config.logger, undefined, [
        line,
        violation,
      ]);
      observeAsyncCallback(result, () => emitFallbackConsoleError(line));
      return;
    } catch {
      // Custom logger failed — fall through to captured native console.error
      // so [NO_EVAL_VIOLATION] alerts are never silently suppressed.
    }
  }
  emitFallbackConsoleError(line);
}

export interface ViolationStore {
  record(violation: NoEvalViolation): NoEvalViolation;
  list(): readonly NoEvalViolation[];
  clear(): void;
}

export function createViolationStore(maxSize: number): ViolationStore {
  const items = new NativeArray<NoEvalViolation>();
  return {
    record(violation: NoEvalViolation): NoEvalViolation {
      const frozen = nativeObjectFreeze(violation);
      if (items.length < maxSize) {
        defineIndexProperty(items, items.length, frozen);
        return frozen;
      }
      // Once full, evict the oldest emptyProbe entry before dropping real violations.
      if (!isViolationEmptyProbe(frozen)) {
        for (let i = 0; i < items.length; i++) {
          if (isViolationEmptyProbe(items[i])) {
            for (let j = i; j < items.length - 1; j++) {
              defineIndexProperty(items, j, items[j + 1]);
            }
            defineIndexProperty(items, items.length - 1, frozen);
            break;
          }
        }
      }
      return frozen;
    },
    list(): readonly NoEvalViolation[] {
      return cloneArray(items);
    },
    clear(): void {
      items.length = 0;
    },
  };
}
