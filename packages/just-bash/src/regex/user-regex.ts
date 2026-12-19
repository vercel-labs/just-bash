/**
 * UserRegex - Centralized regex handling for user-provided patterns
 *
 * This module provides a single point of control for all user-provided regex
 * execution. Uses RE2JS for ReDoS protection via linear-time matching.
 *
 * All user-provided regex patterns should go through this module.
 * Internal patterns (those we control) can use ConstantRegex for the same interface.
 */

import { RE2JS, RE2JSSyntaxException } from "re2js";
import { BoundedStringBuilder } from "../bounded-builder.js";
import { ExecutionLimitError } from "../interpreter/errors.js";

const DEFAULT_MAX_REGEX_RESULTS = 1_000_000;
const DEFAULT_MAX_REGEX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_REGEX_PATTERN_LENGTH: number = 16 * 1024;

export interface UserRegexLimits {
  maxResults?: number;
  maxOutputBytes?: number;
  maxPatternLength?: number;
  signal?: AbortSignal;
}

/**
 * Type for replacement callback functions.
 * Matches the signature of String.prototype.replace callback.
 */
export type ReplaceCallback = (
  match: string,
  ...args: (string | number | Record<string, string>)[]
) => string;

/**
 * Common interface for regex wrappers.
 * Both UserRegex (for user patterns) and ConstantRegex (for internal patterns) implement this.
 */
export interface RegexLike {
  test(input: string): boolean;
  exec(input: string): RegExpExecArray | null;
  match(input: string): RegExpMatchArray | null;
  replace(input: string, replacement: string | ReplaceCallback): string;
  split(input: string, limit?: number): string[];
  search(input: string): number;
  matchAll(input: string): IterableIterator<RegExpMatchArray>;
  readonly native: RegExp;
  readonly source: string;
  readonly flags: string;
  readonly global: boolean;
  readonly ignoreCase: boolean;
  readonly multiline: boolean;
  lastIndex: number;
}

const VALID_REGEX_FLAGS = new Set(["d", "g", "i", "m", "s", "u", "v", "y"]);

/**
 * Validate regex flags per ECMAScript rules (only known flags, no duplicates).
 */
function validateFlags(flags: string): void {
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const ch = flags[i];
    if (!VALID_REGEX_FLAGS.has(ch) || seen.has(ch)) {
      throw new SyntaxError(
        `Invalid flags supplied to UserRegex constructor '${flags}'`,
      );
    }
    seen.add(ch);
  }
}

/**
 * Advance past a zero-length match without splitting an astral UTF-16
 * surrogate pair (ECMAScript AdvanceStringIndex). Prevents both lone-surrogate
 * corruption in RE2JS and infinite backtracking loops on `/u` native RegExps.
 */
function advanceZeroLengthIndex(input: string, index: number): number {
  if (index < input.length) {
    const first = input.charCodeAt(index);
    if (first >= 0xd800 && first <= 0xdbff && index + 1 < input.length) {
      const second = input.charCodeAt(index + 1);
      if (second >= 0xdc00 && second <= 0xdfff) {
        return index + 2;
      }
    }
  }
  return index + 1;
}

/**
 * Convert string flags to RE2JS numeric flags.
 * RE2 doesn't support the 'g' flag - we handle global matching manually.
 */
function convertFlags(flags: string): number {
  let re2Flags = 0;
  if (flags.includes("i")) {
    re2Flags |= RE2JS.CASE_INSENSITIVE;
  }
  if (flags.includes("m")) {
    re2Flags |= RE2JS.MULTILINE;
  }
  if (flags.includes("s")) {
    re2Flags |= RE2JS.DOTALL;
  }
  return re2Flags;
}

/**
 * Translate JavaScript Unicode/control escapes; RE2 owns the remaining syntax.
 * Translating the whole pattern would turn unsupported escapes (such as \8, \9,
 * \Z, \u, \c1) into literals. Escaped backslashes and quoted RE2 literals must
 * stay untouched.
 */
function translatePattern(pattern: string): string {
  return pattern.replace(
    /\\Q[\s\S]*?(?:\\E|$)|\\(?:(u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})|c[A-Za-z])|[\s\S])/g,
    (token, translated: string | undefined) =>
      translated === undefined ? token : RE2JS.translateRegExp(token),
  );
}

// Only the immutable compiled RE2JS is shared; per-call state (lastIndex, the
// reusable Matcher, result limits, AbortSignal) stays on each UserRegex.
// Keyed on the numeric RE2 flags because `g` and `d` are handled by UserRegex.
// Oversized patterns (above COMPILED_CACHE_MAX_PATTERN_LENGTH, up to
// maxPatternLength) are compiled but not retained — the cache holds at most
// 256 KiB of pattern source.
const COMPILED_CACHE_MAX = 256;
const COMPILED_CACHE_MAX_PATTERN_LENGTH = 1024;
const compiledCache = new Map<string, RE2JS>();

function compilePattern(pattern: string, flags: string): RE2JS {
  const re2Flags = convertFlags(flags);
  if (pattern.length > COMPILED_CACHE_MAX_PATTERN_LENGTH) {
    return RE2JS.compile(translatePattern(pattern), re2Flags);
  }
  const key = `${re2Flags} ${pattern}`;
  const cached = compiledCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = RE2JS.compile(translatePattern(pattern), re2Flags);
  if (compiledCache.size >= COMPILED_CACHE_MAX) {
    const oldest = compiledCache.keys().next().value;
    if (oldest !== undefined) {
      compiledCache.delete(oldest);
    }
  }
  compiledCache.set(key, compiled);
  return compiled;
}

/**
 * A wrapper around RE2JS that provides a RegExp-compatible interface.
 * Uses RE2 for linear-time matching, providing ReDoS protection.
 */
export class UserRegex implements RegexLike {
  private readonly _re2: RE2JS;
  private readonly _pattern: string;
  private readonly _flags: string;
  private readonly _global: boolean;
  private readonly _ignoreCase: boolean;
  private readonly _multiline: boolean;
  private _lastIndex = 0;
  // Cache native RegExp for compatibility - created lazily
  private _nativeRegex: RegExp | null = null;
  // Reusable RE2 Matcher to avoid per-call allocation in tight grep loops.
  // Matcher allocation dominates regex.test/exec cost when called once per line
  // across thousands of lines. The public resetMatcherInput API replaces its input.
  private _matcher: ReturnType<RE2JS["matcher"]> | null = null;
  private _matcherInput: string | null = null;
  private readonly maxResults: number;
  private readonly maxOutputBytes: number;
  private readonly maxPatternLength: number;
  private readonly signal?: AbortSignal;

  private assertResultCount(count: number): void {
    if (this.signal?.aborted) throw new Error("regular expression aborted");
    if (count > this.maxResults) {
      throw new ExecutionLimitError(
        `regular expression result limit exceeded (${this.maxResults})`,
        "array_elements",
      );
    }
  }

  private parseReplacement(replacement: string): (string | number)[] {
    const parts: (string | number)[] = [];
    const groupCount = this._re2.groupCount();
    const namedGroups = this._re2.namedGroups();
    let namedGroupMap: Map<string, number> | null = null;
    let maxNamedGroupLen = 0;
    let allWordNames = true;
    if (namedGroups) {
      for (const [name, idx] of Object.entries(namedGroups)) {
        if (namedGroupMap === null) {
          namedGroupMap = new Map<string, number>();
        }
        namedGroupMap.set(name, idx as number);
        if (name.length > maxNamedGroupLen) {
          maxNamedGroupLen = name.length;
        }
        if (allWordNames && !/^[A-Za-z0-9_]+$/.test(name)) {
          allWordNames = false;
        }
      }
    }

    let literal = "";
    let nextCloseBrace = -2;
    let nextNonWord = -2;
    for (let index = 0; index < replacement.length; index++) {
      const char = replacement[index];
      if (char === "\\" && index + 1 < replacement.length) {
        literal += replacement[++index];
        continue;
      }
      if (char !== "$" || index + 1 >= replacement.length) {
        literal += char;
        continue;
      }
      if (namedGroupMap !== null && replacement[index + 1] === "{") {
        const nameStart = index + 2;
        if (nextCloseBrace !== -1 && nextCloseBrace < nameStart) {
          nextCloseBrace = replacement.indexOf("}", nameStart);
        }
        if (nextCloseBrace !== -1) {
          const nameLen = nextCloseBrace - nameStart;
          if (nameLen <= maxNamedGroupLen) {
            let canMatch = true;
            if (allWordNames) {
              if (nextNonWord < nameStart) {
                let p = nameStart;
                while (p < replacement.length) {
                  const code = replacement.charCodeAt(p);
                  const isWord =
                    (code >= 48 && code <= 57) ||
                    (code >= 65 && code <= 90) ||
                    (code >= 97 && code <= 122) ||
                    code === 95;
                  if (!isWord) break;
                  p++;
                }
                nextNonWord = p;
              }
              if (nextNonWord < nextCloseBrace) {
                canMatch = false;
              }
            }
            if (canMatch) {
              const name = replacement.slice(nameStart, nextCloseBrace);
              const groupIndex = namedGroupMap.get(name);
              if (groupIndex !== undefined) {
                if (literal.length > 0) {
                  parts.push(literal);
                  literal = "";
                }
                parts.push(groupIndex);
                index = nextCloseBrace;
                continue;
              }
            }
          }
        }
      }
      const nextCode = replacement.charCodeAt(index + 1);
      if (nextCode >= 48 && nextCode <= 57) {
        let end = index + 1;
        let group = 0;
        while (end < replacement.length) {
          const d = replacement.charCodeAt(end);
          if (d < 48 || d > 57) break;
          const candidate = group * 10 + (d - 48);
          if (candidate > groupCount) break;
          group = candidate;
          end++;
        }
        // Only substitute when at least one digit formed a valid group index;
        // otherwise keep `$` literal so `$9` with 0 groups does not emit `$0` + `9`.
        if (end > index + 1) {
          if (literal.length > 0) {
            parts.push(literal);
            literal = "";
          }
          parts.push(group);
          index = end - 1;
          continue;
        }
      }
      literal += char;
    }
    if (literal.length > 0) {
      parts.push(literal);
    }
    return parts;
  }

  private acquireMatcher(input: string): ReturnType<RE2JS["matcher"]> {
    if (this._matcher === null) {
      this._matcher = this._re2.matcher(input);
      this._matcherInput = input;
      return this._matcher;
    }
    if (this._matcherInput !== input) {
      this._matcher.resetMatcherInput(input);
      this._matcherInput = input;
    } else {
      this._matcher.reset();
    }
    return this._matcher;
  }

  constructor(pattern: string, flags = "", limits: UserRegexLimits = {}) {
    validateFlags(flags);
    this._pattern = pattern;
    this._flags = flags;
    this._global = flags.includes("g");
    this._ignoreCase = flags.includes("i");
    this._multiline = flags.includes("m");
    this.maxResults = limits.maxResults ?? DEFAULT_MAX_REGEX_RESULTS;
    this.maxOutputBytes =
      limits.maxOutputBytes ?? DEFAULT_MAX_REGEX_OUTPUT_BYTES;
    this.maxPatternLength =
      limits.maxPatternLength ?? DEFAULT_MAX_REGEX_PATTERN_LENGTH;
    this.signal = limits.signal;
    if (
      !Number.isSafeInteger(this.maxResults) ||
      this.maxResults < 0 ||
      !Number.isSafeInteger(this.maxOutputBytes) ||
      this.maxOutputBytes < 0 ||
      !Number.isSafeInteger(this.maxPatternLength) ||
      this.maxPatternLength < 0
    ) {
      throw new Error("invalid regular expression limits");
    }
    if (pattern.length > this.maxPatternLength) {
      throw new ExecutionLimitError(
        `regular expression pattern length limit exceeded (${this.maxPatternLength})`,
        "string_length",
      );
    }

    try {
      this._re2 = compilePattern(pattern, flags);
    } catch (e) {
      if (e instanceof RE2JSSyntaxException) {
        // Provide helpful error messages for unsupported RE2 features
        const msg = e.message || "";
        let explanation = "";

        if (
          msg.includes("(?=") ||
          msg.includes("(?!") ||
          msg.includes("(?<") ||
          msg.includes("(?<!") ||
          pattern.includes("(?=") ||
          pattern.includes("(?!") ||
          pattern.includes("(?<=") ||
          pattern.includes("(?<!")
        ) {
          explanation =
            " Lookahead (?=, ?!) and lookbehind (?<=, ?<!) assertions are not supported in this environment because the regex engine uses RE2 for ReDoS protection. RE2 guarantees linear-time matching but cannot support these features.";
        } else if (msg.includes("backreference") || /\\[1-9]/.test(pattern)) {
          explanation =
            " Backreferences (\\1, \\2, etc.) are not supported in this environment because the regex engine uses RE2 for ReDoS protection. RE2 guarantees linear-time matching but cannot support backreferences.";
        }

        throw new SyntaxError(
          `Invalid regular expression: /${pattern}/: ${msg}${explanation}`,
        );
      }
      throw e;
    }
  }

  /**
   * Test if the pattern matches the input string.
   */
  test(input: string): boolean {
    // Reset lastIndex for global regexes to ensure consistent behavior
    if (this._global) {
      this._lastIndex = 0;
    }
    const matcher = this.acquireMatcher(input);
    return matcher.find();
  }

  /**
   * Execute the pattern against the input string.
   * Returns match array with capture groups, or null if no match.
   */
  exec(input: string): RegExpExecArray | null {
    // Normalize global lastIndex before passing to RE2JS (which throws
    // RE2JSGroupException on negative, non-integer, NaN, or out-of-bounds indices).
    let startPos = 0;
    if (this._global) {
      const raw = this._lastIndex;
      if (Number.isNaN(raw) || raw < 0) {
        startPos = 0;
      } else if (!Number.isFinite(raw) || raw > input.length) {
        this._lastIndex = 0;
        return null;
      } else {
        startPos = Math.trunc(raw);
      }
    }

    const matcher = this.acquireMatcher(input);

    if (!matcher.find(startPos)) {
      if (this._global) {
        this._lastIndex = 0;
      }
      return null;
    }

    // Build result array
    const groupCount = this._re2.groupCount();
    const result: string[] = [];

    // Group 0 is the full match
    result.push(matcher.group(0) ?? "");

    // Add capture groups
    for (let i = 1; i <= groupCount; i++) {
      const group = matcher.group(i);
      result.push(group as string);
    }

    // Add RegExpExecArray properties
    const execResult = result as unknown as RegExpExecArray;
    execResult.index = matcher.start(0);
    execResult.input = input;

    // Add named groups if any
    const namedGroups = this._re2.namedGroups();
    if (namedGroups && Object.keys(namedGroups).length > 0) {
      // Use Object.create(null) to prevent prototype pollution from names like __proto__
      const groups: { [key: string]: string } = Object.create(null);
      for (const [name, index] of Object.entries(namedGroups)) {
        const value = matcher.group(index as number);
        if (value !== null) {
          groups[name] = value;
        }
      }
      execResult.groups = groups;
    }

    // Update lastIndex for global regex
    if (this._global) {
      this._lastIndex =
        matcher.start(0) === matcher.end(0)
          ? advanceZeroLengthIndex(input, matcher.end(0))
          : matcher.end(0);
    }

    return execResult;
  }

  /**
   * Match the input string against the pattern.
   * With global flag, returns all matches. Without, returns first match with groups.
   */
  match(input: string): RegExpMatchArray | null {
    // Reset lastIndex for consistent behavior
    if (this._global) {
      this._lastIndex = 0;
    }

    if (!this._global) {
      // Non-global: return first match with groups (same as exec)
      return this.exec(input);
    }

    // Global: return all matches without groups
    const matches: string[] = [];
    const matcher = this.acquireMatcher(input);
    let pos = 0;

    while (pos <= input.length && matcher.find(pos)) {
      const matchStr = matcher.group(0) ?? "";
      this.assertResultCount(matches.length + 1);
      matches.push(matchStr);
      pos =
        matcher.start(0) === matcher.end(0)
          ? advanceZeroLengthIndex(input, matcher.end(0))
          : matcher.end(0);
    }

    return matches.length > 0 ? (matches as RegExpMatchArray) : null;
  }

  /**
   * Replace matches in the input string.
   * @param input - The string to search in
   * @param replacement - A string or callback function
   */
  replace(input: string, replacement: string | ReplaceCallback): string {
    // Reset lastIndex for global regexes
    if (this._global) {
      this._lastIndex = 0;
    }

    if (typeof replacement === "string") {
      const matcher = this._re2.matcher(input);
      const output = new BoundedStringBuilder(
        this.maxOutputBytes,
        "regular expression replacement",
      );
      let lastEnd = 0;
      let position = 0;
      let count = 0;
      let parsedReplacement: (string | number)[] | null = null;
      while (position <= input.length && matcher.find(position)) {
        this.assertResultCount(++count);
        const start = matcher.start(0);
        const end = matcher.end(0);
        output.append(input.slice(lastEnd, start));
        if (parsedReplacement === null) {
          parsedReplacement = this.parseReplacement(replacement);
        }
        for (const part of parsedReplacement) {
          if (typeof part === "string") {
            output.append(part);
          } else {
            output.append(matcher.group(part) ?? "");
          }
        }
        lastEnd = end;
        position = end > start ? end : advanceZeroLengthIndex(input, end);
        if (!this._global) break;
      }
      output.append(input.slice(lastEnd));
      return output.build();
    }

    // Callback replacement - we need to do this manually.
    // Use a fresh Matcher rather than the shared cached one: the user-provided
    // callback may re-enter this same UserRegex instance (e.g. call test/exec/
    // replace), which would route through acquireMatcher and repoint the shared
    // matcher's charSequence to a different input. The next matcher.find(pos)
    // would then advance through the wrong string. A fresh matcher keeps the
    // iteration state private to this replace() call.
    const result = new BoundedStringBuilder(
      this.maxOutputBytes,
      "regular expression replacement",
    );
    const matcher = this._re2.matcher(input);
    let lastEnd = 0;
    let pos = 0;
    let matchCount = 0;
    const groupCount = this._re2.groupCount();
    const namedGroups = this._re2.namedGroups();

    while (pos <= input.length && matcher.find(pos)) {
      // Add text before match
      this.assertResultCount(++matchCount);
      result.append(input.slice(lastEnd, matcher.start(0)));

      // Build callback arguments
      const args: (string | number | Record<string, string>)[] = [];
      const fullMatch = matcher.group(0) ?? "";

      // Add capture groups
      for (let i = 1; i <= groupCount; i++) {
        args.push(matcher.group(i) as string);
      }

      // Add index and input
      args.push(matcher.start(0));
      args.push(input);

      // Add named groups if present
      if (namedGroups && Object.keys(namedGroups).length > 0) {
        // Use Object.create(null) to prevent prototype pollution from names like __proto__
        const groups: Record<string, string> = Object.create(null);
        for (const [name, index] of Object.entries(namedGroups)) {
          groups[name] = matcher.group(index as number) ?? "";
        }
        args.push(groups);
      }

      // Capture positions before invoking callback. The matcher is private to
      // this call, but capturing now avoids relying on matcher state being
      // unchanged across the callback boundary.
      const matchStart = matcher.start(0);
      const matchEnd = matcher.end(0);

      result.append(replacement(fullMatch, ...args));

      lastEnd = matchEnd;
      pos =
        matchStart === matchEnd
          ? advanceZeroLengthIndex(input, matchEnd)
          : matchEnd;

      if (!this._global) break;
    }

    // Add remaining text
    result.append(input.slice(lastEnd));

    return result.build();
  }

  /**
   * Split the input string by the pattern.
   * Note: RE2JS split with limit includes remainder in last element (Java-style),
   * but JS split truncates to exactly limit elements. We implement JS behavior.
   */
  split(input: string, limit?: number): string[] {
    if (limit === 0) {
      return [];
    }
    const effectiveLimit =
      limit === undefined || limit < 0
        ? this.maxResults
        : Math.min(limit, this.maxResults);
    const result: string[] = [];
    const matcher = this._re2.matcher(input);
    let lastEnd = 0;
    let searchFrom = 0;
    while (
      result.length < effectiveLimit &&
      searchFrom <= input.length &&
      matcher.find(searchFrom)
    ) {
      this.assertResultCount(result.length + 1);
      const matchStart = matcher.start(0);
      const matchEnd = matcher.end(0);
      result.push(input.slice(lastEnd, matchStart));
      lastEnd = matchEnd;
      searchFrom =
        matchEnd > matchStart
          ? matchEnd
          : advanceZeroLengthIndex(input, matchEnd);
    }
    if (result.length < effectiveLimit) result.push(input.slice(lastEnd));
    return result;
  }

  /**
   * Search for the pattern in the input string.
   * Returns the index of the first match, or -1 if not found.
   */
  search(input: string): number {
    const matcher = this.acquireMatcher(input);
    if (matcher.find()) {
      return matcher.start(0);
    }
    return -1;
  }

  /**
   * Get all matches using an iterator (for global regexes).
   */
  *matchAll(input: string): IterableIterator<RegExpMatchArray> {
    if (!this._global) {
      throw new Error("matchAll requires global flag");
    }

    this._lastIndex = 0;
    // matchAll is a generator that suspends at `yield`. The shared `_matcher`
    // would be corrupted if a caller interleaves any other method on the same
    // UserRegex instance between two `next()` calls (acquireMatcher would
    // reset/repoint it). Use a fresh Matcher to keep iterator state private.
    const matcher = this._re2.matcher(input);
    const groupCount = this._re2.groupCount();
    const namedGroups = this._re2.namedGroups();
    let pos = 0;
    let resultCount = 0;

    while (pos <= input.length && matcher.find(pos)) {
      this.assertResultCount(++resultCount);
      // Build result array
      const result: string[] = [];
      result.push(matcher.group(0) ?? "");

      for (let i = 1; i <= groupCount; i++) {
        result.push(matcher.group(i) as string);
      }

      const execResult = result as unknown as RegExpMatchArray;
      execResult.index = matcher.start(0);
      execResult.input = input;

      // Add named groups if any
      if (namedGroups && Object.keys(namedGroups).length > 0) {
        // Use Object.create(null) to prevent prototype pollution from names like __proto__
        const groups: { [key: string]: string } = Object.create(null);
        for (const [name, index] of Object.entries(namedGroups)) {
          const value = matcher.group(index as number);
          if (value !== null) {
            groups[name] = value;
          }
        }
        execResult.groups = groups;
      }

      yield execResult;

      pos =
        matcher.start(0) === matcher.end(0)
          ? advanceZeroLengthIndex(input, matcher.end(0))
          : matcher.end(0);
    }
  }

  /**
   * Get the underlying RegExp object.
   * Creates a native RegExp lazily for compatibility with code that needs it.
   * Note: The native RegExp is only for compatibility - actual matching uses RE2.
   */
  get native(): RegExp {
    if (!this._nativeRegex) {
      // Create a native RegExp for compatibility
      // This may fail for RE2-specific patterns, but most patterns work
      try {
        this._nativeRegex = new RegExp(this._pattern, this._flags);
      } catch {
        // If the pattern doesn't work in native RegExp, create a dummy
        // that at least has the same source/flags
        this._nativeRegex = new RegExp("", this._flags);
        Object.defineProperty(this._nativeRegex, "source", {
          value: this._pattern,
          writable: false,
        });
      }
    }
    return this._nativeRegex;
  }

  /**
   * Get the pattern string.
   */
  get source(): string {
    return this._pattern;
  }

  /**
   * Get the flags string.
   */
  get flags(): string {
    return this._flags;
  }

  /**
   * Check if this is a global regex.
   */
  get global(): boolean {
    return this._global;
  }

  /**
   * Check if this is a case-insensitive regex.
   */
  get ignoreCase(): boolean {
    return this._ignoreCase;
  }

  /**
   * Check if this is a multiline regex.
   */
  get multiline(): boolean {
    return this._multiline;
  }

  /**
   * Get/set lastIndex for global regexes.
   */
  get lastIndex(): number {
    return this._lastIndex;
  }

  set lastIndex(value: number) {
    this._lastIndex = value;
  }
}

/**
 * Create a UserRegex from a pattern string and flags.
 * This is the primary entry point for user-provided regex patterns.
 * Uses RE2 for ReDoS protection.
 *
 * @param pattern - The regex pattern string
 * @param flags - Optional regex flags (g, i, m, s, u)
 * @returns A UserRegex instance
 * @throws Error if the pattern is invalid
 */
export function createUserRegex(
  pattern: string,
  flags = "",
  limits: UserRegexLimits = {},
): UserRegex {
  return new UserRegex(pattern, flags, limits);
}

/**
 * A wrapper around native RegExp for constant/internal patterns.
 * Use this for patterns we control (not user-provided) that don't need ReDoS protection.
 * Implements the same interface as UserRegex for consistency.
 */
export class ConstantRegex implements RegexLike {
  private readonly _regex: RegExp;

  constructor(regex: RegExp) {
    this._regex = regex;
  }

  test(input: string): boolean {
    if (this._regex.global) {
      this._regex.lastIndex = 0;
    }
    return this._regex.test(input);
  }

  exec(input: string): RegExpExecArray | null {
    return this._regex.exec(input);
  }

  match(input: string): RegExpMatchArray | null {
    if (this._regex.global) {
      this._regex.lastIndex = 0;
    }
    return input.match(this._regex);
  }

  replace(input: string, replacement: string | ReplaceCallback): string {
    if (this._regex.global) {
      this._regex.lastIndex = 0;
    }
    return input.replace(
      this._regex,
      replacement as (substring: string, ...args: unknown[]) => string,
    );
  }

  split(input: string, limit?: number): string[] {
    return input.split(this._regex, limit);
  }

  search(input: string): number {
    return input.search(this._regex);
  }

  *matchAll(input: string): IterableIterator<RegExpMatchArray> {
    if (!this._regex.global) {
      throw new Error("matchAll requires global flag");
    }
    this._regex.lastIndex = 0;
    let match = this._regex.exec(input);
    while (match !== null) {
      yield match;
      if (match[0].length === 0) {
        this._regex.lastIndex = advanceZeroLengthIndex(
          input,
          this._regex.lastIndex,
        );
        if (this._regex.lastIndex > input.length) break;
      }
      match = this._regex.exec(input);
    }
  }

  get native(): RegExp {
    return this._regex;
  }

  get source(): string {
    return this._regex.source;
  }

  get flags(): string {
    return this._regex.flags;
  }

  get global(): boolean {
    return this._regex.global;
  }

  get ignoreCase(): boolean {
    return this._regex.ignoreCase;
  }

  get multiline(): boolean {
    return this._regex.multiline;
  }

  get lastIndex(): number {
    return this._regex.lastIndex;
  }

  set lastIndex(value: number) {
    this._regex.lastIndex = value;
  }
}
