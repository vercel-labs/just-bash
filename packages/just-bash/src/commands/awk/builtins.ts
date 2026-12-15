/**
 * AWK Built-in Functions
 *
 * Implementation of AWK built-in functions for the AST-based interpreter.
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { utf8ByteLength } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { createUserRegex, type UserRegex } from "../../regex/index.js";
import type { AwkExpr } from "./ast.js";
import type { AwkRuntimeContext } from "./interpreter/context.js";
import {
  clearFieldNumber,
  ensureFieldCount,
  markStrnumField,
  rebuildLine,
  splitFields,
} from "./interpreter/fields.js";
import { isAwkNumericString, toNumber } from "./interpreter/type-coercion.js";
import type { AwkValue } from "./interpreter/types.js";
import {
  bumpArgvIndexVersion,
  bumpArgvVersion,
  chargedSizeOfArray,
  getArrayStore,
  initialSizeOfArray,
  isArrayTyped,
  isBuiltinScalarName,
  isIgnoreCaseEnabled,
  isScalarVariable,
  isStrnumArrayKey,
  LOCAL_ARRAY_PREFIX,
  markArrayTyped,
  replaceArrayValues,
  resolveArrayName,
  setSpecialStoreSize,
  setStrnumArrayKeys,
  setVariable,
} from "./interpreter/variables.js";

/**
 * Interface for evaluating expressions (passed from interpreter)
 */
export interface AwkEvaluator {
  evalExpr: (expr: AwkExpr) => Promise<AwkValue>;
}

export type AwkBuiltinFn = (
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
) => AwkValue | Promise<AwkValue>;

// Helper functions for type conversion
function toAwkString(val: AwkValue): string {
  if (typeof val === "string") return val;
  if (Number.isInteger(val)) return String(val);
  return String(val);
}

const DEFAULT_AWK_STRING_LIMIT = 10 * 1024 * 1024;

function createAwkStringBuilder(maxBytes: number): BoundedStringBuilder {
  return new BoundedStringBuilder(
    maxBytes,
    "awk string",
    () =>
      new ExecutionLimitError(
        `string size limit exceeded (${maxBytes} bytes)`,
        "string_length",
      ),
  );
}

function awkStringLimit(ctx: AwkRuntimeContext): number {
  return ctx.maxOutputSize > 0 ? ctx.maxOutputSize : DEFAULT_AWK_STRING_LIMIT;
}

function boundedRegexReplace(
  target: string,
  regex: UserRegex,
  shouldReplace: (matchNumber: number) => boolean,
  replacer: (match: RegExpMatchArray) => string,
  maxBytes: number,
): { value: string; replacements: number } {
  const output = createAwkStringBuilder(maxBytes);
  let cursor = 0;
  let matchNumber = 0;
  let replacements = 0;
  for (const match of regex.matchAll(target)) {
    const index = match.index ?? 0;
    matchNumber++;
    output.append(target.slice(cursor, index));
    if (shouldReplace(matchNumber)) {
      output.append(replacer(match));
      replacements++;
    } else {
      output.append(match[0]);
    }
    cursor = index + match[0].length;
  }
  output.append(target.slice(cursor));
  return { value: output.build(), replacements };
}

/**
 * Extract a regex pattern from an AWK expression argument.
 * Handles both regex literals and string expressions.
 */
async function extractPatternArg(
  arg: AwkExpr,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (arg.type === "regex") {
    return arg.pattern;
  }
  let pattern = toAwkString(await evaluator.evalExpr(arg));
  if (pattern.startsWith("/") && pattern.endsWith("/")) {
    pattern = pattern.slice(1, -1);
  }
  return pattern;
}

/**
 * Resolve a target variable name from a sub/gsub third argument.
 * Returns the variable name (e.g., "myvar", "$0", "$1").
 */
async function resolveTargetName(
  targetExpr: AwkExpr | undefined,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (!targetExpr) return "$0";
  if (targetExpr.type === "variable") {
    return targetExpr.name;
  }
  if (targetExpr.type === "field") {
    const idx = Math.floor(
      toNumber(await evaluator.evalExpr(targetExpr.index)),
    );
    return `$${idx}`;
  }
  return "$0";
}

/**
 * Get the current value of a target variable.
 */
function getTargetValue(targetName: string, ctx: AwkRuntimeContext): string {
  if (targetName === "$0") {
    return ctx.line;
  }
  if (targetName.startsWith("$")) {
    const idx = Number(targetName.slice(1)) - 1;
    return ctx.fields[idx] || "";
  }
  return toAwkString(ctx.vars[targetName] ?? "");
}

/**
 * Validate a sub/gsub field target's index without writing anything:
 * a huge $(1e21) must still hit the field-count limit instead of
 * silently wrapping onto $1 (or being ignored). $0 and plain variables
 * need no validation.
 */
function validateFieldTarget(targetName: string, ctx: AwkRuntimeContext): void {
  if (targetName.startsWith("$") && targetName !== "$0") {
    ensureFieldCount(ctx, Number(targetName.slice(1)));
  }
}

/**
 * Apply a new value to a target variable, updating $0 and fields as needed.
 * A sub/gsub result is a plain string, never a numeric string. Callers
 * skip this entirely when no replacement was made, so the value keeps
 * both its type and its numeric-string provenance in that case.
 */
function applyTargetValue(
  targetName: string,
  newValue: string,
  ctx: AwkRuntimeContext,
): void {
  if (targetName === "$0") {
    ctx.line = newValue;
    ctx.lineIsStrnum = false;
    ctx.fields = splitFields(ctx, newValue);
    ctx.NF = ctx.fields.length;
  } else if (targetName.startsWith("$")) {
    const idx = Number(targetName.slice(1)) - 1;
    ensureFieldCount(ctx, idx + 1);
    ctx.fields[idx] = newValue;
    // A sub/gsub result is a plain string, so the field stops being a
    // numeric string (rebuildLine clears $0's own flag) — and stops
    // being a number, if it was one.
    markStrnumField(ctx, idx + 1, false);
    clearFieldNumber(ctx, idx + 1);
    ctx.NF = ctx.fields.length;
    rebuildLine(ctx);
  } else {
    ctx.vars[targetName] = newValue;
    ctx.strnumVars?.delete(targetName);
  }
}

// ─── String Functions ───────────────────────────────────────────

async function awkLength(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) {
    return ctx.line.length;
  }
  const str = toAwkString(await evaluator.evalExpr(args[0]));
  return str.length;
}

async function awkSubstr(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (args.length < 2) return "";
  const str = toAwkString(await evaluator.evalExpr(args[0]));
  const start = Math.floor(toNumber(await evaluator.evalExpr(args[1]))) - 1;

  if (args.length >= 3) {
    const len = Math.floor(toNumber(await evaluator.evalExpr(args[2])));
    return str.substr(Math.max(0, start), len);
  }
  return str.substr(Math.max(0, start));
}

async function awkIndex(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length < 2) return 0;
  const str = toAwkString(await evaluator.evalExpr(args[0]));
  const target = toAwkString(await evaluator.evalExpr(args[1]));
  const idx = str.indexOf(target);
  return idx === -1 ? 0 : idx + 1;
}

async function awkSplit(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length < 2) return 0;
  const str = toAwkString(await evaluator.evalExpr(args[0]));

  const arrayExpr = args[1];
  if (arrayExpr.type !== "variable") {
    return 0;
  }
  const arrayName = arrayExpr.name;

  // The separator: a single space means the default whitespace split,
  // whether it came from FS or an explicit third argument. Only that
  // path drops leading/trailing whitespace; an explicit regex or
  // string separator keeps its empty fields ("a," splits to ["a", ""]).
  let sep: string | UserRegex = ctx.FS;
  let isDefaultWhitespace = false;
  if (args.length >= 3) {
    const sepExpr = args[2];
    // Check if the separator is a regex literal
    if (sepExpr.type === "regex") {
      sep = createUserRegex(sepExpr.pattern);
    } else {
      const sepVal = toAwkString(await evaluator.evalExpr(sepExpr));
      if (sepVal === " ") {
        sep = createUserRegex("\\s+");
        isDefaultWhitespace = true;
      } else {
        sep = sepVal;
      }
    }
  } else if (ctx.FS === " ") {
    sep = createUserRegex("\\s+");
    isDefaultWhitespace = true;
  }

  // A scalar target is rejected, not silently converted into an
  // array: gawk fatals on split() into a scalar variable or a
  // scalar-only parameter, and a separator with side effects may
  // have assigned the scalar only just now, so the check runs after
  // every argument was evaluated (review 6010326757).
  if (isScalarVariable(ctx, arrayName)) {
    throw new Error("split: second argument is not an array");
  }

  // Resolve aliases and the ARGV/ENVIRON stores, like element access
  // does: splitting into a function parameter, ARGV, or ENVIRON must
  // write the real array, not a shadow under the name as written.
  const resolvedArrayName = resolveArrayName(ctx, arrayName);
  const store = getArrayStore(ctx, arrayName, resolvedArrayName);
  // Only the charged part of the array being replaced frees room: the
  // prepopulated ARGV/ENVIRON contents are exempt from the allowance.
  const previousCharged = chargedSizeOfArray(ctx, arrayName, resolvedArrayName);
  // Validate the initial count before splitting anything: the running
  // total must at least cover the charged part of the array being
  // replaced. A stale or under-counted total would otherwise overstate
  // the room available and let the split exceed the element limit.
  if (
    !Number.isFinite(ctx.arrayElementCount) ||
    ctx.arrayElementCount < previousCharged
  ) {
    throw new ExecutionLimitError(
      `array element limit exceeded (${ctx.maxArrayElements})`,
      "array_elements",
    );
  }
  // Clamp the room to zero or more. When the other arrays already fill
  // (or exceed) the limit, `available` goes negative, and a negative
  // limit means "unbounded" to both split implementations below:
  // String.split converts it with ToUint32, and UserRegex.split falls
  // back to maxResults for a negative limit. Either way the split
  // would do unbounded work on the input before the length check
  // below could reject it, so the bound must hold before splitting.
  // The baseline counts too: a split into ARGV/ENVIRON fits wholly in
  // the store's exempt slots when its parts fit the prepopulated size,
  // even when other arrays fill the allowance.
  const baseline = initialSizeOfArray(ctx, arrayName, resolvedArrayName);
  const available = Math.max(
    0,
    ctx.maxArrayElements - ctx.arrayElementCount + previousCharged + baseline,
  );
  // Splitting an empty string yields no fields in gawk, for any
  // separator — and the default whitespace split drops leading and
  // trailing whitespace, so a whitespace-only string yields none
  // either (review 6011335623). An explicit regex or string separator
  // keeps its empty fields ("a," splits to ["a", ""]).
  const splitInput = isDefaultWhitespace ? str.trim() : str;
  const parts =
    splitInput === ""
      ? []
      : typeof sep === "string"
        ? str.split(sep, available + 1)
        : sep.split(splitInput, available + 1);
  if (parts.length > available) {
    throw new ExecutionLimitError(
      `array element limit exceeded (${ctx.maxArrayElements})`,
      "array_elements",
    );
  }

  // Replace the resolved store in place (a new null-prototype record
  // for a program array that does not exist yet), then adjust the
  // count by the charged-size change: the new parts count only past
  // the prepopulated size, like any other write into ARGV/ENVIRON.
  const target: Record<string, AwkValue> = store ?? Object.create(null);
  if (store === undefined) {
    ctx.arrays[resolvedArrayName] = target;
  }
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  for (let i = 0; i < parts.length; i++) {
    target[String(i + 1)] = parts[i];
  }
  const newCharged = Math.max(0, parts.length - baseline);
  ctx.arrayElementCount = Math.max(
    0,
    ctx.arrayElementCount - previousCharged + newCharged,
  );
  // The target store is rebuilt with the parts, so its live size and
  // strnum keys are rebuilt too: split fields are numeric strings
  // when they look numeric, as in gawk.
  if (target === ctx.ARGV || target === ctx.ENVIRON) {
    setSpecialStoreSize(ctx, target, parts.length);
  }
  // split() replaces the whole store, so its index set may have
  // changed even when the part count matches the old size.
  if (target === ctx.ARGV) {
    bumpArgvVersion(ctx);
    bumpArgvIndexVersion(ctx);
  }
  // Splitting into a name uses it as an array even when the result is
  // empty (split("", a) creates an empty array in gawk), so record
  // the type here: without it, a later scalar assignment to the name
  // would silently succeed once the store was emptied or deleted
  // (review 6011335623).
  markArrayTyped(ctx, resolvedArrayName);
  const strnumKeys = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    if (isAwkNumericString(parts[i])) strnumKeys.add(String(i + 1));
  }
  setStrnumArrayKeys(ctx, resolvedArrayName, strnumKeys);

  return parts.length;
}

/**
 * Compare two strings the way gawk does: by code point, which is the
 * same order as UTF-8 bytes — not by UTF-16 code unit, so a
 * supplementary character (emoji U+1F600) sorts after a BMP character
 * with a lower code point (full-width Ａ U+FF21).
 *
 * Besides the order, each comparator reports `scanned`: the length
 * of the common prefix it actually walked — UTF-16 code units for
 * the code-point comparator, UTF-8 bytes for the IGNORECASE byte
 * comparator (see compareIgnoreCaseBytes) — so the asort work
 * budget charges a comparison for the characters it compared, not
 * for the whole shorter string when the first characters already
 * differ (review 6010326757).
 */
function compareCodePoints(
  a: string,
  b: string,
): { result: number; scanned: number } {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i) ?? 0;
    const cb = b.codePointAt(j) ?? 0;
    if (ca !== cb) return { result: ca < cb ? -1 : 1, scanned: Math.min(i, j) };
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return { result: 1, scanned: Math.min(i, j) };
  if (j < b.length) return { result: -1, scanned: Math.min(i, j) };
  return { result: 0, scanned: Math.min(i, j) };
}

/**
 * AWK string comparison: code-point order, or with IGNORECASE set,
 * case-folded first with ties broken by the case-sensitive order, as
 * gawk does (b,A,a,B -> A a B b).
 *
 * gawk's case-insensitive comparison folds each byte with tolower()
 * applied to the signed char value, so a byte >= 0x80 sorts before
 * every ASCII byte (É before z, Ä before É) instead of after it the
 * way Unicode lowercasing would order it. The folded comparison
 * therefore walks the UTF-8 bytes with that signed-byte folding —
 * it never lowercases the whole strings.
 */
function compareAwkStrings(
  a: string,
  b: string,
  ignoreCase: boolean,
): { result: number; scanned: number } {
  if (!ignoreCase) return compareCodePoints(a, b);
  const folded = compareIgnoreCaseBytes(a, b);
  if (folded.result !== 0) return folded;
  // Tie after folding: the case-sensitive comparison decides, and
  // its scan is charged on top of the folded scan — both walks ran.
  const plain = compareCodePoints(a, b);
  return { result: plain.result, scanned: folded.scanned + plain.scanned };
}

/**
 * Fold one UTF-8 byte the way gawk's IGNORECASE comparison does:
 * ASCII upper case folds to lower case; a byte >= 0x80 is read as a
 * signed char (0x80 -> -128 sorts first) and is not folded, matching
 * glibc tolower() on negative char values.
 */
function foldIgnoreCaseByte(byte: number): number {
  if (byte >= 65 && byte <= 90) return byte + 32;
  if (byte >= 128) return byte - 256;
  return byte;
}

/** UTF-8 bytes of one code point, written into `out` (no allocation). */
function utf8BytesOf(codePoint: number, out: number[]): number {
  if (codePoint < 0x80) {
    out[0] = codePoint;
    return 1;
  }
  if (codePoint < 0x800) {
    out[0] = 0xc0 | (codePoint >> 6);
    out[1] = 0x80 | (codePoint & 0x3f);
    return 2;
  }
  if (codePoint < 0x10000) {
    out[0] = 0xe0 | (codePoint >> 12);
    out[1] = 0x80 | ((codePoint >> 6) & 0x3f);
    out[2] = 0x80 | (codePoint & 0x3f);
    return 3;
  }
  out[0] = 0xf0 | (codePoint >> 18);
  out[1] = 0x80 | ((codePoint >> 12) & 0x3f);
  out[2] = 0x80 | ((codePoint >> 6) & 0x3f);
  out[3] = 0x80 | (codePoint & 0x3f);
  return 4;
}

/**
 * Compare two strings by their UTF-8 bytes with the IGNORECASE
 * signed-byte folding. One code point's UTF-8 form cannot be a strict
 * prefix of another's (the lead byte fixes the length), so comparing
 * code point by code point is the same as comparing the byte streams.
 * `scanned` is the number of UTF-8 bytes in the common prefix — not
 * the UTF-16 code-unit index, which undercharges the work budget for
 * non-ASCII text (one É is two bytes but one code unit, so the old
 * count charged half the bytes actually walked — review 6011013916).
 */
function compareIgnoreCaseBytes(
  a: string,
  b: string,
): { result: number; scanned: number } {
  let i = 0;
  let j = 0;
  // UTF-8 byte offsets of the code points at i and j: the charge is
  // for bytes walked, so these advance by each code point's byte
  // length while i and j advance by UTF-16 code units.
  let byteI = 0;
  let byteJ = 0;
  const aBytes: number[] = [0, 0, 0, 0];
  const bBytes: number[] = [0, 0, 0, 0];
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i) ?? 0;
    const cb = b.codePointAt(j) ?? 0;
    const na = utf8BytesOf(ca, aBytes);
    const nb = utf8BytesOf(cb, bBytes);
    const n = Math.min(na, nb);
    for (let k = 0; k < n; k++) {
      const fa = foldIgnoreCaseByte(aBytes[k]);
      const fb = foldIgnoreCaseByte(bBytes[k]);
      if (fa !== fb)
        return {
          result: fa < fb ? -1 : 1,
          scanned: Math.min(byteI, byteJ) + k,
        };
    }
    if (na !== nb)
      return {
        result: na < nb ? -1 : 1,
        scanned: Math.min(byteI, byteJ) + n,
      };
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
    byteI += na;
    byteJ += nb;
  }
  if (i < a.length) return { result: 1, scanned: Math.min(byteI, byteJ) };
  if (j < b.length) return { result: -1, scanned: Math.min(byteI, byteJ) };
  return { result: 0, scanned: Math.min(byteI, byteJ) };
}

function compareNumbers(a: number, b: number): number {
  // NaN is not equal to every number: gawk sorts it after all numbers
  // in the default and @val_num_* modes, ascending (the @val_str_*
  // modes compare its "-nan"/"nan" spelling instead). The descending
  // modes negate this result, so NaN comes first there — which is
  // also what gawk does (review 6011013916: the blanket "NaN sorts
  // after all numbers" does not hold for descending). NaN against
  // NaN is a tie.
  if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1;
  if (Number.isNaN(b)) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Exact decimal expansion of an integer-valued double. JavaScript's
 * String() switches to exponential notation at 1e21, and its
 * shortest round-trip digits are not the value gawk prints: gawk
 * prints the double's exact value (1234567890123456800000 becomes
 * 1234567890123456774144). The mantissa/exponent are read straight
 * from the float64 bits, so the expansion is exact.
 */
function formatIntegerExactly(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = fraction | (1n << 52n);
  const shift = exponentBits - 1075;
  const magnitude =
    shift >= 0 ? significand << BigInt(shift) : significand >> BigInt(-shift);
  return (negative ? "-" : "") + magnitude.toString();
}

/**
 * The sign bit of a double, read straight from the float64 bits.
 * C's printf (which gawk uses) spells a NaN with its sign, so
 * sqrt(-1) and inf*0 are "-nan" while inf-inf is "nan".
 */
function isNegativeDouble(value: number): boolean {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  return view.getBigUint64(0) >> 63n === 1n;
}

/**
 * Format a JS number as gawk formats it for a string comparison
 * (CONVFMT, default "%.6g"): integers keep their full decimal form
 * ("1000000000", not "1e+09"; "1e21" prints its exact decimal value,
 * not "1e+21") and non-integers use CONVFMT, with the exponent padded
 * to two digits as C's %g/%E does ("9e-05", "1.0E-04", not "9e-5").
 * Non-finite values use gawk's spellings ("+inf", "-inf", "-nan").
 * A CONVFMT the formatter rejects falls back to String(value) — except
 * a "*" width or precision, which gawk rejects outright ("not enough
 * arguments to satisfy format string"): it is thrown instead of
 * silently consuming the value as the width (review 6011335623).
 */
function formatAwkNumber(ctx: AwkRuntimeContext, value: number): string {
  if (Number.isNaN(value)) {
    return isNegativeDouble(value) ? "-nan" : "nan";
  }
  if (!Number.isFinite(value)) {
    return value < 0 ? "-inf" : "+inf";
  }
  if (Number.isInteger(value)) {
    // -0 prints as "0" in gawk, and every integer prints its exact
    // decimal value — never JavaScript's shortest round-trip form
    // (1234567890123456789 is ...768, not ...800).
    if (value === 0) return "0";
    return formatIntegerExactly(value);
  }
  const format = ctx.CONVFMT || "%.6g";
  if (/(?:^|[^%])%(?:\d+\$)?[-+ #0]*(?:\*|\.\*)/.test(format)) {
    throw new Error(`invalid CONVFMT "${format}"`);
  }
  try {
    // Pad exponents inside the formatter, before any field-width
    // padding: padding them afterwards (as the old post-replace did)
    // made "%8.1e" keys one character too wide.
    return formatPrintf(format, [value], awkStringLimit(ctx), {
      padExponents: true,
    });
  } catch {
    return String(value);
  }
}

/**
 * Upper bound on the output length of formatting one number with a
 * CONVFMT format string, for the lazy-format precharge in asort.
 * The format's own length covers literals, but a width or precision
 * can make the output far longer than the format ("%010000.1f" is 12
 * characters and formats to 10,000 — the old estimate of
 * format.length + 32 charged 1 unit before allocating 10 KiB per
 * key; review 6011013916). Each conversion spec contributes the
 * larger of its width and its precision plus room for a float's
 * integer digits (a non-integer double can carry ~309 of them, and
 * %.100f keeps 100 fraction digits). "*" widths/precisions take
 * their value from an argument, which formatAwkNumber does not
 * supply — but such a format is rejected outright before formatting
 * (see formatAwkNumber), so it never reaches the precharge either.
 */
export function estimateConvfmtOutputWidth(format: string): number {
  let bound = format.length + 32;
  let i = 0;
  while (i < format.length) {
    if (format[i] !== "%" || i + 1 >= format.length) {
      i++;
      continue;
    }
    let j = i + 1;
    if (format[j] === "%") {
      i = j + 1;
      continue;
    }
    // Positional argument: %n$ — skip the "n$" (it is not a width).
    const posStart = j;
    while (j < format.length && /\d/.test(format[j])) j++;
    if (j > posStart && format[j] === "$") j++;
    else j = posStart;
    while (j < format.length && /[-+ #0]/.test(format[j])) j++;
    let width = 0;
    if (format[j] === "*") {
      j++;
    } else {
      const start = j;
      while (j < format.length && /\d/.test(format[j])) j++;
      if (j > start) width = parseInt(format.slice(start, j), 10);
    }
    let precision = 0;
    if (format[j] === ".") {
      j++;
      if (format[j] === "*") {
        j++;
      } else {
        const start = j;
        while (j < format.length && /\d/.test(format[j])) j++;
        if (j > start) precision = parseInt(format.slice(start, j), 10);
      }
    }
    // formatPrintf caps field width and precision at 10,000
    // (100 for %f/%e/%g, throwing above), so clamp here to what can
    // actually be produced.
    bound += Math.max(Math.min(width, 10000), Math.min(precision, 10000) + 320);
    i = j + 1;
  }
  return bound;
}

/**
 * gawk asort(source [, dest [, how]]): sort an array's values and reindex
 * them 1..n. Without dest the source is sorted in place; with dest the
 * source is left unchanged and the sorted values land in dest. Passing the
 * same array as source and dest (asort(x, x)) is explicitly supported and
 * behaves like sorting in place: the values are snapshotted before the
 * destination is replaced, so the sort cannot clobber its own input.
 * Returns the number of elements. ARGV and ENVIRON are read and written
 * through their dedicated storage, the same place element access uses. The
 * default comparison is a total order matching gawk's: numeric values —
 * JS numbers and numeric strings (strnums) from input fields or split()
 * — sort first, numerically, and a numeric tie keeps input order
 * (gawk's default comparison does not fall through to a string
 * comparison: split("1.0 01 1") sorts as "1.0 01 1" in gawk 5.2.1,
 * verified against a local oracle — review 6010326757 corrected the
 * review-6009811820 claim that had added a string tie-break here),
 * and NaN sorts after every number in ascending order (the
 * descending modes reverse the comparison, so NaN comes first there,
 * as in gawk — review 6011013916). The @val_str_* modes compare
 * NaN by its "-nan"/"nan" spelling instead.
 * Plain string values follow in string
 * order, so literal "10" sorts before "9". This deliberately differs from the
 * interpreter's `<` rules for mixed types: `<` compares two
 * numeric-looking strings numerically ("10" < "9" is false there) and
 * can cycle for mixed values, so `<`-consistency cannot give a
 * deterministic sort order. An empty how string means the default
 * ordering, as in gawk. The optional how argument also accepts the
 * gawk "@val_num_asc", "@val_num_desc", "@val_str_asc" and
 * "@val_str_desc" modes; the numeric modes parse values the way AWK
 * does ("Infinity" is 0, not infinite) and break ties between
 * numerically equal values with a string comparison, as gawk does.
 * Only the @val_num_* modes break numeric ties by string value —
 * the default mode never does (review 6011013916: the earlier
 * wording read as if the tie-break applied to the default too).
 * String comparisons use gawk's ordering: code points (not UTF-16
 * code units), CONVFMT formatting for numbers, and IGNORECASE when
 * it is set.
 */
async function awkAsort(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  // Validate arity and operand types before touching either array:
  // gawk rejects these calls, and a scalar source used to be treated as
  // an empty array, silently wiping the destination. Uninitialized
  // names are not scalars, so asort of a never-assigned array still
  // returns 0, as before.
  if (args.length === 0 || args.length > 3) {
    throw new Error(
      `asort: wrong number of arguments (expected 1 to 3, got ${args.length})`,
    );
  }
  if (args[0].type !== "variable") {
    throw new Error("asort: first argument is not an array");
  }
  if (isScalarVariable(ctx, args[0].name)) {
    throw new Error("asort: first argument is not an array");
  }
  const sourceRaw = args[0].name;

  let destRaw = sourceRaw;
  if (args.length >= 2) {
    if (args[1].type !== "variable") {
      throw new Error("asort: second argument is not an array");
    }
    if (isScalarVariable(ctx, args[1].name)) {
      throw new Error("asort: second argument is not an array");
    }
    destRaw = args[1].name;
  }

  // Resolve aliases before evaluating `how`: a `how` function call can
  // take an array parameter under the same name and drop the alias this
  // call relies on when it returns.
  const resolvedSource = resolveArrayName(ctx, sourceRaw);
  const resolvedDest = resolveArrayName(ctx, destRaw);

  let how = "";
  let howSupplied = false;
  if (args.length >= 3) {
    howSupplied = true;
    how = toAwkString(await evaluator.evalExpr(args[2]));
  }
  const numericOnly = how === "@val_num_asc" || how === "@val_num_desc";
  const stringOnly = how === "@val_str_asc" || how === "@val_str_desc";
  // An empty how string is the default ordering, as in gawk.
  if (howSupplied && how !== "" && !numericOnly && !stringOnly) {
    throw new Error(`asort: unsupported how argument "${how}"`);
  }
  const descending = how.endsWith("_desc");

  // A `how` function runs arbitrary code: it may assign a scalar to a
  // previously uninitialized source (or dest) after the checks above
  // passed. Re-check before snapshotting, or the source reads as an
  // empty array and the destination is silently wiped. gawk rejects
  // the call instead ("asort: first argument is not an array").
  if (isScalarVariable(ctx, sourceRaw)) {
    throw new Error("asort: first argument is not an array");
  }
  if (args.length >= 2 && isScalarVariable(ctx, destRaw)) {
    throw new Error("asort: second argument is not an array");
  }

  // Snapshot the source only after the other arguments have been
  // evaluated: gawk passes arrays by reference, so a `how` expression
  // that modifies the source is visible to the sort.
  const sourceStore = getArrayStore(ctx, sourceRaw, resolvedSource);
  const values: AwkValue[] = sourceStore ? Object.values(sourceStore) : [];
  // Using the source as an array makes it one even when it is empty
  // or uninitialized: gawk rejects a later scalar assignment to it
  // ("attempt to use array `a' in a scalar context"), so record the
  // type here — the destination is marked by replaceArrayValues
  // below, but nothing marked the source (review 6011013916).
  markArrayTyped(ctx, resolvedSource);
  // Numeric-string provenance of the source elements, aligned with
  // `values` (Object.keys and Object.values share an order): input
  // fields and split() parts are strnums, string literals are not.
  const sourceIsStrnum = sourceStore
    ? Object.keys(sourceStore).map((key) =>
        isStrnumArrayKey(ctx, resolvedSource, key),
      )
    : [];

  // Convert each value once up front: the comparator runs O(n log n)
  // times, so converting inside it would redo the string/number
  // conversion on every comparison. The work is charged by the data
  // actually scanned — one unit per value plus one per KiB of its
  // string form — and the abort signal is polled whenever 1024 units
  // are pending, so a long conversion can be interrupted instead of
  // running synchronously to completion. toNumber runs only where a
  // numeric value is actually needed: the numeric modes, and numeric
  // strings in the default mode. The string-only mode and plain
  // strings in the default mode never pay for a conversion.
  //
  // A number's CONVFMT form is formatted lazily (str stays null
  // until a string comparison needs it): formatting every
  // non-integer up front would run a user-controlled CONVFMT over
  // all values — a 1 MiB CONVFMT times 1,024 elements is ~1 GiB of
  // keys — before the first work/abort check, and most of those keys
  // are never compared (only numeric ties and the string modes need
  // them). The lazy format is charged before it runs, below.
  const scope = ctx.executionScope;
  const ignoreCase = isIgnoreCaseEnabled(ctx);
  type AsortEntry = {
    value: AwkValue;
    str: string | null;
    num: number;
    isNum: boolean;
    isStrnum: boolean;
  };
  const entries: AsortEntry[] = [];
  let pendingConversionWork = 0;
  const pollConversion = (): void => {
    if (pendingConversionWork > 0) {
      scope?.consumeWork(pendingConversionWork, "asort value conversion");
      pendingConversionWork = 0;
    }
    scope?.throwIfAborted("asort value conversion");
  };
  for (let i = 0; i < values.length; i++) {
    if (pendingConversionWork >= 1024) pollConversion();
    const value = values[i];
    const isStrnum = sourceIsStrnum[i] ?? false;
    const isNum = typeof value === "number" || isStrnum;
    // Strings compare by their own spelling (already in hand);
    // numbers get their CONVFMT form only if a string comparison
    // needs it, in entryStr below.
    let str: string | null;
    let num: number;
    if (typeof value === "number") {
      str = null;
      num = value;
    } else {
      str = toAwkString(value);
      num = numericOnly || isNum ? toNumber(str) : 0;
    }
    entries.push({ value, str, num, isNum, isStrnum });
    pendingConversionWork += 1 + ((str?.length ?? 0) >> 10);
  }
  pollConversion();

  // A large array needs O(n log n) comparisons, so the comparator
  // charges work and polls the abort signal whenever 1024 units are
  // pending instead of on each comparison. A comparison costs one
  // unit plus one per KiB of the shorter string actually scanned, so
  // long common prefixes pay for the work they do; the remainder is
  // flushed after the sort. Without an execution scope (interpreter
  // used directly) only the array-element limit bounds the sort. The
  // abort check runs between comparisons: native Array.sort cannot
  // yield mid-comparison, so a single comparison over very long
  // strings still runs to completion, but it is charged for its scan.
  // The IGNORECASE comparison walks the UTF-8 bytes directly (no
  // whole-string lowercasing), so the same per-scanned-byte charge
  // covers it.
  let pendingComparisonWork = 0;
  const flushComparisonWork = (): void => {
    if (pendingComparisonWork > 0) {
      scope?.consumeWork(pendingComparisonWork, "asort comparison");
      pendingComparisonWork = 0;
    }
    scope?.throwIfAborted("asort sort");
  };
  // A number's string form, formatted on first use and cached: the
  // cost is charged before formatting, from an estimate of the output
  // width (format length plus the largest width/precision — a width
  // can make the output far longer than the format, so estimating
  // from the format length alone undercharged a hostile CONVFMT;
  // review 6011013916), and the abort signal is polled first when a
  // charge is already pending — so a hostile CONVFMT trips the work
  // budget after about one value instead of after 1,024 formatted keys.
  const entryStr = (entry: AsortEntry): string => {
    if (entry.str !== null) return entry.str;
    const estimate = estimateConvfmtOutputWidth(ctx.CONVFMT || "%.6g");
    pendingComparisonWork += 1 + (estimate >> 10);
    if (pendingComparisonWork >= 1024) flushComparisonWork();
    const formatted = formatAwkNumber(ctx, entry.value as number);
    entry.str = formatted;
    pendingComparisonWork += Math.max(0, (formatted.length - estimate) >> 10);
    return formatted;
  };
  const compare = (a: AsortEntry, b: AsortEntry): number => {
    let result: number;
    let stringCompared = false;
    let comparedLength = 0;
    if (numericOnly) {
      result = compareNumbers(a.num, b.num);
      // gawk breaks numeric ties with the string values so the ordering
      // does not depend on the underlying sort implementation.
      if (result === 0) {
        const aStr = entryStr(a);
        const bStr = entryStr(b);
        const compared = compareAwkStrings(aStr, bStr, ignoreCase);
        result = compared.result;
        stringCompared = true;
        comparedLength = compared.scanned;
      }
    } else if (stringOnly) {
      const aStr = entryStr(a);
      const bStr = entryStr(b);
      const compared = compareAwkStrings(aStr, bStr, ignoreCase);
      result = compared.result;
      stringCompared = true;
      comparedLength = compared.scanned;
    } else if (a.isNum !== b.isNum) {
      // Total order (gawk's default): numeric values sort before
      // string values, so a strnum "10" sorts before the string "9"
      // only when it came from input/split; a literal "10" is a
      // string and sorts before "9" lexically. The old
      // looks-like-a-number rule cycled for mixed values such as
      // "1a", 2, 10 ("1a" < "2" as strings, 2 < 10 numerically, but
      // "1a" > "10" as strings), so the sort order depended on the
      // input permutation.
      result = a.isNum ? -1 : 1;
    } else if (a.isNum) {
      result = compareNumbers(a.num, b.num);
      // A numeric tie in the default mode keeps input order: gawk's
      // default comparison does NOT fall through to a string
      // comparison when the numeric values are equal — split("1.0 01
      // 1") sorts as "1.0 01 1" in gawk 5.2.1, verified against a
      // local oracle (review 6010326757 corrected the review
      // 6009811820 claim, which had added a string tie-break here).
      // Only the @val_num_* modes break numeric ties by string
      // value (see the numericOnly branch above). Array.sort is
      // stable, so returning 0 keeps input order for ties.
    } else {
      const aStr = entryStr(a);
      const bStr = entryStr(b);
      const compared = compareAwkStrings(aStr, bStr, ignoreCase);
      result = compared.result;
      stringCompared = true;
      comparedLength = compared.scanned;
    }
    pendingComparisonWork += 1 + (stringCompared ? comparedLength >> 10 : 0);
    if (pendingComparisonWork >= 1024) flushComparisonWork();
    return descending ? -result : result;
  };
  entries.sort(compare);
  flushComparisonWork();

  // The values are already copied above, so replacing the destination is
  // safe even when dest is the source.
  replaceArrayValues(
    ctx,
    destRaw,
    entries.map((entry) => entry.value),
    resolvedDest,
  );
  // The destination's numeric-string keys follow the sorted values: a
  // strnum stays one wherever it lands.
  const destStrnumKeys = new Set<string>();
  entries.forEach((entry, index) => {
    if (entry.isStrnum) destStrnumKeys.add(String(index + 1));
  });
  setStrnumArrayKeys(ctx, resolvedDest, destStrnumKeys);
  return values.length;
}

/**
 * A no-match sub/gsub still uses its target as a scalar in gawk: an
 * uninitialized variable becomes "" (so a later asort on it is
 * rejected instead of clearing the destination), and an omitted
 * parameter becomes a scalar the same way. An existing value — a
 * number included — is left alone, as is an array target (review
 * 6011335623).
 */
function touchUninitializedSubTarget(
  ctx: AwkRuntimeContext,
  targetName: string,
  target: string,
): void {
  if (targetName.startsWith("$")) return;
  if (isBuiltinScalarName(targetName)) return;
  if (ctx.vars[targetName] !== undefined) return;
  const resolved = resolveArrayName(ctx, targetName);
  if (isArrayTyped(ctx, resolved)) return;
  const store = getArrayStore(ctx, targetName, resolved);
  if (
    store !== undefined &&
    !(
      resolved.startsWith(LOCAL_ARRAY_PREFIX) && Object.keys(store).length === 0
    )
  ) {
    return;
  }
  setVariable(ctx, targetName, target);
}

async function awkSub(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length < 2) return 0;

  const pattern = await extractPatternArg(args[0], evaluator);
  const replacement = toAwkString(await evaluator.evalExpr(args[1]));
  const targetName = await resolveTargetName(args[2], evaluator);
  const target = getTargetValue(targetName, ctx);

  try {
    const regex = createUserRegex(pattern, "g");
    const replaced = boundedRegexReplace(
      target,
      regex,
      (matchNumber) => matchNumber === 1,
      (match) =>
        createSubReplacement(replacement, match[0], awkStringLimit(ctx)),
      awkStringLimit(ctx),
    );
    // A no-match sub leaves its target untouched: writing the
    // stringified target back would convert a numeric scalar into a
    // plain string and change its subsequent sort order, as gawk does not.
    // A field target's index is still validated, so a huge $(1e21)
    // errors instead of wrapping onto $1. Validating pads the fields
    // array, and NF follows the padded length in gawk: sub(/z/,"q",$5)
    // on a one-field record leaves NF at 5 (review 6010326757).
    // An uninitialized variable target still becomes a scalar, as in
    // gawk — otherwise a later asort on it would silently clear its
    // destination instead of erroring (review 6011335623).
    if (replaced.replacements === 0) {
      validateFieldTarget(targetName, ctx);
      ctx.NF = ctx.fields.length;
      touchUninitializedSubTarget(ctx, targetName, target);
      return 0;
    }
    applyTargetValue(targetName, replaced.value, ctx);
    return replaced.replacements;
  } catch (error) {
    rethrowFatalExecutionError(error);
    return 0;
  }
}

async function awkGsub(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length < 2) return 0;

  const pattern = await extractPatternArg(args[0], evaluator);
  const replacement = toAwkString(await evaluator.evalExpr(args[1]));
  const targetName = await resolveTargetName(args[2], evaluator);
  const target = getTargetValue(targetName, ctx);

  try {
    const regex = createUserRegex(pattern, "g");
    const replaced = boundedRegexReplace(
      target,
      regex,
      () => true,
      (match) =>
        createSubReplacement(replacement, match[0], awkStringLimit(ctx)),
      awkStringLimit(ctx),
    );
    // As in sub: a no-match gsub leaves its target untouched, but a
    // field target's index is still validated — and NF follows the
    // padded fields length, as in gawk (review 6010326757). An
    // uninitialized variable target still becomes a scalar (review
    // 6011335623).
    if (replaced.replacements === 0) {
      validateFieldTarget(targetName, ctx);
      ctx.NF = ctx.fields.length;
      touchUninitializedSubTarget(ctx, targetName, target);
      return 0;
    }
    applyTargetValue(targetName, replaced.value, ctx);
    return replaced.replacements;
  } catch (error) {
    rethrowFatalExecutionError(error);
    return 0;
  }
}

function createSubReplacement(
  replacement: string,
  match: string,
  maxBytes: number,
): string {
  const result = createAwkStringBuilder(maxBytes);
  let i = 0;
  while (i < replacement.length) {
    if (replacement[i] === "\\" && i + 1 < replacement.length) {
      const next = replacement[i + 1];
      if (next === "&") {
        result.append("&");
        i += 2;
      } else if (next === "\\") {
        result.append("\\");
        i += 2;
      } else {
        result.append(replacement[i + 1]);
        i += 2;
      }
    } else if (replacement[i] === "&") {
      result.append(match);
      i++;
    } else {
      result.append(replacement[i]);
      i++;
    }
  }
  return result.build();
}

async function awkMatch(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length < 2) {
    ctx.RSTART = 0;
    ctx.RLENGTH = -1;
    return 0;
  }

  const str = toAwkString(await evaluator.evalExpr(args[0]));
  const pattern = await extractPatternArg(args[1], evaluator);

  try {
    const regex = createUserRegex(pattern);
    const match = regex.exec(str);
    if (match) {
      ctx.RSTART = match.index + 1;
      ctx.RLENGTH = match[0].length;
      return ctx.RSTART;
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
    // Invalid regex
  }

  ctx.RSTART = 0;
  ctx.RLENGTH = -1;
  return 0;
}

async function awkGensub(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (args.length < 3) return "";

  const pattern = await extractPatternArg(args[0], evaluator);
  const replacement = toAwkString(await evaluator.evalExpr(args[1]));
  const how = toAwkString(await evaluator.evalExpr(args[2]));
  const target =
    args.length >= 4
      ? toAwkString(await evaluator.evalExpr(args[3]))
      : ctx.line;

  try {
    const isGlobal = how.toLowerCase() === "g";
    const occurrenceNum = isGlobal ? 0 : parseInt(how, 10) || 1;

    if (isGlobal) {
      const regex = createUserRegex(pattern, "g");
      return boundedRegexReplace(
        target,
        regex,
        () => true,
        (match) =>
          processGensub(
            replacement,
            match[0],
            match.slice(1),
            awkStringLimit(ctx),
          ),
        awkStringLimit(ctx),
      ).value;
    } else {
      const regex = createUserRegex(pattern, "g");
      return boundedRegexReplace(
        target,
        regex,
        (matchNumber) => matchNumber === occurrenceNum,
        (match) =>
          processGensub(
            replacement,
            match[0],
            match.slice(1),
            awkStringLimit(ctx),
          ),
        awkStringLimit(ctx),
      ).value;
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
    return target;
  }
}

function processGensub(
  replacement: string,
  match: string,
  groups: string[],
  maxBytes: number,
): string {
  const result = createAwkStringBuilder(maxBytes);
  let i = 0;
  while (i < replacement.length) {
    if (replacement[i] === "\\" && i + 1 < replacement.length) {
      const next = replacement[i + 1];
      if (next === "&") {
        result.append("&");
        i += 2;
      } else if (next === "0") {
        result.append(match);
        i += 2;
      } else if (next >= "1" && next <= "9") {
        const idx = parseInt(next, 10) - 1;
        result.append(groups[idx] || "");
        i += 2;
      } else if (next === "n") {
        result.append("\n");
        i += 2;
      } else if (next === "t") {
        result.append("\t");
        i += 2;
      } else {
        result.append(next);
        i += 2;
      }
    } else if (replacement[i] === "&") {
      result.append(match);
      i++;
    } else {
      result.append(replacement[i]);
      i++;
    }
  }
  return result.build();
}

async function awkTolower(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (args.length === 0) return "";
  return toAwkString(await evaluator.evalExpr(args[0])).toLowerCase();
}

async function awkToupper(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (args.length === 0) return "";
  return toAwkString(await evaluator.evalExpr(args[0])).toUpperCase();
}

async function awkSprintf(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<string> {
  if (args.length === 0) return "";
  const format = toAwkString(await evaluator.evalExpr(args[0]));
  const values: AwkValue[] = [];
  for (let i = 1; i < args.length; i++) {
    values.push(await evaluator.evalExpr(args[i]));
  }
  return formatPrintf(format, values, awkStringLimit(ctx));
}

// ─── Math Functions ─────────────────────────────────────────────

async function awkInt(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 0;
  return Math.floor(toNumber(await evaluator.evalExpr(args[0])));
}

async function awkSqrt(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 0;
  return Math.sqrt(toNumber(await evaluator.evalExpr(args[0])));
}

async function awkSin(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 0;
  return Math.sin(toNumber(await evaluator.evalExpr(args[0])));
}

async function awkCos(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 0;
  return Math.cos(toNumber(await evaluator.evalExpr(args[0])));
}

async function awkAtan2(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  const y = args.length > 0 ? toNumber(await evaluator.evalExpr(args[0])) : 0;
  const x = args.length > 1 ? toNumber(await evaluator.evalExpr(args[1])) : 0;
  return Math.atan2(y, x);
}

async function awkLog(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 0;
  return Math.log(toNumber(await evaluator.evalExpr(args[0])));
}

async function awkExp(
  args: AwkExpr[],
  _ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  if (args.length === 0) return 1;
  return Math.exp(toNumber(await evaluator.evalExpr(args[0])));
}

function awkRand(
  _args: AwkExpr[],
  ctx: AwkRuntimeContext,
  _evaluator: AwkEvaluator,
): number {
  return ctx.random ? ctx.random() : Math.random();
}

async function awkSrand(
  args: AwkExpr[],
  ctx: AwkRuntimeContext,
  evaluator: AwkEvaluator,
): Promise<number> {
  const seed =
    args.length > 0 ? toNumber(await evaluator.evalExpr(args[0])) : Date.now();
  ctx.vars._srand_seed = seed;
  return seed;
}

// ─── Unsupported Functions ──────────────────────────────────────

function unsupported(name: string, reason: string): AwkBuiltinFn {
  return () => {
    throw new Error(`${name}() is not supported - ${reason}`);
  };
}

function unimplemented(name: string): AwkBuiltinFn {
  return () => {
    throw new Error(`function '${name}()' is not implemented`);
  };
}

// ─── Printf Formatting ──────────────────────────────────────────

const MAX_PRINTF_WIDTH = 10000;

export function formatPrintf(
  format: string,
  values: AwkValue[],
  maxBytes: number = DEFAULT_AWK_STRING_LIMIT,
  options?: { padExponents?: boolean },
): string {
  let valueIdx = 0;
  let result = "";
  let resultBytes = 0;
  let i = 0;
  const maxFieldWidth = Math.min(MAX_PRINTF_WIDTH, maxBytes);
  // Pad a single-digit exponent to two digits ("1.2e+4" -> "1.2e+04"),
  // as C's printf does. Only applied when the caller asks (CONVFMT
  // keys via formatAwkNumber): sprintf/printf keep the single-digit
  // exponent this codebase pins in its print tests — and the padding
  // must happen BEFORE field-width padding, or "%8.1e" comes out one
  // character too wide (review 6011335623).
  const padExponent = (text: string): string =>
    options?.padExponents
      ? text.replace(/([eE])([+-]?)(\d)$/, "$1$20$3")
      : text;
  const append = (value: string): void => {
    const bytes = utf8ByteLength(value);
    if (bytes > maxBytes - resultBytes) {
      throw new ExecutionLimitError(
        `formatted string size limit exceeded (${maxBytes} bytes)`,
        "string_length",
      );
    }
    result += value;
    resultBytes += bytes;
  };

  while (i < format.length) {
    if (format[i] === "%" && i + 1 < format.length) {
      let j = i + 1;
      let flags = "";
      let width = "";
      let precision = "";
      let positionalIdx: number | undefined;

      // Check for positional argument: %n$ where n is a number
      const posStart = j;
      while (j < format.length && /\d/.test(format[j])) {
        j++;
      }
      if (j > posStart && format[j] === "$") {
        // Found positional argument like %2$
        positionalIdx = parseInt(format.substring(posStart, j), 10) - 1; // Convert to 0-based
        j++; // Skip the $
      } else {
        // Not positional, reset j
        j = posStart;
      }

      // Skip length modifiers (l, ll, z, j, h, hh) - they're ignored in AWK but shouldn't break parsing
      const skipLengthMods = () => {
        if (j < format.length) {
          // Check for hh or ll first (2-char modifiers)
          if (
            j + 1 < format.length &&
            ((format[j] === "h" && format[j + 1] === "h") ||
              (format[j] === "l" && format[j + 1] === "l"))
          ) {
            j += 2;
            return;
          }
          // Check for single-char modifiers
          if (/[lzjh]/.test(format[j])) {
            j++;
          }
        }
      };

      while (j < format.length && /[-+ #0]/.test(format[j])) {
        flags += format[j++];
      }

      // Handle * for width
      if (format[j] === "*") {
        const widthVal = values[valueIdx++];
        const w = widthVal !== undefined ? Math.floor(Number(widthVal)) : 0;
        if (!Number.isFinite(w) || !Number.isSafeInteger(w)) {
          throw new ExecutionLimitError(
            `printf width limit exceeded (${maxFieldWidth} bytes)`,
            "string_length",
          );
        }
        if (w < 0) {
          flags += "-";
          width = String(-w);
        } else {
          width = String(w);
        }
        j++;
      } else {
        while (j < format.length && /\d/.test(format[j])) {
          width += format[j++];
        }
      }
      if (width && parseInt(width, 10) > maxFieldWidth) {
        throw new ExecutionLimitError(
          `printf width limit exceeded (${maxFieldWidth} bytes)`,
          "string_length",
        );
      }

      if (format[j] === ".") {
        j++;
        // Handle * for precision
        if (format[j] === "*") {
          const precVal = values[valueIdx++];
          const parsedPrecision =
            precVal !== undefined ? Math.floor(Number(precVal)) : 0;
          if (
            !Number.isFinite(parsedPrecision) ||
            !Number.isSafeInteger(parsedPrecision)
          ) {
            throw new ExecutionLimitError(
              `printf precision limit exceeded (${maxFieldWidth} bytes)`,
              "string_length",
            );
          }
          precision = parsedPrecision < 0 ? "" : String(parsedPrecision);
          j++;
        } else {
          while (j < format.length && /\d/.test(format[j])) {
            precision += format[j++];
          }
        }
        if (precision && parseInt(precision, 10) > maxFieldWidth) {
          throw new ExecutionLimitError(
            `printf precision limit exceeded (${maxFieldWidth} bytes)`,
            "string_length",
          );
        }
      }

      // Skip length modifiers before the specifier
      skipLengthMods();

      const spec = format[j];
      // Use positional index if specified, otherwise use sequential index
      const valIdx = positionalIdx !== undefined ? positionalIdx : valueIdx;
      const val = values[valIdx];

      // Prepend the C printf sign for the "+" / " " flags to a
      // formatted non-negative float (negatives already carry "-").
      // "+" wins over " " when both are present, as in C. The %d/%i
      // case builds its sign inline; %f/%e/%g share this helper
      // (gawk's %+g prints "+1.5" for 1.5, review 6010326757). This
      // also fixes CONVFMT with a signed format: formatAwkNumber
      // formats non-integers through %g, so a %+g CONVFMT now keys
      // 1.5 as "+1.5" while integers still format exactly, without
      // the flag, as gawk does.
      const signForFloat = (text: string, num: number): string => {
        // -0.0 keeps its sign in gawk: %+g prints "-0" and %+f
        // "-0.000000", never "+0". JS drops the sign when formatting
        // -0.0 (toFixed gives "0.000000"), so re-add it here; a
        // negative number's text already carries "-" (verified
        // against gawk 5.2.1).
        if (Object.is(num, -0)) return `-${text.replace(/^-/, "")}`;
        if (num < 0) return text;
        if (flags.includes("+")) return `+${text}`;
        if (flags.includes(" ")) return ` ${text}`;
        return text;
      };

      // Pad a formatted float to its field width. Unlike the integer
      // cases, the "0" flag still zero-pads when a precision is
      // present (%010.1f prints "00000001.5" in gawk, not spaces),
      // with the sign kept first ("-0000005.0"); "-" still wins over
      // "0", as in C (review 6011013916).
      const padFloatWidth = (text: string): string => {
        if (!width) return text;
        const w = parseInt(width, 10);
        if (flags.includes("-")) return text.padEnd(w);
        if (flags.includes("0")) {
          const sign =
            text[0] === "-" || text[0] === "+" || text[0] === " "
              ? text[0]
              : "";
          return sign + text.slice(sign.length).padStart(w - sign.length, "0");
        }
        return text.padStart(w);
      };

      switch (spec) {
        case "s": {
          let str = val !== undefined ? String(val) : "";
          if (precision) {
            str = str.substring(0, parseInt(precision, 10));
          }
          if (width) {
            const w = parseInt(width, 10);
            if (flags.includes("-")) {
              str = str.padEnd(w);
            } else {
              str = str.padStart(w);
            }
          }
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "d":
        case "i": {
          let num = val !== undefined ? Math.floor(Number(val)) : 0;
          if (Number.isNaN(num)) num = 0;
          const isNegative = num < 0;
          let digits = Math.abs(num).toString();

          // Precision for integers means minimum number of digits (zero-padded)
          if (precision) {
            const prec = parseInt(precision, 10);
            digits = digits.padStart(prec, "0");
          }

          // Add sign
          let sign = "";
          if (isNegative) {
            sign = "-";
          } else if (flags.includes("+")) {
            sign = "+";
          } else if (flags.includes(" ")) {
            sign = " ";
          }

          let str = sign + digits;

          if (width) {
            const w = parseInt(width, 10);
            if (flags.includes("-")) {
              str = str.padEnd(w);
            } else if (flags.includes("0") && !precision) {
              // Zero-padding only applies when no precision is specified
              str = sign + digits.padStart(w - sign.length, "0");
            } else {
              str = str.padStart(w);
            }
          }
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "f": {
          let num = val !== undefined ? Number(val) : 0;
          if (Number.isNaN(num)) num = 0;
          const prec = precision ? parseInt(precision, 10) : 6;
          if (prec > 100) {
            throw new ExecutionLimitError(
              "printf floating-point precision limit exceeded (100 digits)",
              "string_length",
            );
          }
          let str = signForFloat(num.toFixed(prec), num);
          str = padFloatWidth(str);
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "e":
        case "E": {
          let num = val !== undefined ? Number(val) : 0;
          if (Number.isNaN(num)) num = 0;
          const prec = precision ? parseInt(precision, 10) : 6;
          if (prec > 100) {
            throw new ExecutionLimitError(
              "printf floating-point precision limit exceeded (100 digits)",
              "string_length",
            );
          }
          let str = num.toExponential(prec);
          if (spec === "E") str = str.toUpperCase();
          str = padExponent(str);
          str = signForFloat(str, num);
          str = padFloatWidth(str);
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "g":
        case "G": {
          let num = val !== undefined ? Number(val) : 0;
          if (Number.isNaN(num)) num = 0;
          const prec = precision ? parseInt(precision, 10) : 6;
          if (prec > 100) {
            throw new ExecutionLimitError(
              "printf floating-point precision limit exceeded (100 digits)",
              "string_length",
            );
          }
          // C's %g rounds to `prec` significant digits FIRST, then
          // chooses fixed vs exponential form from the rounded
          // value's exponent: 0.00009999999 rounds to 0.0001
          // (exponent -4, fixed form), not 1e-04 (review 6011335623).
          const rounded = num === 0 ? 0 : Number(num.toPrecision(prec));
          const exp =
            rounded !== 0 ? Math.floor(Math.log10(Math.abs(rounded))) : 0;
          let str: string;
          if (num === 0) {
            str = "0";
          } else if (exp < -4 || exp >= prec) {
            str = rounded.toExponential(prec - 1);
            if (spec === "G") str = str.toUpperCase();
          } else {
            str = num.toPrecision(prec);
          }
          // Remove trailing zeros after decimal point, but keep at least one digit
          // Must not match standalone "0" (which has no decimal point)
          if (str.includes(".")) {
            str = str.replace(/\.?0+$/, "").replace(/\.?0+e/, "e");
          }
          if (str.includes("e")) {
            str = str.replace(/\.?0+e/, "e");
          }
          str = padExponent(str);
          str = signForFloat(str, num);
          str = padFloatWidth(str);
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "x":
        case "X": {
          let num = val !== undefined ? Math.floor(Number(val)) : 0;
          if (Number.isNaN(num)) num = 0;
          let digits = Math.abs(num).toString(16);
          if (spec === "X") digits = digits.toUpperCase();

          // Precision for hex means minimum number of digits (zero-padded)
          if (precision) {
            const prec = parseInt(precision, 10);
            digits = digits.padStart(prec, "0");
          }

          const sign = num < 0 ? "-" : "";
          let str = sign + digits;

          if (width) {
            const w = parseInt(width, 10);
            if (flags.includes("-")) {
              str = str.padEnd(w);
            } else if (flags.includes("0") && !precision) {
              str = sign + digits.padStart(w - sign.length, "0");
            } else {
              str = str.padStart(w);
            }
          }
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "o": {
          let num = val !== undefined ? Math.floor(Number(val)) : 0;
          if (Number.isNaN(num)) num = 0;
          let digits = Math.abs(num).toString(8);

          // Precision for octal means minimum number of digits (zero-padded)
          if (precision) {
            const prec = parseInt(precision, 10);
            digits = digits.padStart(prec, "0");
          }

          const sign = num < 0 ? "-" : "";
          let str = sign + digits;

          if (width) {
            const w = parseInt(width, 10);
            if (flags.includes("-")) {
              str = str.padEnd(w);
            } else if (flags.includes("0") && !precision) {
              str = sign + digits.padStart(w - sign.length, "0");
            } else {
              str = str.padStart(w);
            }
          }
          append(str);
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "c": {
          if (typeof val === "number") {
            append(String.fromCharCode(val));
          } else {
            append(String(val ?? "").charAt(0) || "");
          }
          if (positionalIdx === undefined) valueIdx++;
          break;
        }

        case "%":
          append("%");
          break;

        default:
          append(format.substring(i, j + 1));
      }
      i = j + 1;
    } else if (format[i] === "\\" && i + 1 < format.length) {
      const esc = format[i + 1];
      switch (esc) {
        case "n":
          append("\n");
          break;
        case "t":
          append("\t");
          break;
        case "r":
          append("\r");
          break;
        case "\\":
          append("\\");
          break;
        default:
          append(esc);
      }
      i += 2;
    } else {
      append(format[i++]);
    }
  }

  return result;
}

// ─── Built-in Function Registry ─────────────────────────────────

export const awkBuiltins: Map<string, AwkBuiltinFn> = new Map([
  // String functions
  ["length", awkLength],
  ["substr", awkSubstr],
  ["index", awkIndex],
  ["split", awkSplit],
  ["asort", awkAsort],
  ["sub", awkSub],
  ["gsub", awkGsub],
  ["match", awkMatch],
  ["gensub", awkGensub],
  ["tolower", awkTolower],
  ["toupper", awkToupper],
  ["sprintf", awkSprintf],

  // Math functions
  ["int", awkInt],
  ["sqrt", awkSqrt],
  ["sin", awkSin],
  ["cos", awkCos],
  ["atan2", awkAtan2],
  ["log", awkLog],
  ["exp", awkExp],
  ["rand", awkRand],
  ["srand", awkSrand],

  // Unsupported functions (security/sandboxing)
  [
    "system",
    unsupported(
      "system",
      "shell execution not allowed in sandboxed environment",
    ),
  ],
  // close() and fflush() are no-ops in our environment (no real file handles)
  // Return 0 for success to allow programs that use them to work
  ["close", () => 0],
  ["fflush", () => 0],

  // Unimplemented functions
  ["systime", unimplemented("systime")],
  ["mktime", unimplemented("mktime")],
  ["strftime", unimplemented("strftime")],
]);
