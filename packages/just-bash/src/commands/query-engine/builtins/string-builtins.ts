/**
 * String-related jq builtins
 *
 * Handles string manipulation functions like join, split, test, match, gsub, etc.
 */

import { BoundedStringBuilder } from "../../../bounded-builder.js";
import { rethrowFatalExecutionError } from "../../../fatal-execution-error.js";
import { ExecutionLimitError } from "../../../interpreter/errors.js";
import { createUserRegex, type UserRegex } from "../../../regex/index.js";
import { utf8ByteLength } from "../../printf/escapes.js";
import { chargeQueryWork, type EvalContext } from "../evaluator.js";
import { coerceStringBounded, formatValueForError } from "../json-output.js";
import type { AstNode } from "../parser.js";
import { isSafeKey, nullPrototype, safeSet } from "../safe-object.js";
import type { QueryValue } from "../value-operations.js";

type EvalFn = (
  value: QueryValue,
  ast: AstNode,
  ctx: EvalContext,
) => QueryValue[];

function resultLimit(ctx: EvalContext): number {
  return ctx.limits.maxArrayElements;
}

function stringLimit(ctx: EvalContext): number {
  return Math.min(ctx.limits.maxStringLength, ctx.limits.maxOutputSize);
}

function assertResultCount(ctx: EvalContext, count: number): void {
  const limit = resultLimit(ctx);
  if (!Number.isSafeInteger(count) || count < 0 || count > limit) {
    throw new ExecutionLimitError(
      `query result element limit exceeded (${limit})`,
      "array_elements",
    );
  }
}

function countLiteralSplit(
  value: string,
  separator: string,
  limit: number,
): number {
  if (value === "") return separator === "" ? 0 : 1;
  if (separator === "") return value.length;
  let count = 1;
  let offset = 0;
  while (true) {
    const match = value.indexOf(separator, offset);
    if (match < 0) return count;
    count++;
    if (count > limit) return count;
    offset = match + separator.length;
  }
}

const REPLACEMENT_SCAN_CHUNK = 64;

/**
 * Scan forward for `>` in bounded chunks, charging query work before each
 * chunk so long closed or unclosed `$<...>` named references cannot perform
 * unbudgeted multi-megabyte scans across matches.
 */
function findCloseAngleBudgeted(
  replacement: string,
  start: number,
  limit: number,
  ctx: EvalContext,
): number {
  for (let pos = start; pos < limit; pos += REPLACEMENT_SCAN_CHUNK) {
    chargeQueryWork(ctx);
    const end = Math.min(pos + REPLACEMENT_SCAN_CHUNK, limit);
    for (let k = pos; k < end; k++) {
      if (replacement.charCodeAt(k) === 62 /* '>' */) {
        return k;
      }
    }
  }
  return -1;
}

/**
 * Stream a JS-style regex replacement directly into `output` with zero
 * intermediate token-array allocation, a monotonic `>` cursor (O(n) even on
 * unterminated `$<` markers), and proportional chunked work accounting.
 */
function appendJsReplacement(
  output: BoundedStringBuilder,
  replacement: string,
  input: string,
  match: RegExpMatchArray,
  matchIndex: number,
  ctx: EvalContext,
  closeAngleCutoff: { noCloseFrom: number },
): void {
  const matched = match[0];
  let literalStart = 0;
  let nextCloseAngle = -2;

  for (let i = 0; i < replacement.length; i++) {
    if ((i & 0x3f) === 0) {
      chargeQueryWork(ctx);
    }
    if (replacement[i] !== "$" || i + 1 >= replacement.length) continue;
    chargeQueryWork(ctx);
    const next = replacement[i + 1];
    let substitution: string | null = null;
    let advance = 1;

    if (next === "$") {
      substitution = "$";
    } else if (next === "&") {
      substitution = matched;
    } else if (next === "`") {
      substitution = input.slice(0, matchIndex);
    } else if (next === "'") {
      substitution = input.slice(matchIndex + matched.length);
    } else if (next >= "0" && next <= "9") {
      const twoDigit =
        i + 2 < replacement.length &&
        replacement[i + 2] >= "0" &&
        replacement[i + 2] <= "9"
          ? Number(replacement.slice(i + 1, i + 3))
          : -1;
      const oneDigit = Number(next);
      if (twoDigit >= 1 && twoDigit < match.length) {
        substitution = match[twoDigit] ?? "";
        advance = 2;
      } else if (oneDigit >= 1 && oneDigit < match.length) {
        substitution = match[oneDigit] ?? "";
      }
    } else if (next === "<" && match.groups) {
      if (
        nextCloseAngle !== -1 &&
        nextCloseAngle <= i + 1 &&
        i + 2 < closeAngleCutoff.noCloseFrom
      ) {
        nextCloseAngle = findCloseAngleBudgeted(
          replacement,
          i + 2,
          closeAngleCutoff.noCloseFrom,
          ctx,
        );
        if (nextCloseAngle === -1) {
          closeAngleCutoff.noCloseFrom = i + 2;
        }
      }
      if (nextCloseAngle > i + 2) {
        const groupName = replacement.slice(i + 2, nextCloseAngle);
        substitution = Object.hasOwn(match.groups, groupName)
          ? (match.groups[groupName] ?? "")
          : "";
        advance = nextCloseAngle - i;
      }
    }

    if (substitution !== null) {
      if (i > literalStart) {
        output.append(replacement.slice(literalStart, i));
      }
      output.append(substitution);
      i += advance;
      literalStart = i + 1;
    }
  }
  if (literalStart < replacement.length) {
    output.append(replacement.slice(literalStart));
  }
}

function boundedRegexReplace(
  input: string,
  regex: UserRegex,
  replacement: string,
  global: boolean,
  maxBytes: number,
  ctx: EvalContext,
): string {
  const output = new BoundedStringBuilder(
    maxBytes,
    "query string",
    () =>
      new ExecutionLimitError(
        `query string size limit exceeded (${maxBytes} bytes)`,
        "string_length",
      ),
  );
  let cursor = 0;
  const closeAngleCutoff = { noCloseFrom: replacement.length };
  for (const match of regex.matchAll(input)) {
    chargeQueryWork(ctx);
    const matchIndex = match.index ?? 0;
    if (matchIndex > cursor) {
      output.append(input.slice(cursor, matchIndex));
    }
    appendJsReplacement(
      output,
      replacement,
      input,
      match,
      matchIndex,
      ctx,
      closeAngleCutoff,
    );
    cursor = matchIndex + match[0].length;
    if (!global) break;
  }
  if (cursor < input.length) {
    output.append(input.slice(cursor));
  }
  return output.build();
}

/**
 * Handle string builtins that need evaluate function for arguments.
 * Returns null if the builtin name is not a string builtin handled here.
 */
export function evalStringBuiltin(
  value: QueryValue,
  name: string,
  args: AstNode[],
  ctx: EvalContext,
  evaluate: EvalFn,
): QueryValue[] | null {
  switch (name) {
    case "join": {
      if (!Array.isArray(value)) return [null];
      const seps = args.length > 0 ? evaluate(value, args[0], ctx) : [""];
      // jq: null values become empty strings, others get stringified
      // Also check for arrays/objects which should error
      for (const x of value) {
        if (Array.isArray(x) || (x !== null && typeof x === "object")) {
          throw new Error("cannot join: contains arrays or objects");
        }
      }
      // Handle generator args - each separator produces its own output
      assertResultCount(ctx, seps.length);
      return seps.map((sep) => {
        const maxBytes = stringLimit(ctx);
        const separator = coerceStringBounded(sep, maxBytes);
        let bytes = 0;
        for (let i = 0; i < value.length; i++) {
          const text =
            value[i] === null
              ? ""
              : typeof value[i] === "string"
                ? value[i]
                : String(value[i]);
          bytes += utf8ByteLength(text as string);
          if (i > 0) bytes += utf8ByteLength(separator);
          if (bytes > maxBytes) {
            throw new ExecutionLimitError(
              `query string size limit exceeded (${maxBytes} bytes)`,
              "string_length",
            );
          }
        }
        return value
          .map((item) =>
            item === null ? "" : typeof item === "string" ? item : String(item),
          )
          .join(separator);
      });
    }

    case "split": {
      if (typeof value !== "string" || args.length === 0) return [null];
      const seps = evaluate(value, args[0], ctx);
      const sep = coerceStringBounded(seps[0], stringLimit(ctx));
      assertResultCount(ctx, countLiteralSplit(value, sep, resultLimit(ctx)));
      return [value.split(sep)];
    }

    case "splits": {
      // Split string by regex, return each part as separate output
      if (typeof value !== "string" || args.length === 0) return [];
      const patterns = evaluate(value, args[0], ctx);
      const pattern = coerceStringBounded(patterns[0], stringLimit(ctx));
      try {
        const flags =
          args.length > 1
            ? coerceStringBounded(
                evaluate(value, args[1], ctx)[0],
                stringLimit(ctx),
              )
            : "g";
        // Ensure global flag is set for split
        const regex = createUserRegex(
          pattern,
          flags.includes("g") ? flags : `${flags}g`,
        );
        let count = 1;
        for (const match of regex.matchAll(value)) {
          count += Math.max(1, match.length);
          assertResultCount(ctx, count);
        }
        const split = regex.split(value);
        assertResultCount(ctx, split.length);
        return split;
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [];
      }
    }

    case "scan": {
      // Find all regex matches in string
      if (typeof value !== "string" || args.length === 0) return [];
      const patterns = evaluate(value, args[0], ctx);
      const pattern = coerceStringBounded(patterns[0], stringLimit(ctx));
      try {
        const flags =
          args.length > 1
            ? coerceStringBounded(
                evaluate(value, args[1], ctx)[0],
                stringLimit(ctx),
              )
            : "";
        // Ensure global flag is set for matchAll
        const regex = createUserRegex(
          pattern,
          flags.includes("g") ? flags : `${flags}g`,
        );
        const results: QueryValue[] = [];
        for (const m of regex.matchAll(value)) {
          assertResultCount(ctx, results.length + 1);
          if (m.length > 1) {
            // Has capture groups - return array of captured groups (excluding full match)
            assertResultCount(ctx, m.length - 1);
            results.push(m.slice(1));
          } else {
            // No capture groups - return full match string
            results.push(m[0]);
          }
        }
        return results;
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [];
      }
    }

    case "test": {
      if (typeof value !== "string" || args.length === 0) return [false];
      const patterns = evaluate(value, args[0], ctx);
      const pattern = coerceStringBounded(patterns[0], stringLimit(ctx));
      try {
        const flags =
          args.length > 1
            ? coerceStringBounded(
                evaluate(value, args[1], ctx)[0],
                stringLimit(ctx),
              )
            : "";
        return [createUserRegex(pattern, flags).test(value)];
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [false];
      }
    }

    case "match": {
      if (typeof value !== "string" || args.length === 0) return [null];
      const patterns = evaluate(value, args[0], ctx);
      const pattern = coerceStringBounded(patterns[0], stringLimit(ctx));
      try {
        const flags =
          args.length > 1
            ? coerceStringBounded(
                evaluate(value, args[1], ctx)[0],
                stringLimit(ctx),
              )
            : "";
        const re = createUserRegex(pattern, `${flags}d`);
        const m = re.exec(value);
        if (!m) return [];
        const indices = (
          m as RegExpExecArray & { indices?: [number, number][] }
        ).indices;
        return [
          nullPrototype({
            offset: m.index,
            length: m[0].length,
            string: m[0],
            captures: m.slice(1).map((c, i) => {
              const captureIndices = indices?.[i + 1];
              return nullPrototype({
                offset: captureIndices?.[0] ?? null,
                length: c?.length ?? 0,
                string: c ?? "",
                name: null,
              });
            }),
          }),
        ];
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [null];
      }
    }

    case "capture": {
      if (typeof value !== "string" || args.length === 0) return [null];
      const patterns = evaluate(value, args[0], ctx);
      const pattern = coerceStringBounded(patterns[0], stringLimit(ctx));
      try {
        const flags =
          args.length > 1
            ? coerceStringBounded(
                evaluate(value, args[1], ctx)[0],
                stringLimit(ctx),
              )
            : "";
        const re = createUserRegex(pattern, flags);
        const m = re.match(value);
        if (!m || !m.groups) return [Object.create(null)];
        const safeGroups: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(m.groups)) {
          if (isSafeKey(k)) {
            safeSet(safeGroups, k, v ?? null);
          }
        }
        return [safeGroups];
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [null];
      }
    }

    case "sub": {
      if (typeof value !== "string" || args.length < 2) return [null];
      const patterns = evaluate(value, args[0], ctx);
      const replacements = evaluate(value, args[1], ctx);
      const maxBytes = stringLimit(ctx);
      const pattern = coerceStringBounded(patterns[0], maxBytes);
      const replacement = coerceStringBounded(replacements[0], maxBytes);
      try {
        const flags =
          args.length > 2
            ? coerceStringBounded(evaluate(value, args[2], ctx)[0], maxBytes)
            : "";
        const scanFlags = flags.includes("g") ? flags : `${flags}g`;
        const regex = createUserRegex(pattern, scanFlags);
        return [
          boundedRegexReplace(value, regex, replacement, false, maxBytes, ctx),
        ];
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [value];
      }
    }

    case "gsub": {
      if (typeof value !== "string" || args.length < 2) return [null];
      const patterns = evaluate(value, args[0], ctx);
      const replacements = evaluate(value, args[1], ctx);
      const maxBytes = stringLimit(ctx);
      const pattern = coerceStringBounded(patterns[0], maxBytes);
      const replacement = coerceStringBounded(replacements[0], maxBytes);
      try {
        const flags =
          args.length > 2
            ? coerceStringBounded(evaluate(value, args[2], ctx)[0], maxBytes)
            : "g";
        const effectiveFlags = flags.includes("g") ? flags : `${flags}g`;
        const regex = createUserRegex(pattern, effectiveFlags);
        return [
          boundedRegexReplace(value, regex, replacement, true, maxBytes, ctx),
        ];
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [value];
      }
    }

    case "ascii_downcase":
      if (typeof value === "string") {
        return [
          value.replace(/[A-Z]/g, (c) =>
            String.fromCharCode(c.charCodeAt(0) + 32),
          ),
        ];
      }
      return [null];

    case "ascii_upcase":
      if (typeof value === "string") {
        return [
          value.replace(/[a-z]/g, (c) =>
            String.fromCharCode(c.charCodeAt(0) - 32),
          ),
        ];
      }
      return [null];

    case "ltrimstr": {
      if (typeof value !== "string" || args.length === 0) return [value];
      const prefixes = evaluate(value, args[0], ctx);
      const prefix = coerceStringBounded(prefixes[0], stringLimit(ctx));
      return [value.startsWith(prefix) ? value.slice(prefix.length) : value];
    }

    case "rtrimstr": {
      if (typeof value !== "string" || args.length === 0) return [value];
      const suffixes = evaluate(value, args[0], ctx);
      const suffix = coerceStringBounded(suffixes[0], stringLimit(ctx));
      // Handle empty suffix case (slice(0, -0) = slice(0, 0) = "")
      if (suffix === "") return [value];
      return [value.endsWith(suffix) ? value.slice(0, -suffix.length) : value];
    }

    case "trimstr": {
      if (typeof value !== "string" || args.length === 0) return [value];
      const strs = evaluate(value, args[0], ctx);
      const str = coerceStringBounded(strs[0], stringLimit(ctx));
      if (str === "") return [value];
      let result = value;
      if (result.startsWith(str)) result = result.slice(str.length);
      if (result.endsWith(str)) result = result.slice(0, -str.length);
      return [result];
    }

    case "trim":
      if (typeof value === "string") return [value.trim()];
      throw new Error("trim input must be a string");

    case "ltrim":
      if (typeof value === "string") return [value.trimStart()];
      throw new Error("trim input must be a string");

    case "rtrim":
      if (typeof value === "string") return [value.trimEnd()];
      throw new Error("trim input must be a string");

    case "startswith": {
      if (typeof value !== "string" || args.length === 0) return [false];
      const prefixes = evaluate(value, args[0], ctx);
      return [
        value.startsWith(coerceStringBounded(prefixes[0], stringLimit(ctx))),
      ];
    }

    case "endswith": {
      if (typeof value !== "string" || args.length === 0) return [false];
      const suffixes = evaluate(value, args[0], ctx);
      return [
        value.endsWith(coerceStringBounded(suffixes[0], stringLimit(ctx))),
      ];
    }

    case "ascii":
      if (typeof value === "string" && value.length > 0) {
        return [value.charCodeAt(0)];
      }
      return [null];

    case "explode":
      if (typeof value === "string") {
        let count = 0;
        for (const _codePoint of value) {
          count++;
          assertResultCount(ctx, count);
        }
        return [Array.from(value).map((c) => c.codePointAt(0))];
      }
      return [null];

    case "implode":
      if (!Array.isArray(value)) {
        throw new Error("implode input must be an array");
      }
      {
        // jq: Invalid code points get replaced with Unicode replacement character (0xFFFD)
        const REPLACEMENT_CHAR = 0xfffd;
        const maxBytes = stringLimit(ctx);
        const builder = new BoundedStringBuilder(
          maxBytes,
          "query implode",
          () =>
            new ExecutionLimitError(
              `query string size limit exceeded (${maxBytes} bytes)`,
              "string_length",
            ),
        );
        for (const cp of value as QueryValue[]) {
          chargeQueryWork(ctx);
          // Check for non-numeric values
          if (typeof cp === "string") {
            throw new Error(
              `string (${formatValueForError(cp)}) can't be imploded, unicode codepoint needs to be numeric`,
            );
          }
          if (typeof cp !== "number" || Number.isNaN(cp)) {
            throw new Error(
              `number (null) can't be imploded, unicode codepoint needs to be numeric`,
            );
          }
          // Truncate to integer
          const code = Math.trunc(cp);
          // Check for valid Unicode code point
          // Valid range: 0 to 0x10FFFF, excluding surrogate pairs (0xD800-0xDFFF)
          if (
            code < 0 ||
            code > 0x10ffff ||
            (code >= 0xd800 && code <= 0xdfff)
          ) {
            builder.append(String.fromCodePoint(REPLACEMENT_CHAR));
          } else {
            builder.append(String.fromCodePoint(code));
          }
        }
        return [builder.build()];
      }

    default:
      return null;
  }
}
