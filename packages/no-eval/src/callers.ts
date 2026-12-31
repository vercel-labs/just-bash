/**
 * Authentic stack-frame extraction and fail-closed `allowCallers` rule
 * validation/matching.
 */

import {
  capturedCallSiteMethods,
  hasUntrustedExternalPrepareStackTrace,
  withInternalPrepareMode,
} from "./callsite.js";
import {
  createNullProtoDataDescriptor,
  createSetFromArray,
  defineIndexProperty,
  EMPTY_ARGS,
  isObjectLike,
  NativeArray,
  NativeRegExp,
  type NativeRegExpLike,
  nativeArrayIsArray,
  nativeCaptureStackTrace,
  nativeDefineProperty,
  nativeError,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeReflectApply,
  nativeRegExpExec,
  nativeRegExpFlagsGet,
  nativeRegExpSourceGet,
  nativeStringEndsWith,
  nativeStringIndexOf,
  nativeStringLastIndexOf,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeStringTrim,
  readOwnOption,
  replaceBackslashes,
  type StackBoundaryFn,
  safeSetAdd,
  safeSetHas,
  splitLines,
} from "./primordials.js";
import type { NoEvalCallerAllowRule, NoEvalViolationType } from "./types.js";

/**
 * Default violation types permitted by `allowEval()` / `allowCallers` when
 * `types` is omitted. Intentionally excludes `"tamper_attempt"`,
 * `"error_prepare_stack_trace"`, `"proto_pollution"`, `"data_import"`,
 * `"builtin_module"`, and `"native_addon"`.
 */
export const DEFAULT_CODEGEN_VIOLATION_TYPES: readonly NoEvalViolationType[] =
  nativeObjectFreeze([
    "eval",
    "function_constructor",
    "async_function_constructor",
    "generator_function_constructor",
    "async_generator_function_constructor",
    "timer_string_eval",
    "shadow_realm",
    "webassembly",
  ]);

/** Canonical fixed ordering for deterministic, sort-free policy fingerprints. */
export const ALL_VIOLATION_TYPES: readonly NoEvalViolationType[] =
  nativeObjectFreeze([
    "eval",
    "function_constructor",
    "async_function_constructor",
    "generator_function_constructor",
    "async_generator_function_constructor",
    "timer_string_eval",
    "shadow_realm",
    "webassembly",
    "error_prepare_stack_trace",
    "tamper_attempt",
    "proto_pollution",
    "data_import",
    "builtin_module",
    "native_addon",
  ]);

const VALID_VIOLATION_TYPE_SET: ReadonlySet<NoEvalViolationType> =
  createSetFromArray(ALL_VIOLATION_TYPES);

export interface ResolvedCallerAllowRule {
  readonly pattern: string | NativeRegExpLike;
  readonly types: ReadonlySet<NoEvalViolationType>;
  readonly match: "caller" | "stack";
}

function stripStatefulRegExpFlags(flags: string): string {
  let out = "";
  for (let i = 0; i < flags.length; i++) {
    const ch = nativeReflectApply(nativeStringSlice, flags, [i, i + 1]);
    if (ch !== "g" && ch !== "y") {
      out += ch;
    }
  }
  return out;
}

export function cloneCallerRegExp(re: NativeRegExpLike): NativeRegExpLike {
  const source = nativeRegExpSourceGet
    ? nativeReflectApply(nativeRegExpSourceGet, re, EMPTY_ARGS)
    : re.source;
  const rawFlags = nativeRegExpFlagsGet
    ? nativeReflectApply(nativeRegExpFlagsGet, re, EMPTY_ARGS)
    : re.flags;
  return new NativeRegExp(source, stripStatefulRegExpFlags(rawFlags));
}

export function resolveCallerAllowRules(
  rules?: readonly NoEvalCallerAllowRule[],
): readonly ResolvedCallerAllowRule[] {
  if (rules === undefined) {
    return nativeObjectFreeze([]);
  }
  if (!nativeArrayIsArray(rules)) {
    throw new nativeError("no-eval: allowCallers must be an array of rules");
  }
  const out = new NativeArray<ResolvedCallerAllowRule>();
  let count = 0;
  for (let i = 0; i < rules.length; i++) {
    const rawRule = rules[i];
    if (!isObjectLike(rawRule)) {
      throw new nativeError(`no-eval: allowCallers[${i}] must be an object`);
    }
    const typedRule = rawRule as NoEvalCallerAllowRule;
    const rawPattern: unknown = readOwnOption(typedRule, "pattern");
    let pattern: string | NativeRegExpLike;
    if (typeof rawPattern === "string") {
      if (rawPattern === "") {
        throw new nativeError(
          `no-eval: allowCallers[${i}].pattern must be a non-empty string or RegExp`,
        );
      }
      pattern = replaceBackslashes(rawPattern);
    } else if (rawPattern instanceof NativeRegExp) {
      const cloned = cloneCallerRegExp(rawPattern);
      if (nativeReflectApply(nativeRegExpExec, cloned, [""]) !== null) {
        throw new nativeError(
          `no-eval: allowCallers[${i}].pattern RegExp must not match the empty string`,
        );
      }
      pattern = cloned;
    } else {
      throw new nativeError(
        `no-eval: allowCallers[${i}].pattern must be a non-empty string or RegExp`,
      );
    }

    const rawMatch: unknown = readOwnOption(typedRule, "match");
    if (
      rawMatch !== undefined &&
      rawMatch !== "caller" &&
      rawMatch !== "stack"
    ) {
      throw new nativeError(
        `no-eval: allowCallers[${i}].match must be "caller" or "stack"`,
      );
    }

    const rawTypes: unknown = readOwnOption(typedRule, "types");
    let resolvedTypes: ReadonlySet<NoEvalViolationType>;
    if (rawTypes === undefined) {
      resolvedTypes = createSetFromArray(DEFAULT_CODEGEN_VIOLATION_TYPES);
    } else {
      if (!nativeArrayIsArray(rawTypes) || rawTypes.length === 0) {
        throw new nativeError(
          `no-eval: allowCallers[${i}].types must be a non-empty array`,
        );
      }
      const set = createSetFromArray<NoEvalViolationType>([]);
      for (let j = 0; j < rawTypes.length; j++) {
        const t = rawTypes[j] as NoEvalViolationType;
        if (!safeSetHas(VALID_VIOLATION_TYPE_SET, t)) {
          throw new nativeError(
            `no-eval: allowCallers[${i}].types[${j}] is not a valid violation type`,
          );
        }
        safeSetAdd(set, t);
      }
      resolvedTypes = set;
    }

    const resolved = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      resolved,
      "pattern",
      createNullProtoDataDescriptor(pattern, false, true, false),
    );
    nativeDefineProperty(
      resolved,
      "types",
      createNullProtoDataDescriptor(resolvedTypes, false, true, false),
    );
    nativeDefineProperty(
      resolved,
      "match",
      createNullProtoDataDescriptor(rawMatch ?? "caller", false, true, false),
    );
    defineIndexProperty(
      out,
      count++,
      nativeObjectFreeze(resolved) as unknown as ResolvedCallerAllowRule,
    );
  }
  return nativeObjectFreeze(out);
}

function fingerprintCallerRule(rule: ResolvedCallerAllowRule): string {
  const patternStr =
    typeof rule.pattern === "string"
      ? `s:${rule.pattern}`
      : `r:${
          nativeRegExpSourceGet
            ? nativeReflectApply(
                nativeRegExpSourceGet,
                rule.pattern,
                EMPTY_ARGS,
              )
            : rule.pattern.source
        }/${
          nativeRegExpFlagsGet
            ? nativeReflectApply(nativeRegExpFlagsGet, rule.pattern, EMPTY_ARGS)
            : rule.pattern.flags
        }`;
  let typeMask = "";
  for (let i = 0; i < ALL_VIOLATION_TYPES.length; i++) {
    const t = ALL_VIOLATION_TYPES[i];
    if (safeSetHas(rule.types, t)) {
      if (typeMask !== "") typeMask += ",";
      typeMask += t;
    }
  }
  return `${rule.match}|${patternStr}|${typeMask}`;
}

export function fingerprintCallerRules(
  rules: readonly ResolvedCallerAllowRule[],
): readonly string[] {
  const out = new NativeArray<string>(rules.length);
  for (let i = 0; i < rules.length; i++) {
    defineIndexProperty(out, i, fingerprintCallerRule(rules[i]));
  }
  return nativeObjectFreeze(out);
}

function createCleanStackHolder(): { stack?: unknown } {
  const holder = nativeObjectCreate(null) as {
    name?: string;
    message?: string;
    stack?: unknown;
  };
  nativeDefineProperty(
    holder,
    "name",
    createNullProtoDataDescriptor("Error", true, false, true),
  );
  nativeDefineProperty(
    holder,
    "message",
    createNullProtoDataDescriptor("", true, false, true),
  );
  return holder;
}

function parseStackLines(rawStack: string, skipInternalFrames = 0): string[] {
  const lines = splitLines(rawStack);
  const out = new NativeArray<string>();
  let skipped = 0;
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = nativeReflectApply(nativeStringTrim, lines[i], EMPTY_ARGS);
    if (trimmed === "" || trimmed === "Error" || trimmed === "Error:") {
      continue;
    }
    if (
      nativeReflectApply(nativeStringStartsWith, trimmed, ["Error:"]) &&
      nativeReflectApply(nativeStringIndexOf, trimmed, ["at "]) !== 0
    ) {
      continue;
    }
    if (skipped < skipInternalFrames) {
      skipped += 1;
      continue;
    }
    defineIndexProperty(out, count++, replaceBackslashes(trimmed));
  }
  return out;
}

export function captureSafeStackString(): string | undefined {
  return withInternalPrepareMode("native", (prepareSecured) => {
    try {
      if (!prepareSecured && hasUntrustedExternalPrepareStackTrace()) {
        return undefined;
      }
      const err = new nativeError();
      nativeDefineProperty(
        err,
        "name",
        createNullProtoDataDescriptor("Error", true, false, true),
      );
      nativeDefineProperty(
        err,
        "message",
        createNullProtoDataDescriptor("", true, false, true),
      );
      return typeof err.stack === "string" ? err.stack : undefined;
    } catch {
      return undefined;
    }
  });
}

function captureExternalNativeStackLines(
  boundaryFn?: StackBoundaryFn,
  nonV8InternalSkip = 4,
): string[] {
  let usedCaptureStackTrace = false;
  const raw = withInternalPrepareMode("native", (prepareSecured) => {
    try {
      if (!prepareSecured && hasUntrustedExternalPrepareStackTrace()) {
        return "";
      }
      if (nativeCaptureStackTrace && boundaryFn) {
        usedCaptureStackTrace = true;
        const holder = createCleanStackHolder();
        nativeCaptureStackTrace(holder, boundaryFn);
        return typeof holder.stack === "string" ? holder.stack : "";
      }
      return captureSafeStackString() ?? "";
    } catch {
      return "";
    }
  });
  if (!raw) {
    return [];
  }
  if (usedCaptureStackTrace) {
    return parseStackLines(raw, 0);
  }
  // Non-V8 fallback (JSC/Bun/SpiderMonkey without Error.captureStackTrace):
  // prefer skipping past the boundary function's name when present, otherwise
  // fall back to fixed internal frame count.
  const allFrames = parseStackLines(raw, 0);
  const boundaryName =
    boundaryFn && typeof boundaryFn.name === "string" && boundaryFn.name !== ""
      ? boundaryFn.name
      : undefined;
  if (boundaryName !== undefined) {
    for (let i = 0; i < allFrames.length; i++) {
      if (
        nativeReflectApply(nativeStringIndexOf, allFrames[i], [
          boundaryName,
        ]) !== -1
      ) {
        const sliced = new NativeArray<string>();
        let outIdx = 0;
        for (let j = i + 1; j < allFrames.length; j++) {
          defineIndexProperty(sliced, outIdx++, allFrames[j]);
        }
        return sliced;
      }
    }
  }
  return parseStackLines(raw, nonV8InternalSkip);
}

export function captureImmediateCaller(
  boundaryFn?: StackBoundaryFn,
): string | undefined {
  const frames = captureExternalNativeStackLines(boundaryFn);
  return frames.length > 0 ? frames[0] : undefined;
}

function isUntrustedCallerLocation(fileName: string): boolean {
  return (
    fileName === "" ||
    fileName === "eval" ||
    fileName === "<anonymous>" ||
    nativeReflectApply(nativeStringIndexOf, fileName, ["\n"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, fileName, ["\r"]) !== -1 ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["data:"]) ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["blob:"]) ||
    nativeReflectApply(nativeStringStartsWith, fileName, ["eval "])
  );
}

function extractCallSiteLocation(site: unknown): string | undefined {
  if (!isObjectLike(site) || capturedCallSiteMethods === null) {
    return undefined;
  }
  try {
    if (
      capturedCallSiteMethods.isEval !== undefined &&
      nativeReflectApply(capturedCallSiteMethods.isEval, site, EMPTY_ARGS) ===
        true
    ) {
      return undefined;
    }
    if (capturedCallSiteMethods.getEvalOrigin !== undefined) {
      const evalOrigin = nativeReflectApply(
        capturedCallSiteMethods.getEvalOrigin,
        site,
        EMPTY_ARGS,
      );
      if (typeof evalOrigin === "string" && evalOrigin !== "") {
        return undefined;
      }
    }
    const fileName = nativeReflectApply(
      capturedCallSiteMethods.getFileName,
      site,
      EMPTY_ARGS,
    );
    if (typeof fileName !== "string" || isUntrustedCallerLocation(fileName)) {
      return undefined;
    }
    const normalizedFile = replaceBackslashes(fileName);
    let linePart = "";
    if (capturedCallSiteMethods.getLineNumber !== undefined) {
      const line = nativeReflectApply(
        capturedCallSiteMethods.getLineNumber,
        site,
        EMPTY_ARGS,
      );
      if (typeof line === "number") {
        linePart = `:${line}`;
        if (capturedCallSiteMethods.getColumnNumber !== undefined) {
          const col = nativeReflectApply(
            capturedCallSiteMethods.getColumnNumber,
            site,
            EMPTY_ARGS,
          );
          if (typeof col === "number") {
            linePart += `:${col}`;
          }
        }
      }
    }
    return `${normalizedFile}${linePart}`;
  } catch {
    return undefined;
  }
}

function extractLocationFromStackLine(line: string): string {
  if (nativeReflectApply(nativeStringEndsWith, line, [")"])) {
    const openIdx = nativeReflectApply(nativeStringLastIndexOf, line, ["("]);
    if (openIdx !== -1) {
      return nativeReflectApply(nativeStringSlice, line, [
        openIdx + 1,
        line.length - 1,
      ]);
    }
  }
  const atIdx = nativeReflectApply(nativeStringIndexOf, line, ["@"]);
  if (atIdx !== -1) {
    return nativeReflectApply(nativeStringSlice, line, [atIdx + 1]);
  }
  if (nativeReflectApply(nativeStringStartsWith, line, ["at "])) {
    return nativeReflectApply(nativeStringSlice, line, [3]);
  }
  return line;
}

export function captureAuthenticCallerLocations(
  boundaryFn?: StackBoundaryFn,
): Array<string | undefined> {
  // On V8 (where Error.captureStackTrace exists), always use structured V8
  // CallSites — never falling back to string stack parsing where `//# sourceURL=`
  // or user formatters could spoof paths.
  if (nativeCaptureStackTrace !== undefined && boundaryFn !== undefined) {
    const capture = nativeCaptureStackTrace;
    const rawStructured = withInternalPrepareMode(
      "structured",
      (prepareSecured) => {
        if (!prepareSecured) {
          return undefined;
        }
        try {
          const holder = createCleanStackHolder();
          capture(holder, boundaryFn);
          return holder.stack;
        } catch {
          return undefined;
        }
      },
    );
    if (!nativeArrayIsArray(rawStructured)) {
      return [];
    }
    const len = rawStructured.length;
    const locations = new NativeArray<string | undefined>(len);
    for (let i = 0; i < len; i++) {
      defineIndexProperty(
        locations,
        i,
        extractCallSiteLocation(rawStructured[i]),
      );
    }
    return locations;
  }

  // Non-V8 engines (e.g. JSC/Bun or SpiderMonkey without Error.captureStackTrace)
  if (hasUntrustedExternalPrepareStackTrace()) {
    return [];
  }
  const lines = captureExternalNativeStackLines(boundaryFn);
  const locations = new NativeArray<string | undefined>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const loc = extractLocationFromStackLine(lines[i]);
    defineIndexProperty(
      locations,
      i,
      isUntrustedCallerLocation(loc) ? undefined : loc,
    );
  }
  return locations;
}

function matchesCallerPattern(
  location: string,
  pattern: string | NativeRegExpLike,
): boolean {
  if (typeof pattern === "string") {
    return nativeReflectApply(nativeStringIndexOf, location, [pattern]) !== -1;
  }
  return nativeReflectApply(nativeRegExpExec, pattern, [location]) !== null;
}

export function isAllowedByCaller(
  type: NoEvalViolationType,
  rules: readonly ResolvedCallerAllowRule[],
  boundaryFn?: StackBoundaryFn,
  explicitCallerLocation?: string,
): boolean {
  if (rules.length === 0) {
    return false;
  }
  let hasCandidate = false;
  for (let i = 0; i < rules.length; i++) {
    if (safeSetHas(rules[i].types, type)) {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) {
    return false;
  }
  const normalizedExplicit =
    typeof explicitCallerLocation === "string" &&
    !isUntrustedCallerLocation(explicitCallerLocation)
      ? replaceBackslashes(explicitCallerLocation)
      : undefined;
  const locations = captureAuthenticCallerLocations(boundaryFn);
  const immediateCaller =
    normalizedExplicit !== undefined
      ? normalizedExplicit
      : locations.length > 0
        ? locations[0]
        : undefined;
  if (immediateCaller === undefined && locations.length === 0) {
    return false;
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!safeSetHas(rule.types, type)) continue;
    if (rule.match === "caller") {
      if (
        immediateCaller !== undefined &&
        matchesCallerPattern(immediateCaller, rule.pattern)
      ) {
        return true;
      }
    } else {
      if (
        normalizedExplicit !== undefined &&
        matchesCallerPattern(normalizedExplicit, rule.pattern)
      ) {
        return true;
      }
      for (let j = 0; j < locations.length; j++) {
        const frameLoc = locations[j];
        if (
          frameLoc !== undefined &&
          matchesCallerPattern(frameLoc, rule.pattern)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}
