/**
 * Shared glob pattern matching utilities.
 *
 * Used by grep, find, and other commands that need glob matching.
 */

import { ExecutionLimitError } from "../interpreter/errors.js";
import {
  createUserRegex,
  DEFAULT_MAX_REGEX_PATTERN_LENGTH,
  type RegexLike,
} from "../regex/index.js";

const MAX_GLOB_PATTERN_LENGTH = DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2;
const MAX_POSIX_CLASS_NAME_LENGTH = 6; // longest POSIX class name ("xdigit")

// Cache compiled regexes for glob patterns (key: pattern + flags).
// Bounded to prevent unbounded memory growth from diverse patterns.
const GLOB_CACHE_MAX = 2048;
const globRegexCache = new Map<string, RegexLike>();

export interface MatchGlobOptions {
  /** Case-insensitive matching */
  ignoreCase?: boolean;
  /** Strip surrounding quotes from pattern before matching */
  stripQuotes?: boolean;
}

/**
 * Match a filename against a glob pattern.
 *
 * Supports:
 * - `*` matches any sequence of characters
 * - `?` matches any single character
 * - `[...]` character classes
 *
 * @param name - The filename to test
 * @param pattern - The glob pattern
 * @param options - Matching options
 * @returns true if the name matches the pattern
 */
export function matchGlob(
  name: string,
  pattern: string,
  options?: MatchGlobOptions | boolean,
): boolean {
  // Support legacy signature: matchGlob(name, pattern, ignoreCase)
  // @banned-pattern-ignore: options object with known structure (ignoreCase, stripQuotes, etc.)
  const opts: MatchGlobOptions =
    typeof options === "boolean" ? { ignoreCase: options } : (options ?? {});

  let cleanPattern = pattern;

  // Strip surrounding quotes if requested (require length >= 2 so `"` isn't stripped to "")
  if (opts.stripQuotes && cleanPattern.length >= 2) {
    if (
      (cleanPattern.startsWith('"') && cleanPattern.endsWith('"')) ||
      (cleanPattern.startsWith("'") && cleanPattern.endsWith("'"))
    ) {
      cleanPattern = cleanPattern.slice(1, -1);
    }
  }

  if (cleanPattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw new ExecutionLimitError(
      `regular expression pattern length limit exceeded (${MAX_GLOB_PATTERN_LENGTH})`,
      "string_length",
    );
  }

  // Build unambiguous cache key (distinct prefixes prevent `i:foo` colliding with ignoreCase `foo`)
  const cacheKey = opts.ignoreCase ? `1:${cleanPattern}` : `0:${cleanPattern}`;
  let re = globRegexCache.get(cacheKey);

  if (!re) {
    re = globToRegex(cleanPattern, opts.ignoreCase);
    if (globRegexCache.size >= GLOB_CACHE_MAX) {
      // Evict oldest entry (first key in insertion order)
      const oldest = globRegexCache.keys().next().value;
      if (oldest !== undefined) globRegexCache.delete(oldest);
    }
    globRegexCache.set(cacheKey, re);
  }

  return re.test(name);
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface BracketScanState {
  /** All `[` indices `< noBracketBefore` are known to have no closing `]`. */
  noBracketBefore: number;
  /** Monotonic cursor for the next `:]` terminator (`-1` = uninitialized, `pattern.length` = none left). */
  nextClosePosix: number;
  /** Index of the last `]` in the pattern (`-1` if none). */
  lastCloseBracket: number;
}

/**
 * Find the closing `]` of a glob bracket expression starting at `start` (`pattern[start] === "["`).
 * Returns -1 if the bracket expression is unclosed.
 * Updates `state` so repeated unmatched `[` / `[:` sequences stay strictly O(n).
 */
function findClosingBracket(
  pattern: string,
  start: number,
  state: BracketScanState,
): number {
  if (
    state.lastCloseBracket === -1 ||
    start >= state.lastCloseBracket ||
    start < state.noBracketBefore
  ) {
    return -1;
  }

  let j = start + 1;
  if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) {
    j++;
  }
  // A `]` immediately after `[` or `[!` / `[^` is treated as a literal member of the class.
  if (j < pattern.length && pattern[j] === "]") {
    j++;
  }

  let firstSkippedPosix = -1;
  while (j < pattern.length) {
    if (pattern[j] === "]") return j;
    // Skip nested POSIX character classes like [:alpha:]
    if (
      pattern[j] === "[" &&
      j + 1 < pattern.length &&
      pattern[j + 1] === ":"
    ) {
      if (state.nextClosePosix < j + 2) {
        const found = pattern.indexOf(":]", j + 2);
        state.nextClosePosix = found === -1 ? pattern.length : found;
      }
      const closePosix = state.nextClosePosix;
      if (
        closePosix < pattern.length &&
        closePosix - (j + 2) <= MAX_POSIX_CLASS_NAME_LENGTH
      ) {
        if (firstSkippedPosix === -1) {
          firstSkippedPosix = j;
        }
        j = closePosix + 2;
        continue;
      }
    }
    j++;
  }

  // No unconsumed `]` exists after `start`; any `[` before `firstSkippedPosix`
  // (or anywhere remaining if no POSIX class was skipped) cannot close either.
  const watermark =
    firstSkippedPosix === -1 ? pattern.length : firstSkippedPosix;
  if (watermark > state.noBracketBefore) {
    state.noBracketBefore = watermark;
  }
  return -1;
}

/**
 * Convert a glob pattern to a RegExp.
 */
function globToRegex(pattern: string, ignoreCase?: boolean): RegexLike {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw new ExecutionLimitError(
      `regular expression pattern length limit exceeded (${MAX_GLOB_PATTERN_LENGTH})`,
      "string_length",
    );
  }

  let regex = "^";
  const scanState: BracketScanState = {
    noBracketBefore: 0,
    nextClosePosix: -1,
    lastCloseBracket: pattern.lastIndexOf("]"),
  };

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      regex += ".*";
    } else if (c === "?") {
      regex += ".";
    } else if (c === "[") {
      const closeIdx = findClosingBracket(pattern, i, scanState);
      if (closeIdx === -1) {
        // Unclosed `[` is matched literally in POSIX globs
        regex += "\\[";
      } else {
        let inner = pattern.slice(i + 1, closeIdx);
        // Translate POSIX glob negation `[!...]` to regex `[^...]`
        if (inner.startsWith("!")) {
          inner = `^${inner.slice(1)}`;
        }
        // Escape raw backslashes inside the class so `[\]` matches literal `\` instead of escaping `]`
        inner = inner.replace(/\\/g, "\\\\");
        regex += `[${inner}]`;
        i = closeIdx;
      }
    } else if (
      c === "." ||
      c === "+" ||
      c === "^" ||
      c === "$" ||
      c === "{" ||
      c === "}" ||
      c === "(" ||
      c === ")" ||
      c === "|" ||
      c === "\\" ||
      c === "]"
    ) {
      regex += `\\${c}`;
    } else {
      regex += c;
    }
  }

  regex += "$";
  const flags = ignoreCase ? "i" : "";
  try {
    return createUserRegex(regex, flags);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Malformed bracket expressions (e.g. reversed range `[z-a]` or unknown POSIX class)
      // fall back to literal matching rather than crashing find/grep.
      return createUserRegex(`^${escapeRegexLiteral(pattern)}$`, flags);
    }
    throw err;
  }
}
