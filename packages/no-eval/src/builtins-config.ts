/**
 * Pure-JS validation, normalization, package extraction, and policy
 * fingerprinting for `blockBuiltins` options.
 *
 * Shared between Node and browser builds — contains zero `node:*` imports or
 * literal `"node:"` substrings so browser bundle verification stays strict.
 */

import { cloneCallerRegExp } from "./callers.js";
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
  nativeDecodeURIComponent,
  nativeDefineProperty,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeReflectApply,
  nativeReflectGet,
  nativeRegExpExec,
  nativeRegExpFlagsGet,
  nativeRegExpSourceGet,
  nativeStringCharCodeAt,
  nativeStringFromCharCode,
  nativeStringIndexOf,
  nativeStringLastIndexOf,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeStringToLowerCase,
  nativeStringTrim,
  nativeTypeError,
  readOwnOption,
  replaceBackslashes,
  safeSetAdd,
  safeSetHas,
  safeSetToArray,
  sortStrings,
} from "./primordials.js";
import {
  DEFAULT_BLOCKED_BUILTINS,
  type InstallNoEvalOptions,
  type NoEvalBuiltinPackageAllowRule,
  type NoEvalBuiltinsOptions,
} from "./types.js";

/**
 * Constructed via captured `String.fromCharCode` so browser bundles remain free
 * of literal `"node:"` substrings verified by build/dist tests.
 */
export const NODE_SCHEME_PREFIX: string = nativeStringFromCharCode(
  110,
  111,
  100,
  101,
  58,
);

const NODE_MODULES_MARKER = "/node_modules/";

export interface ResolvedBuiltinPackageAllowRule {
  readonly packagePattern: string | NativeRegExpLike;
  readonly builtins: ReadonlySet<string>;
  readonly builtinList: readonly string[];
}

export interface ResolvedBuiltinsConfig {
  readonly enabled: boolean;
  readonly modules: ReadonlySet<string>;
  readonly moduleList: readonly string[];
  readonly allowPackages: readonly ResolvedBuiltinPackageAllowRule[];
  readonly blockNativeAddons: boolean;
  readonly blockWorkerEval: boolean;
}

export interface ImporterInfo {
  readonly importerPath: string | undefined;
  readonly packageName: string | undefined;
}

function containsWhitespace(str: string): boolean {
  return (
    nativeReflectApply(nativeStringIndexOf, str, [" "]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, str, ["\t"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, str, ["\n"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, str, ["\r"]) !== -1
  );
}

/**
 * Normalize a runtime module specifier or built-in id by stripping any leading
 * `"node:"` prefix and any `?query` or `#hash` suffix.
 */
export function normalizeRuntimeBuiltinSpecifier(specifier: string): string {
  let name = specifier;
  if (nativeReflectApply(nativeStringStartsWith, name, [NODE_SCHEME_PREFIX])) {
    name = nativeReflectApply(nativeStringSlice, name, [5]);
  }
  const qIdx = nativeReflectApply(nativeStringIndexOf, name, ["?"]);
  if (qIdx !== -1) {
    name = nativeReflectApply(nativeStringSlice, name, [0, qIdx]);
  }
  const hIdx = nativeReflectApply(nativeStringIndexOf, name, ["#"]);
  if (hIdx !== -1) {
    name = nativeReflectApply(nativeStringSlice, name, [0, hIdx]);
  }
  return name;
}

/**
 * Returns `true` if `normalized` is directly in `set` OR any slash-delimited
 * parent prefix (for example `"fs"` for `"fs/promises"`, or `"inspector"` for
 * `"inspector/promises"`) is in `set`.
 */
export function isBuiltinMatched(
  set: ReadonlySet<string>,
  normalized: string,
): boolean {
  if (safeSetHas(set, normalized)) {
    return true;
  }
  let slashIdx = nativeReflectApply(nativeStringIndexOf, normalized, ["/"]);
  while (slashIdx !== -1) {
    const prefix = nativeReflectApply(nativeStringSlice, normalized, [
      0,
      slashIdx,
    ]);
    if (safeSetHas(set, prefix)) {
      return true;
    }
    slashIdx = nativeReflectApply(nativeStringIndexOf, normalized, [
      "/",
      slashIdx + 1,
    ]);
  }
  return false;
}

function validateAndNormalizeBuiltinName(raw: unknown, label: string): string {
  if (typeof raw !== "string") {
    throw new nativeTypeError(`no-eval: ${label} must be a non-empty string`);
  }
  const trimmed = nativeReflectApply(nativeStringTrim, raw, EMPTY_ARGS);
  if (trimmed === "" || trimmed !== raw || containsWhitespace(trimmed)) {
    throw new nativeTypeError(
      `no-eval: ${label} must be a non-empty built-in module name without whitespace`,
    );
  }
  const normalized = normalizeRuntimeBuiltinSpecifier(trimmed);
  if (
    normalized === "" ||
    containsWhitespace(normalized) ||
    nativeReflectApply(nativeStringStartsWith, normalized, ["/"]) ||
    nativeReflectApply(nativeStringCharCodeAt, normalized, [
      normalized.length - 1,
    ]) === 0x2f
  ) {
    throw new nativeTypeError(
      `no-eval: ${label} must be a valid built-in module name`,
    );
  }
  for (let i = 0; i < normalized.length; i++) {
    const code = nativeReflectApply(nativeStringCharCodeAt, normalized, [i]);
    // Reject uppercase ASCII (Node built-in names are strictly lowercase) and
    // unexpected punctuation so typos like "Child_Process" fail closed.
    if (code >= 0x41 && code <= 0x5a) {
      throw new nativeTypeError(
        `no-eval: ${label} must be a lowercase Node.js built-in module name (received "${raw}")`,
      );
    }
  }
  return normalized;
}

function resolveBuiltinNameList(
  rawList: readonly unknown[],
  label: string,
): { readonly set: ReadonlySet<string>; readonly sorted: readonly string[] } {
  const set = createSetFromArray<string>([]);
  for (let i = 0; i < rawList.length; i++) {
    const normalized = validateAndNormalizeBuiltinName(
      rawList[i],
      `${label}[${i}]`,
    );
    safeSetAdd(set, normalized);
  }
  return {
    set,
    sorted: nativeObjectFreeze(sortStrings(safeSetToArray(set))),
  };
}

function resolveAllowPackageRules(
  rawRules: unknown,
): readonly ResolvedBuiltinPackageAllowRule[] {
  if (rawRules === undefined) {
    return nativeObjectFreeze([]);
  }
  if (!nativeArrayIsArray(rawRules)) {
    throw new nativeTypeError(
      "no-eval: blockBuiltins.allowPackages must be an array of rules",
    );
  }
  const out = new NativeArray<ResolvedBuiltinPackageAllowRule>();
  let count = 0;
  for (let i = 0; i < rawRules.length; i++) {
    const rawRule = rawRules[i];
    if (!isObjectLike(rawRule) || typeof rawRule === "function") {
      throw new nativeTypeError(
        `no-eval: blockBuiltins.allowPackages[${i}] must be an object`,
      );
    }
    const typedRule = rawRule as NoEvalBuiltinPackageAllowRule;
    const rawPkg: unknown = readOwnOption(typedRule, "package");
    let packagePattern: string | NativeRegExpLike;
    if (typeof rawPkg === "string") {
      const trimmedPkg = nativeReflectApply(
        nativeStringTrim,
        rawPkg,
        EMPTY_ARGS,
      );
      if (
        trimmedPkg === "" ||
        trimmedPkg !== rawPkg ||
        containsWhitespace(trimmedPkg)
      ) {
        throw new nativeTypeError(
          `no-eval: blockBuiltins.allowPackages[${i}].package must be a non-empty package name or RegExp`,
        );
      }
      packagePattern = trimmedPkg;
    } else if (rawPkg instanceof NativeRegExp) {
      const cloned = cloneCallerRegExp(rawPkg);
      if (nativeReflectApply(nativeRegExpExec, cloned, [""]) !== null) {
        throw new nativeTypeError(
          `no-eval: blockBuiltins.allowPackages[${i}].package RegExp must not match the empty string`,
        );
      }
      packagePattern = cloned;
    } else {
      throw new nativeTypeError(
        `no-eval: blockBuiltins.allowPackages[${i}].package must be a non-empty package name or RegExp`,
      );
    }

    const rawBuiltins: unknown = readOwnOption(typedRule, "builtins");
    if (!nativeArrayIsArray(rawBuiltins) || rawBuiltins.length === 0) {
      throw new nativeTypeError(
        `no-eval: blockBuiltins.allowPackages[${i}].builtins must be a non-empty array`,
      );
    }
    const resolvedNames = resolveBuiltinNameList(
      rawBuiltins,
      `blockBuiltins.allowPackages[${i}].builtins`,
    );

    const ruleObj = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      ruleObj,
      "packagePattern",
      createNullProtoDataDescriptor(packagePattern, false, true, false),
    );
    nativeDefineProperty(
      ruleObj,
      "builtins",
      createNullProtoDataDescriptor(resolvedNames.set, false, true, false),
    );
    nativeDefineProperty(
      ruleObj,
      "builtinList",
      createNullProtoDataDescriptor(resolvedNames.sorted, false, true, false),
    );
    defineIndexProperty(
      out,
      count++,
      nativeObjectFreeze(ruleObj) as unknown as ResolvedBuiltinPackageAllowRule,
    );
  }
  return nativeObjectFreeze(out);
}

function createDisabledBuiltinsConfig(
  blockWorkerEval: boolean,
): ResolvedBuiltinsConfig {
  const cfg = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    cfg,
    "enabled",
    createNullProtoDataDescriptor(false, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "modules",
    createNullProtoDataDescriptor(
      createSetFromArray<string>([]),
      false,
      true,
      false,
    ),
  );
  nativeDefineProperty(
    cfg,
    "moduleList",
    createNullProtoDataDescriptor(nativeObjectFreeze([]), false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "allowPackages",
    createNullProtoDataDescriptor(nativeObjectFreeze([]), false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "blockNativeAddons",
    createNullProtoDataDescriptor(false, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "blockWorkerEval",
    createNullProtoDataDescriptor(blockWorkerEval, false, true, false),
  );
  return nativeObjectFreeze(cfg) as unknown as ResolvedBuiltinsConfig;
}

export function resolveBuiltinsOptions(
  raw: InstallNoEvalOptions["blockBuiltins"],
  topLevelBlockWorkerEval = true,
): ResolvedBuiltinsConfig {
  if (raw === undefined || raw === false) {
    return createDisabledBuiltinsConfig(topLevelBlockWorkerEval);
  }
  if (raw === true) {
    const resolvedDefault = resolveBuiltinNameList(
      DEFAULT_BLOCKED_BUILTINS,
      "blockBuiltins",
    );
    const cfg = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      cfg,
      "enabled",
      createNullProtoDataDescriptor(true, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "modules",
      createNullProtoDataDescriptor(resolvedDefault.set, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "moduleList",
      createNullProtoDataDescriptor(resolvedDefault.sorted, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "allowPackages",
      createNullProtoDataDescriptor(nativeObjectFreeze([]), false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "blockNativeAddons",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "blockWorkerEval",
      createNullProtoDataDescriptor(
        topLevelBlockWorkerEval,
        false,
        true,
        false,
      ),
    );
    return nativeObjectFreeze(cfg) as unknown as ResolvedBuiltinsConfig;
  }
  if (nativeArrayIsArray(raw)) {
    if (raw.length === 0) {
      throw new nativeTypeError(
        "no-eval: blockBuiltins array must be non-empty",
      );
    }
    const resolvedList = resolveBuiltinNameList(raw, "blockBuiltins");
    const cfg = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      cfg,
      "enabled",
      createNullProtoDataDescriptor(true, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "modules",
      createNullProtoDataDescriptor(resolvedList.set, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "moduleList",
      createNullProtoDataDescriptor(resolvedList.sorted, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "allowPackages",
      createNullProtoDataDescriptor(nativeObjectFreeze([]), false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "blockNativeAddons",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    nativeDefineProperty(
      cfg,
      "blockWorkerEval",
      createNullProtoDataDescriptor(
        topLevelBlockWorkerEval,
        false,
        true,
        false,
      ),
    );
    return nativeObjectFreeze(cfg) as unknown as ResolvedBuiltinsConfig;
  }
  if (!isObjectLike(raw) || typeof raw === "function") {
    throw new nativeTypeError(
      "no-eval: blockBuiltins must be a boolean, non-empty string array, or options object",
    );
  }

  const typed = raw as NoEvalBuiltinsOptions;
  const rawModules: unknown = readOwnOption(typed, "modules");
  let resolvedModules: {
    readonly set: ReadonlySet<string>;
    readonly sorted: readonly string[];
  };
  if (rawModules === undefined) {
    resolvedModules = resolveBuiltinNameList(
      DEFAULT_BLOCKED_BUILTINS,
      "blockBuiltins.modules",
    );
  } else {
    if (!nativeArrayIsArray(rawModules)) {
      throw new nativeTypeError(
        "no-eval: blockBuiltins.modules must be an array of built-in module names",
      );
    }
    resolvedModules = resolveBuiltinNameList(
      rawModules,
      "blockBuiltins.modules",
    );
  }

  const allowPackages = resolveAllowPackageRules(
    readOwnOption(typed, "allowPackages"),
  );

  const rawNativeAddons: unknown = readOwnOption(typed, "blockNativeAddons");
  if (rawNativeAddons !== undefined && typeof rawNativeAddons !== "boolean") {
    throw new nativeTypeError(
      "no-eval: blockBuiltins.blockNativeAddons must be a boolean",
    );
  }
  const blockNativeAddons = rawNativeAddons ?? false;

  if (
    rawModules !== undefined &&
    resolvedModules.sorted.length === 0 &&
    !blockNativeAddons
  ) {
    throw new nativeTypeError(
      "no-eval: blockBuiltins.modules must be non-empty unless blockNativeAddons is true (pass blockBuiltins: false to disable)",
    );
  }

  const rawWorkerEval: unknown = readOwnOption(typed, "blockWorkerEval");
  if (rawWorkerEval !== undefined && typeof rawWorkerEval !== "boolean") {
    throw new nativeTypeError(
      "no-eval: blockBuiltins.blockWorkerEval must be a boolean",
    );
  }
  const blockWorkerEval = rawWorkerEval ?? topLevelBlockWorkerEval;

  const cfg = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    cfg,
    "enabled",
    createNullProtoDataDescriptor(true, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "modules",
    createNullProtoDataDescriptor(resolvedModules.set, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "moduleList",
    createNullProtoDataDescriptor(resolvedModules.sorted, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "allowPackages",
    createNullProtoDataDescriptor(allowPackages, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "blockNativeAddons",
    createNullProtoDataDescriptor(blockNativeAddons, false, true, false),
  );
  nativeDefineProperty(
    cfg,
    "blockWorkerEval",
    createNullProtoDataDescriptor(blockWorkerEval, false, true, false),
  );
  return nativeObjectFreeze(cfg) as unknown as ResolvedBuiltinsConfig;
}

/**
 * Produce canonical, deduplicated, sorted per-`(package, builtin)` fingerprints
 * for deterministic policy-downgrade checks (never calls `Array.prototype.sort`).
 */
export function fingerprintBuiltinPackageRules(
  rules: readonly ResolvedBuiltinPackageAllowRule[],
): readonly string[] {
  const unique = createSetFromArray<string>([]);
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const pkgKey =
      typeof rule.packagePattern === "string"
        ? `s:${rule.packagePattern}`
        : `r:${
            nativeRegExpSourceGet
              ? nativeReflectApply(
                  nativeRegExpSourceGet,
                  rule.packagePattern,
                  EMPTY_ARGS,
                )
              : rule.packagePattern.source
          }/${
            nativeRegExpFlagsGet
              ? nativeReflectApply(
                  nativeRegExpFlagsGet,
                  rule.packagePattern,
                  EMPTY_ARGS,
                )
              : rule.packagePattern.flags
          }`;
    for (let j = 0; j < rule.builtinList.length; j++) {
      safeSetAdd(unique, `${pkgKey}|${rule.builtinList[j]}`);
    }
  }
  return nativeObjectFreeze(sortStrings(safeSetToArray(unique)));
}

function isDigitChar(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function stripTrailingLineCol(location: string): string {
  let end = location.length;
  for (let pass = 0; pass < 2; pass++) {
    let cursor = end - 1;
    let digits = 0;
    while (
      cursor >= 0 &&
      isDigitChar(
        nativeReflectApply(nativeStringSlice, location, [cursor, cursor + 1]),
      )
    ) {
      digits += 1;
      cursor -= 1;
    }
    if (
      digits > 0 &&
      cursor > 0 &&
      nativeReflectApply(nativeStringSlice, location, [cursor, cursor + 1]) ===
        ":"
    ) {
      end = cursor;
    } else {
      break;
    }
  }
  return end === location.length
    ? location
    : nativeReflectApply(nativeStringSlice, location, [0, end]);
}

function extractPackageNameFromPath(
  normalizedPath: string,
): string | undefined {
  const lastIdx = nativeReflectApply(nativeStringLastIndexOf, normalizedPath, [
    NODE_MODULES_MARKER,
  ]);
  if (lastIdx === -1) {
    return undefined;
  }
  const rest = nativeReflectApply(nativeStringSlice, normalizedPath, [
    lastIdx + NODE_MODULES_MARKER.length,
  ]);
  if (rest === "") {
    return undefined;
  }
  const firstSlash = nativeReflectApply(nativeStringIndexOf, rest, ["/"]);
  if (firstSlash <= 0) {
    return undefined;
  }
  const firstSeg = nativeReflectApply(nativeStringSlice, rest, [0, firstSlash]);
  if (firstSeg === "." || firstSeg === ".." || firstSeg === ".pnpm") {
    return undefined;
  }
  if (nativeReflectApply(nativeStringStartsWith, firstSeg, ["@"])) {
    const afterScope = nativeReflectApply(nativeStringSlice, rest, [
      firstSlash + 1,
    ]);
    const secondSlash = nativeReflectApply(nativeStringIndexOf, afterScope, [
      "/",
    ]);
    if (secondSlash <= 0) {
      return undefined;
    }
    const secondSeg = nativeReflectApply(nativeStringSlice, afterScope, [
      0,
      secondSlash,
    ]);
    if (secondSeg === "." || secondSeg === "..") {
      return undefined;
    }
    return `${firstSeg}/${secondSeg}`;
  }
  return firstSeg;
}

function isDriveSegment(seg: string): boolean {
  if (seg.length !== 2) return false;
  const first = nativeReflectApply(nativeStringSlice, seg, [0, 1]);
  const second = nativeReflectApply(nativeStringSlice, seg, [1, 2]);
  return (
    second === ":" &&
    ((first >= "A" && first <= "Z") || (first >= "a" && first <= "z"))
  );
}

/**
 * Resolve `.` and `..` path segments using pure primordial-safe string slicing
 * (never relies on `Array.prototype.join` or `node:path`) so traversal paths
 * like `/node_modules/allowed/../../evil.js` cannot spoof a package boundary.
 */
function normalizePosixPath(pathStr: string): string {
  const isAbsolute = nativeReflectApply(nativeStringStartsWith, pathStr, ["/"]);
  const stack = new NativeArray<string>();
  let depth = 0;
  let start = 0;
  const len = pathStr.length;

  while (start <= len) {
    let slashIdx = nativeReflectApply(nativeStringIndexOf, pathStr, [
      "/",
      start,
    ]);
    if (slashIdx === -1) {
      slashIdx = len;
    }
    const seg = nativeReflectApply(nativeStringSlice, pathStr, [
      start,
      slashIdx,
    ]);
    if (seg !== "" && seg !== ".") {
      if (seg === "..") {
        if (
          depth > 0 &&
          stack[depth - 1] !== ".." &&
          !(depth === 1 && isDriveSegment(stack[0]))
        ) {
          depth -= 1;
        } else if (!isAbsolute && !(depth === 1 && isDriveSegment(stack[0]))) {
          defineIndexProperty(stack, depth++, "..");
        }
      } else {
        defineIndexProperty(stack, depth++, seg);
      }
    }
    if (slashIdx === len) {
      break;
    }
    start = slashIdx + 1;
  }

  let out = isAbsolute ? "/" : "";
  for (let i = 0; i < depth; i++) {
    if (i > 0) out += "/";
    out += stack[i];
  }
  return out;
}

export const EMPTY_IMPORTER_INFO: ImporterInfo = nativeObjectFreeze(
  ((): ImporterInfo => {
    const obj = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      obj,
      "importerPath",
      createNullProtoDataDescriptor(undefined, false, true, false),
    );
    nativeDefineProperty(
      obj,
      "packageName",
      createNullProtoDataDescriptor(undefined, false, true, false),
    );
    return obj as unknown as ImporterInfo;
  })(),
);

export function extractImporterInfo(
  rawLocation: string | undefined,
): ImporterInfo {
  if (typeof rawLocation !== "string") {
    return EMPTY_IMPORTER_INFO;
  }
  const trimmed = nativeReflectApply(nativeStringTrim, rawLocation, EMPTY_ARGS);
  if (
    trimmed === "" ||
    trimmed === "eval" ||
    trimmed === "<anonymous>" ||
    nativeReflectApply(nativeStringIndexOf, trimmed, ["\0"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, trimmed, ["\n"]) !== -1 ||
    nativeReflectApply(nativeStringIndexOf, trimmed, ["\r"]) !== -1
  ) {
    return EMPTY_IMPORTER_INFO;
  }
  const lowerPrefix = nativeReflectApply(
    nativeStringToLowerCase,
    nativeReflectApply(nativeStringSlice, trimmed, [0, 7]),
    EMPTY_ARGS,
  );
  if (
    nativeReflectApply(nativeStringStartsWith, lowerPrefix, ["data:"]) ||
    nativeReflectApply(nativeStringStartsWith, lowerPrefix, ["blob:"]) ||
    nativeReflectApply(nativeStringStartsWith, lowerPrefix, ["eval "]) ||
    nativeReflectApply(nativeStringStartsWith, lowerPrefix, [
      NODE_SCHEME_PREFIX,
    ])
  ) {
    return EMPTY_IMPORTER_INFO;
  }

  let pathStr = trimmed;
  if (nativeReflectApply(nativeStringStartsWith, lowerPrefix, ["file://"])) {
    pathStr = nativeReflectApply(nativeStringSlice, trimmed, [7]);
    const lowerHost = nativeReflectApply(
      nativeStringToLowerCase,
      nativeReflectApply(nativeStringSlice, pathStr, [0, 10]),
      EMPTY_ARGS,
    );
    if (lowerHost === "localhost/") {
      pathStr = nativeReflectApply(nativeStringSlice, pathStr, [9]);
    }
    const qIdx = nativeReflectApply(nativeStringIndexOf, pathStr, ["?"]);
    if (qIdx !== -1) {
      pathStr = nativeReflectApply(nativeStringSlice, pathStr, [0, qIdx]);
    }
    const hIdx = nativeReflectApply(nativeStringIndexOf, pathStr, ["#"]);
    if (hIdx !== -1) {
      pathStr = nativeReflectApply(nativeStringSlice, pathStr, [0, hIdx]);
    }
    try {
      pathStr = nativeDecodeURIComponent(pathStr);
    } catch {
      // Malformed percent-encoding; retain undecoded path
    }
    if (nativeReflectApply(nativeStringIndexOf, pathStr, ["\0"]) !== -1) {
      return EMPTY_IMPORTER_INFO;
    }
  }

  // Always strip trailing :line:col for both file:// URLs (e.g. ESM CallSites)
  // and plain filesystem paths before normalizing traversal segments.
  // Only convert backslashes to `/` on Windows (or Windows drive/UNC paths) so
  // POSIX filenames containing literal `\` cannot forge `/node_modules/<pkg>/`.
  pathStr = stripTrailingLineCol(pathStr);
  const procObj = (
    globalThis as { process?: { platform?: unknown } | undefined }
  ).process;
  const isWinRuntime =
    procObj !== undefined &&
    procObj !== null &&
    nativeReflectGet(procObj, "platform") === "win32";
  const hasWinDriveOrUnc =
    (pathStr.length >= 3 &&
      nativeReflectApply(nativeStringCharCodeAt, pathStr, [1]) === 0x3a &&
      nativeReflectApply(nativeStringCharCodeAt, pathStr, [2]) === 0x5c) ||
    nativeReflectApply(nativeStringStartsWith, pathStr, ["\\\\"]);
  const normalizedPath = normalizePosixPath(
    isWinRuntime || hasWinDriveOrUnc ? replaceBackslashes(pathStr) : pathStr,
  );
  const packageName = extractPackageNameFromPath(normalizedPath);
  const info = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    info,
    "importerPath",
    createNullProtoDataDescriptor(normalizedPath, false, true, false),
  );
  nativeDefineProperty(
    info,
    "packageName",
    createNullProtoDataDescriptor(packageName, false, true, false),
  );
  return nativeObjectFreeze(info) as unknown as ImporterInfo;
}

export function isAllowedByBuiltinPackage(
  rules: readonly ResolvedBuiltinPackageAllowRule[],
  importerPath: string | undefined,
  packageName: string | undefined,
  normalizedBuiltin: string,
): boolean {
  if (rules.length === 0) {
    return false;
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!isBuiltinMatched(rule.builtins, normalizedBuiltin)) {
      continue;
    }
    if (typeof rule.packagePattern === "string") {
      if (packageName !== undefined && packageName === rule.packagePattern) {
        return true;
      }
    } else {
      if (
        packageName !== undefined &&
        nativeReflectApply(nativeRegExpExec, rule.packagePattern, [
          packageName,
        ]) !== null
      ) {
        return true;
      }
      if (
        importerPath !== undefined &&
        nativeReflectApply(nativeRegExpExec, rule.packagePattern, [
          importerPath,
        ]) !== null
      ) {
        return true;
      }
    }
  }
  return false;
}
