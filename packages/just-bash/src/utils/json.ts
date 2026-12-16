/**
 * Safe JSON Parsing Utilities
 *
 * Defense-in-depth wrapper around JSON.parse() that:
 *   1. Always returns `unknown` (never `any`), forcing TypeScript callers to
 *      narrow and validate the parsed shape before reading properties like `.length`.
 *   2. Enforces optional upfront input length limits and iterative nesting-depth
 *      and element-count limits via `sanitizeParsedData`.
 *   3. Converts every parsed object to a null-prototype object (`Object.create(null)`)
 *      so untrusted JSON keys like `__proto__` or `constructor` never touch
 *      `Object.prototype`.
 *
 * Direct `JSON.parse()` calls outside this module are disallowed by `lint:banned`.
 */

import {
  type SanitizeParsedDataLimits,
  sanitizeParsedData,
} from "../commands/query-engine/safe-object.js";
import { ExecutionLimitError } from "../interpreter/errors.js";

export interface SafeJsonParseOptions extends SanitizeParsedDataLimits {
  /**
   * Maximum permitted input string length (UTF-16 code units) before parsing.
   * Throws ExecutionLimitError("string_length") when exceeded.
   */
  maxLength?: number;
}

/**
 * Parse a JSON string into null-prototype objects with depth/element bounds.
 * Always returns `unknown` so callers must validate the parsed type.
 */
export function safeJsonParse(
  input: string,
  options: SafeJsonParseOptions = {},
): unknown {
  if (options.maxLength !== undefined && input.length > options.maxLength) {
    throw new ExecutionLimitError(
      `JSON input size limit exceeded (${options.maxLength})`,
      "string_length",
    );
  }
  const raw: unknown = JSON.parse(input);
  return sanitizeParsedData(raw, options);
}

/**
 * Parse a JSON string and require the root value to be a plain JSON object
 * (non-null, non-array). Returns `null` if the root JSON value has any other type.
 */
export function safeJsonParseObject(
  input: string,
  options: SafeJsonParseOptions = {},
): Record<string, unknown> | null {
  const parsed = safeJsonParse(input, options);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parse a JSON string and require the root value to be a real JSON array.
 * Returns `null` for non-arrays (including fake array-like objects such as
 * `{"length": 100000000}`).
 */
export function safeJsonParseArray(
  input: string,
  options: SafeJsonParseOptions = {},
): unknown[] | null {
  const parsed = safeJsonParse(input, options);
  return Array.isArray(parsed) ? parsed : null;
}
