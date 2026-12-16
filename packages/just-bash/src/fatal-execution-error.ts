import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "./interpreter/errors.js";
import { SecurityViolationError } from "./security/defense-in-depth-box.js";

/**
 * Return true if `error` must always terminate execution (resource limits,
 * cancellation/aborts, and defense-in-depth security violations).
 */
export function isFatalExecutionError(error: unknown): boolean {
  return (
    error instanceof ExecutionLimitError ||
    error instanceof ExecutionAbortedError ||
    error instanceof SecurityViolationError
  );
}

/**
 * Rethrow errors that command-level recovery must never turn into ordinary
 * command failures. Call this first in broad catch blocks.
 */
export function rethrowFatalExecutionError(error: unknown): void {
  if (isFatalExecutionError(error)) {
    throw error;
  }
}
