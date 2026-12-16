/**
 * Pattern Matching
 *
 * Converts shell glob patterns to regex equivalents for pattern matching
 * in parameter expansion (${var%pattern}, ${var/pattern/replacement}, etc.)
 * and case statements.
 *
 * ## Error Handling
 *
 * This module follows bash's behavior for invalid patterns:
 * - Invalid character ranges (e.g., `[z-a]`) result in regex compilation failure
 * - Unknown POSIX classes (e.g., `[:foo:]`) produce empty match groups
 * - Unclosed character classes (`[abc`) are treated as literal `[`
 *
 * Callers should wrap regex compilation in try/catch to handle invalid patterns.
 */

import { DEFAULT_MAX_REGEX_PATTERN_LENGTH } from "../../regex/index.js";
import { ExecutionLimitError } from "../errors.js";

const MAX_EXTGLOB_DEPTH = 256;

interface PatternScanState {
  parenMap: Map<number, number> | null;
  failedBrackets: Set<number>;
  posixCloses: number[] | null;
  quotePositions: number[] | null;
}

function collectPatternMarkerPositions(
  pattern: string,
  marker: string,
): number[] {
  const positions: number[] = [];
  const step = marker.length;
  let pos = pattern.indexOf(marker, 0);
  while (pos !== -1) {
    positions.push(pos);
    pos = pattern.indexOf(marker, pos + step);
  }
  return positions;
}

function findNextPatternMarker(positions: number[], from: number): number {
  const len = positions.length;
  if (len === 0 || positions[len - 1] < from) {
    return -1;
  }
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid] < from) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return positions[lo];
}

/**
 * Convert a shell glob pattern to a regex string.
 * @param pattern - The glob pattern (*, ?, [...])
 * @param greedy - Whether * should be greedy (true for suffix matching, false for prefix)
 * @param extglob - Whether to support extended glob patterns (@(...), *(...), +(...), ?(...), !(...))
 */
export function patternToRegex(
  pattern: string,
  greedy: boolean,
  extglob = false,
): string {
  if (pattern.length > DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2) {
    throw new ExecutionLimitError(
      `regular expression pattern length limit exceeded (${DEFAULT_MAX_REGEX_PATTERN_LENGTH})`,
      "string_length",
    );
  }
  const state: PatternScanState = {
    parenMap: null,
    failedBrackets: new Set(),
    posixCloses: null,
    quotePositions: null,
  };
  return patternToRegexRange(
    pattern,
    0,
    pattern.length,
    greedy,
    extglob,
    state,
    0,
  );
}

function patternToRegexRange(
  pattern: string,
  start: number,
  end: number,
  greedy: boolean,
  extglob: boolean,
  state: PatternScanState,
  depth: number,
): string {
  if (depth > MAX_EXTGLOB_DEPTH) {
    throw new ExecutionLimitError(
      `extglob maximum depth (${MAX_EXTGLOB_DEPTH}) exceeded`,
      "recursion",
    );
  }
  let regex = "";
  let i = start;
  let noCloseBracket = false;

  while (i < end) {
    const char = pattern[i];

    // Check for extglob patterns: @(...), *(...), +(...), ?(...), !(...)
    if (
      extglob &&
      (char === "@" ||
        char === "*" ||
        char === "+" ||
        char === "?" ||
        char === "!") &&
      i + 1 < end &&
      pattern[i + 1] === "("
    ) {
      // Find the matching closing paren (handle nesting) in O(1) via shared O(n) map
      if (state.parenMap === null) {
        state.parenMap = buildMatchingParenMap(pattern);
      }
      const closeIdx = state.parenMap.get(i + 1) ?? -1;
      if (closeIdx !== -1 && closeIdx < end) {
        // Split on | within (i + 2, closeIdx) without copying substrings
        const alternatives = splitExtglobAlternativeRanges(
          pattern,
          i + 2,
          closeIdx,
        );
        // Convert each alternative recursively, reusing the shared paren map
        const altRegexes = alternatives.map(([altStart, altEnd]) =>
          patternToRegexRange(
            pattern,
            altStart,
            altEnd,
            greedy,
            extglob,
            state,
            depth + 1,
          ),
        );
        const altGroup = altRegexes.length > 0 ? altRegexes.join("|") : "(?:)";

        if (char === "@") {
          // @(...) - match exactly one of the patterns
          regex += `(?:${altGroup})`;
        } else if (char === "*") {
          // *(...) - match zero or more occurrences
          regex += `(?:${altGroup})*`;
        } else if (char === "+") {
          // +(...) - match one or more occurrences
          regex += `(?:${altGroup})+`;
        } else if (char === "?") {
          // ?(...) - match zero or one occurrence
          regex += `(?:${altGroup})?`;
        } else if (char === "!") {
          // !(...) - match anything except the patterns
          // This is tricky - we need a negative lookahead anchored to the end
          regex += `(?!(?:${altGroup})$).*`;
        }
        i = closeIdx + 1;
        continue;
      }
    }

    if (char === "\\") {
      // Shell escape: \X means literal X
      if (i + 1 < end) {
        const next = pattern[i + 1];
        // Escape for regex if it's a regex special char
        if (/[\\^$.|+(){}[\]*?]/.test(next)) {
          regex += `\\${next}`;
        } else {
          regex += next;
        }
        i += 2;
      } else {
        // Trailing backslash - treat as literal
        regex += "\\\\";
        i++;
      }
    } else if (char === "*") {
      regex += greedy ? ".*" : ".*?";
      i++;
    } else if (char === "?") {
      regex += ".";
      i++;
    } else if (char === "[") {
      // Character class - find the matching ] without quadratic rescanning
      if (!noCloseBracket) {
        const nextBracket = pattern.indexOf("]", i + 1);
        if (nextBracket === -1 || nextBracket >= end) {
          noCloseBracket = true;
        }
      }
      const classEnd =
        noCloseBracket || state.failedBrackets.has(i)
          ? -1
          : findCharClassEnd(pattern, i, end, state);
      if (classEnd === -1) {
        // No matching ], escape the [
        regex += "\\[";
        i++;
      } else {
        // Extract and convert the character class
        const classContent = pattern.slice(i + 1, classEnd);
        regex += convertCharClass(classContent);
        i = classEnd + 1;
      }
    } else if (/[\^$.|+(){}]/.test(char)) {
      // Escape regex special chars (but NOT [ and ] - handled above, and NOT \\ - handled above)
      regex += `\\${char}`;
      i++;
    } else {
      regex += char;
      i++;
    }
  }
  return regex;
}

/**
 * Build a map from opening '(' index to matching closing ')' index in O(n).
 */
function buildMatchingParenMap(pattern: string): Map<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "(") {
      stack.push(i);
    } else if (c === ")" && stack.length > 0) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        map.set(openIdx, i);
      }
    }
  }
  return map;
}

/**
 * Split extglob pattern content on top-level | as [start, end] index ranges.
 */
function splitExtglobAlternativeRanges(
  pattern: string,
  start: number,
  end: number,
): [number, number][] {
  const alternatives: [number, number][] = [];
  let altStart = start;
  let depth = 0;
  let i = start;

  while (i < end) {
    const c = pattern[i];
    if (c === "\\") {
      i += i + 1 < end ? 2 : 1;
      continue;
    }
    if (c === "(") {
      depth++;
    } else if (c === ")") {
      depth--;
    } else if (c === "|" && depth === 0) {
      alternatives.push([altStart, i]);
      altStart = i + 1;
    }
    i++;
  }
  alternatives.push([altStart, end]);
  return alternatives;
}

/**
 * Find the end of a character class starting at position start (where pattern[start] is '[')
 * within [start, end). When no closing ']' is found, records top-level '[' positions visited
 * along the scan in failedBrackets so subsequent iterations skip them in O(1).
 */
function findCharClassEnd(
  pattern: string,
  start: number,
  end: number,
  state: PatternScanState,
): number {
  let i = start + 1;
  const visitedOpenBrackets: number[] = [];
  let noCloseQuote = false;
  let noClosePosix = false;

  // Handle negation
  if (i < end && pattern[i] === "^") {
    i++;
  }

  // A ] immediately after [ or [^ is literal, not closing
  if (i < end && pattern[i] === "]") {
    i++;
  }

  while (i < end) {
    // Handle escape sequences - \] should not end the class
    if (pattern[i] === "\\" && i + 1 < end) {
      i += 2; // Skip both the backslash and the escaped character
      continue;
    }

    if (pattern[i] === "]") {
      return i;
    }

    // Handle single quotes inside character class (bash extension)
    if (pattern[i] === "'" && !noCloseQuote) {
      if (state.quotePositions === null) {
        state.quotePositions = collectPatternMarkerPositions(pattern, "'");
      }
      const closeQuote = findNextPatternMarker(state.quotePositions, i + 1);
      if (closeQuote !== -1 && closeQuote < end) {
        i = closeQuote + 1;
        continue;
      }
      noCloseQuote = true;
    }

    // Handle POSIX classes [:name:]
    if (pattern[i] === "[" && i + 1 < end && pattern[i + 1] === ":") {
      if (!noClosePosix) {
        if (state.posixCloses === null) {
          state.posixCloses = collectPatternMarkerPositions(pattern, ":]");
        }
        const closePos = findNextPatternMarker(state.posixCloses, i + 2);
        if (closePos !== -1 && closePos + 1 < end) {
          i = closePos + 2;
          continue;
        }
        noClosePosix = true;
      }
      visitedOpenBrackets.push(i);
    } else if (pattern[i] === "[") {
      visitedOpenBrackets.push(i);
    }
    i++;
  }

  state.failedBrackets.add(start);
  for (const idx of visitedOpenBrackets) {
    state.failedBrackets.add(idx);
  }
  return -1;
}

/**
 * Convert a shell character class content to regex equivalent.
 * Input is the content inside [...], e.g., ":alpha:" for [[:alpha:]]
 */
function convertCharClass(content: string): string {
  let result = "[";
  let i = 0;
  let noCloseQuote = false;
  let noClosePosix = false;

  // Handle negation
  if (content[0] === "^" || content[0] === "!") {
    result += "^";
    i++;
  }

  while (i < content.length) {
    // Handle single quotes inside character class (bash extension)
    // '...' makes its content literal, including ] and -
    if (content[i] === "'" && !noCloseQuote) {
      const closeQuote = content.indexOf("'", i + 1);
      if (closeQuote !== -1) {
        // Add quoted content as literal characters
        const quoted = content.slice(i + 1, closeQuote);
        for (const ch of quoted) {
          // Escape regex special chars inside character class
          if (ch === "\\") {
            result += "\\\\";
          } else if (ch === "]") {
            result += "\\]";
          } else if (ch === "^" && result === "[") {
            result += "\\^";
          } else {
            result += ch;
          }
        }
        i = closeQuote + 1;
        continue;
      }
      noCloseQuote = true;
    }

    // Handle POSIX classes like [:alpha:]
    if (
      !noClosePosix &&
      content[i] === "[" &&
      i + 1 < content.length &&
      content[i + 1] === ":"
    ) {
      const closePos = content.indexOf(":]", i + 2);
      if (closePos !== -1) {
        const posixClass = content.slice(i + 2, closePos);
        result += posixClassToRegex(posixClass);
        i = closePos + 2;
        continue;
      }
      noClosePosix = true;
    }

    // Handle literal characters (escape regex special chars inside class)
    const char = content[i];
    if (char === "\\") {
      // Escape sequence
      if (i + 1 < content.length) {
        result += `\\${content[i + 1]}`;
        i += 2;
      } else {
        result += "\\\\";
        i++;
      }
    } else if (char === "-" && i > 0 && i < content.length - 1) {
      // Range separator
      result += "-";
      i++;
    } else if (char === "^" && i === 0) {
      // Negation at start
      result += "^";
      i++;
    } else {
      // Regular character - some need escaping in regex char class
      if (char === "]" && i === 0) {
        result += "\\]";
      } else {
        result += char;
      }
      i++;
    }
  }

  result += "]";
  return result;
}

/** Valid POSIX character class names (Map prevents prototype pollution) */
const POSIX_CLASSES = new Map<string, string>([
  ["alnum", "a-zA-Z0-9"],
  ["alpha", "a-zA-Z"],
  ["ascii", "\\x00-\\x7F"],
  ["blank", " \\t"],
  ["cntrl", "\\x00-\\x1F\\x7F"],
  ["digit", "0-9"],
  ["graph", "!-~"],
  ["lower", "a-z"],
  ["print", " -~"],
  ["punct", "!-/:-@\\[-`{-~"],
  ["space", " \\t\\n\\r\\f\\v"],
  ["upper", "A-Z"],
  ["word", "a-zA-Z0-9_"],
  ["xdigit", "0-9A-Fa-f"],
]);

/**
 * Convert POSIX character class name to regex equivalent.
 * Returns empty string for unknown class names (matches bash behavior).
 */
function posixClassToRegex(name: string): string {
  return POSIX_CLASSES.get(name) ?? "";
}
