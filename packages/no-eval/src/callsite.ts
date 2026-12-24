/**
 * V8 `Error.prepareStackTrace` protection and primordial-safe `CallSite`
 * sanitization.
 *
 * Strips `CallSite.prototype.getFunction()` and `.getThis()` to `undefined`
 * for both pre-installed and post-installed formatters while keeping normal
 * stack formatting (`depd`, `source-map-support`, React `componentStack`,
 * Vitest) intact.
 */

import {
  createNullProtoAccessorDescriptor,
  createNullProtoDataDescriptor,
  defineIndexProperty,
  EMPTY_ARGS,
  isObjectLike,
  NativeArray,
  NativeSet,
  NativeWeakMap,
  nativeArrayIsArray,
  nativeCaptureStackTrace,
  nativeDefineProperty,
  nativeError,
  nativeFunctionProto,
  nativeGetOwnPropertyDescriptor,
  nativeGetPrototypeOf,
  nativeNumberIsFinite,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeObjectHasOwn,
  nativeObjectProto,
  nativeReflectApply,
  type StackBoundaryFn,
  safeHasOwn,
  safeSetAdd,
  safeSetHas,
  safeWeakMapGet,
  safeWeakMapSet,
} from "./primordials.js";
import {
  type NoEvalPrepareStackTraceMode,
  type NoEvalViolation,
  NoEvalViolationError,
} from "./types.js";

const SAFE_CALLSITE_METHODS: readonly string[] = nativeObjectFreeze([
  "getTypeName",
  "getFunctionName",
  "getMethodName",
  "getFileName",
  "getLineNumber",
  "getColumnNumber",
  "getEvalOrigin",
  "isToplevel",
  "isEval",
  "isNative",
  "isConstructor",
  "isAsync",
  "isPromiseAll",
  "getPromiseIndex",
  "getScriptNameOrSourceURL",
  "getScriptHash",
  "getEnclosingColumnNumber",
  "getEnclosingLineNumber",
  "getPosition",
  "toString",
]);

const callSiteToRaw = new NativeWeakMap<object, object>();

export function readSafeCallSiteMethod(
  rawSite: object,
  methodName: string,
): ((...args: unknown[]) => unknown) | undefined {
  let cursor: object | null = rawSite;
  while (cursor !== null && cursor !== nativeObjectProto) {
    const desc = nativeGetOwnPropertyDescriptor(cursor, methodName);
    if (desc !== undefined) {
      if (safeHasOwn(desc, "value") && typeof desc.value === "function") {
        return desc.value as (...args: unknown[]) => unknown;
      }
      return undefined;
    }
    cursor = nativeGetPrototypeOf(cursor);
  }
  return undefined;
}

const SHARED_CALLSITE_PROTO: object = ((): object => {
  const proto = nativeObjectCreate(null) as Record<string, unknown>;
  const returnUndefined = function sanitizedNoop(): undefined {
    return undefined;
  };
  nativeDefineProperty(
    proto,
    "getFunction",
    createNullProtoDataDescriptor(returnUndefined, false, true, false),
  );
  nativeDefineProperty(
    proto,
    "getThis",
    createNullProtoDataDescriptor(returnUndefined, false, true, false),
  );
  for (let i = 0; i < SAFE_CALLSITE_METHODS.length; i++) {
    const methodName = SAFE_CALLSITE_METHODS[i];
    const forwarded = function sanitizedCallSiteMethod(this: unknown): unknown {
      if (!isObjectLike(this)) {
        return undefined;
      }
      const rawSite = safeWeakMapGet(callSiteToRaw, this);
      if (rawSite === undefined) {
        return undefined;
      }
      const fn = readSafeCallSiteMethod(rawSite, methodName);
      if (fn === undefined) {
        return undefined;
      }
      return nativeReflectApply(fn, rawSite, EMPTY_ARGS);
    };
    nativeDefineProperty(
      proto,
      methodName,
      createNullProtoDataDescriptor(forwarded, false, true, false),
    );
  }
  return nativeObjectFreeze(proto);
})();

function sanitizeCallSite(site: unknown): unknown {
  if (!isObjectLike(site)) {
    return site;
  }
  const facade = nativeObjectCreate(SHARED_CALLSITE_PROTO) as object;
  safeWeakMapSet(callSiteToRaw, facade, site);
  return nativeObjectFreeze(facade);
}

export type InternalPrepareMode = "none" | "native" | "structured";

let internalPrepareMode: InternalPrepareMode = "none";
const trustedPrepareStackTraceGetters = new NativeSet<() => unknown>();

export const structuredStackFormatter: (
  err: unknown,
  structuredStackTrace: unknown,
) => unknown = function noEvalStructuredFormatter(
  _err: unknown,
  structuredStackTrace: unknown,
): unknown {
  return structuredStackTrace;
};

function cloneDescriptorNullProto(
  desc: PropertyDescriptor | undefined,
): PropertyDescriptor | undefined {
  if (!desc) return undefined;
  const cloned = nativeObjectCreate(null) as PropertyDescriptor;
  if (nativeObjectHasOwn(desc, "value")) cloned.value = desc.value;
  if (nativeObjectHasOwn(desc, "writable")) cloned.writable = desc.writable;
  if (nativeObjectHasOwn(desc, "get")) cloned.get = desc.get;
  if (nativeObjectHasOwn(desc, "set")) cloned.set = desc.set;
  cloned.enumerable = Boolean(desc.enumerable);
  cloned.configurable = Boolean(desc.configurable);
  return cloned;
}

/**
 * Lock `Error.stackTraceLimit` as `{ writable: true, configurable: false }`
 * in enforcing mode so ordinary `Error.stackTraceLimit = N` writes keep
 * working while `Object.defineProperty(Error, "stackTraceLimit", { writable: false, configurable: false })`
 * cannot permanently blind stack capture.
 */
export function lockErrorStackTraceLimit(): void {
  const desc = nativeGetOwnPropertyDescriptor(nativeError, "stackTraceLimit");
  if (desc && !desc.configurable) {
    return;
  }
  const current =
    desc &&
    nativeObjectHasOwn(desc, "value") &&
    typeof desc.value === "number" &&
    nativeNumberIsFinite(desc.value)
      ? desc.value
      : 10;
  try {
    nativeDefineProperty(
      nativeError,
      "stackTraceLimit",
      createNullProtoDataDescriptor(current, true, true, false),
    );
  } catch {
    // Non-extensible Error; proceed best-effort
  }
}

export function isTrustedPrepareStackTraceActive(): boolean {
  const desc = nativeGetOwnPropertyDescriptor(nativeError, "prepareStackTrace");
  return (
    desc !== undefined &&
    safeHasOwn(desc, "get") &&
    typeof desc.get === "function" &&
    safeSetHas(trustedPrepareStackTraceGetters, desc.get)
  );
}

export interface CapturedCallSiteMethods {
  readonly getFileName: (...args: unknown[]) => unknown;
  readonly getLineNumber: ((...args: unknown[]) => unknown) | undefined;
  readonly getColumnNumber: ((...args: unknown[]) => unknown) | undefined;
  readonly isEval: ((...args: unknown[]) => unknown) | undefined;
  readonly getEvalOrigin: ((...args: unknown[]) => unknown) | undefined;
}

/**
 * Capture V8's intrinsic `CallSite.prototype` methods ONCE at module load time
 * (before untrusted code can obtain a raw `CallSite` and poison its prototype).
 * `allowCallers` authentication invokes ONLY these saved native methods and
 * fails closed if they could not be captured.
 */
export const capturedCallSiteMethods: CapturedCallSiteMethods | null = (() => {
  if (nativeCaptureStackTrace === undefined) {
    return null;
  }
  const origDesc = cloneDescriptorNullProto(
    nativeGetOwnPropertyDescriptor(nativeError, "prepareStackTrace"),
  );
  if (origDesc !== undefined && !origDesc.configurable) {
    return null;
  }
  let rawSites: unknown;
  const origLimitDesc = nativeGetOwnPropertyDescriptor(
    nativeError,
    "stackTraceLimit",
  );
  const needsLimitBoost =
    !origLimitDesc ||
    !nativeObjectHasOwn(origLimitDesc, "value") ||
    typeof origLimitDesc.value !== "number" ||
    !nativeNumberIsFinite(origLimitDesc.value) ||
    origLimitDesc.value < 1;
  let limitRestoreKind: "none" | "assign" | "define" = "none";
  let savedLimitDesc: PropertyDescriptor | undefined;
  let savedLimitValue: unknown;
  try {
    if (needsLimitBoost) {
      if (
        origLimitDesc &&
        !origLimitDesc.configurable &&
        origLimitDesc.writable
      ) {
        savedLimitValue = origLimitDesc.value;
        (nativeError as { stackTraceLimit: number }).stackTraceLimit = 4;
        limitRestoreKind = "assign";
      } else if (!origLimitDesc || origLimitDesc.configurable) {
        savedLimitDesc = cloneDescriptorNullProto(origLimitDesc);
        nativeDefineProperty(
          nativeError,
          "stackTraceLimit",
          createNullProtoDataDescriptor(4, true, true, true),
        );
        limitRestoreKind = "define";
      }
    }
    nativeDefineProperty(
      nativeError,
      "prepareStackTrace",
      createNullProtoDataDescriptor(
        (_err: unknown, sites: unknown) => sites,
        true,
        false,
        true,
      ),
    );
    const holder = nativeObjectCreate(null) as { stack?: unknown };
    nativeCaptureStackTrace(holder);
    rawSites = holder.stack;
  } catch {
    return null;
  } finally {
    try {
      if (origDesc) {
        nativeDefineProperty(nativeError, "prepareStackTrace", origDesc);
      } else {
        delete (nativeError as { prepareStackTrace?: unknown })
          .prepareStackTrace;
      }
    } catch {
      // Best-effort restoration
    }
    try {
      if (limitRestoreKind === "assign") {
        (nativeError as { stackTraceLimit: unknown }).stackTraceLimit =
          savedLimitValue;
      } else if (limitRestoreKind === "define") {
        if (savedLimitDesc) {
          nativeDefineProperty(nativeError, "stackTraceLimit", savedLimitDesc);
        } else {
          delete (nativeError as { stackTraceLimit?: unknown }).stackTraceLimit;
        }
      }
    } catch {
      // Best-effort restoration
    }
  }
  if (!nativeArrayIsArray(rawSites) || rawSites.length === 0) {
    return null;
  }
  const sample = rawSites[0];
  if (!isObjectLike(sample)) {
    return null;
  }
  const getFileName = readSafeCallSiteMethod(sample, "getFileName");
  if (getFileName === undefined) {
    return null;
  }
  const methods = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    methods,
    "getFileName",
    createNullProtoDataDescriptor(getFileName, false, true, false),
  );
  nativeDefineProperty(
    methods,
    "getLineNumber",
    createNullProtoDataDescriptor(
      readSafeCallSiteMethod(sample, "getLineNumber"),
      false,
      true,
      false,
    ),
  );
  nativeDefineProperty(
    methods,
    "getColumnNumber",
    createNullProtoDataDescriptor(
      readSafeCallSiteMethod(sample, "getColumnNumber"),
      false,
      true,
      false,
    ),
  );
  nativeDefineProperty(
    methods,
    "isEval",
    createNullProtoDataDescriptor(
      readSafeCallSiteMethod(sample, "isEval"),
      false,
      true,
      false,
    ),
  );
  nativeDefineProperty(
    methods,
    "getEvalOrigin",
    createNullProtoDataDescriptor(
      readSafeCallSiteMethod(sample, "getEvalOrigin"),
      false,
      true,
      false,
    ),
  );
  return nativeObjectFreeze(methods) as unknown as CapturedCallSiteMethods;
})();

/**
 * Fail closed if an untrusted external `Error.prepareStackTrace` formatter or
 * non-intrinsic object on `Error`'s prototype chain could forge stack frames.
 * Never invokes inherited getters so a throwing getter on `Function.prototype`
 * cannot escape into violation recording.
 */
export function hasUntrustedExternalPrepareStackTrace(): boolean {
  if (isTrustedPrepareStackTraceActive()) {
    return false;
  }
  let cursor: object | null = nativeError;
  while (cursor !== null) {
    if (
      cursor !== nativeError &&
      cursor !== nativeFunctionProto &&
      cursor !== nativeObjectProto
    ) {
      return true;
    }
    const desc = nativeGetOwnPropertyDescriptor(cursor, "prepareStackTrace");
    if (desc !== undefined) {
      if (
        (safeHasOwn(desc, "get") && typeof desc.get === "function") ||
        (safeHasOwn(desc, "value") && desc.value !== undefined)
      ) {
        return true;
      }
      // Own `prepareStackTrace: undefined` on Error shadows inherited properties
      if (cursor === nativeError) {
        return false;
      }
    }
    cursor = nativeGetPrototypeOf(cursor);
  }
  return false;
}

export function withInternalPrepareMode<T>(
  mode: InternalPrepareMode,
  fn: (prepareSecured: boolean) => T,
): T {
  const previous = internalPrepareMode;
  internalPrepareMode = mode;
  // Temporarily ensure Error.stackTraceLimit is a numeric data property >= 64
  // (V8 ignores accessors for stackTraceLimit, so we keep it as a data prop).
  let savedLimitDesc: PropertyDescriptor | undefined;
  let savedLimitValue: unknown;
  let limitRestoreKind: "none" | "assign" | "define" = "none";

  // When our trusted Error.prepareStackTrace getter is not installed (e.g.
  // default `prepareStackTrace: "allow"` mode), temporarily swap
  // `Error.prepareStackTrace` only for the synchronous internal capture.
  let savedPrepareDesc: PropertyDescriptor | undefined;
  let swappedPrepare = false;
  let prepareSecured = isTrustedPrepareStackTraceActive();

  if (mode !== "none") {
    const desc = nativeGetOwnPropertyDescriptor(nativeError, "stackTraceLimit");
    const needsOverride =
      !desc ||
      !nativeObjectHasOwn(desc, "value") ||
      typeof desc.value !== "number" ||
      !nativeNumberIsFinite(desc.value) ||
      desc.value < 64;
    if (needsOverride) {
      if (desc && !desc.configurable && desc.writable) {
        savedLimitValue = desc.value;
        try {
          (nativeError as { stackTraceLimit: number }).stackTraceLimit = 64;
          limitRestoreKind = "assign";
        } catch {
          // Best-effort
        }
      } else if (!desc || desc.configurable) {
        savedLimitDesc = cloneDescriptorNullProto(desc);
        try {
          nativeDefineProperty(
            nativeError,
            "stackTraceLimit",
            createNullProtoDataDescriptor(64, true, true, true),
          );
          limitRestoreKind = "define";
        } catch {
          // Non-extensible Error; proceed best-effort
        }
      }
    }

    if (!prepareSecured) {
      const prepDesc = nativeGetOwnPropertyDescriptor(
        nativeError,
        "prepareStackTrace",
      );
      if (!prepDesc || prepDesc.configurable) {
        savedPrepareDesc = cloneDescriptorNullProto(prepDesc);
        try {
          nativeDefineProperty(
            nativeError,
            "prepareStackTrace",
            createNullProtoDataDescriptor(
              mode === "structured" ? structuredStackFormatter : undefined,
              true,
              false,
              true,
            ),
          );
          swappedPrepare = true;
          prepareSecured = true;
        } catch {
          // Non-extensible Error — prepareSecured stays false so callers fail closed
        }
      }
    }
  }
  try {
    return fn(prepareSecured);
  } finally {
    if (swappedPrepare) {
      try {
        if (savedPrepareDesc) {
          nativeDefineProperty(
            nativeError,
            "prepareStackTrace",
            savedPrepareDesc,
          );
        } else {
          delete (nativeError as { prepareStackTrace?: unknown })
            .prepareStackTrace;
        }
      } catch {
        // Best-effort restoration
      }
    }
    if (limitRestoreKind === "assign") {
      try {
        (nativeError as { stackTraceLimit: unknown }).stackTraceLimit =
          savedLimitValue;
      } catch {
        // Best-effort restoration
      }
    } else if (limitRestoreKind === "define") {
      try {
        if (savedLimitDesc) {
          nativeDefineProperty(nativeError, "stackTraceLimit", savedLimitDesc);
        } else {
          delete (nativeError as { stackTraceLimit?: unknown }).stackTraceLimit;
        }
      } catch {
        // Best-effort restoration
      }
    }
    internalPrepareMode = previous;
  }
}

export interface PrepareStackTraceGuardOptions {
  readonly mode: NoEvalPrepareStackTraceMode;
  readonly hardLock: boolean;
  readonly shouldBlock: (boundaryFn?: StackBoundaryFn) => boolean;
  readonly shouldAudit: (boundaryFn?: StackBoundaryFn) => boolean;
  readonly recordViolation: (
    message: string,
    boundaryFn: StackBoundaryFn,
    mode: "block" | "audit",
  ) => NoEvalViolation;
}

export function installErrorPrepareStackTraceGuard(
  opts: PrepareStackTraceGuardOptions,
): boolean {
  if (opts.mode === "allow") {
    return true;
  }
  const originalDescriptor = nativeGetOwnPropertyDescriptor(
    nativeError,
    "prepareStackTrace",
  );
  if (originalDescriptor && !originalDescriptor.configurable) {
    return false;
  }

  let rawPrepareValue: unknown = originalDescriptor
    ? nativeObjectHasOwn(originalDescriptor, "value")
      ? originalDescriptor.value
      : typeof originalDescriptor.get === "function"
        ? nativeReflectApply(originalDescriptor.get, nativeError, EMPTY_ARGS)
        : undefined
    : undefined;

  type PrepareFn = (err: unknown, structuredStackTrace: unknown) => unknown;
  const rawToSanitized = new NativeWeakMap<PrepareFn, PrepareFn>();
  const sanitizedToRaw = new NativeWeakMap<PrepareFn, PrepareFn>();

  const getOrCreateSanitizedPrepare = (fn: PrepareFn): PrepareFn => {
    const cached = safeWeakMapGet(rawToSanitized, fn);
    if (cached !== undefined) {
      return cached;
    }
    const wrapped: PrepareFn = function noEvalSanitizedPrepareStackTrace(
      err: unknown,
      structuredStackTrace: unknown,
    ): unknown {
      if (nativeArrayIsArray(structuredStackTrace)) {
        const len = structuredStackTrace.length;
        const sanitized = new NativeArray<unknown>(len);
        for (let i = 0; i < len; i++) {
          defineIndexProperty(
            sanitized,
            i,
            sanitizeCallSite(structuredStackTrace[i]),
          );
        }
        return nativeReflectApply(fn, nativeError, [err, sanitized]);
      }
      const safeArg = isObjectLike(structuredStackTrace)
        ? undefined
        : structuredStackTrace;
      return nativeReflectApply(fn, nativeError, [err, safeArg]);
    };
    safeWeakMapSet(rawToSanitized, fn, wrapped);
    safeWeakMapSet(sanitizedToRaw, wrapped, fn);
    return wrapped;
  };

  const prepareStackTraceGet = function noEvalPrepareStackTraceGet(): unknown {
    if (internalPrepareMode === "native") {
      return undefined;
    }
    if (internalPrepareMode === "structured") {
      return structuredStackFormatter;
    }
    if (typeof rawPrepareValue !== "function") {
      return rawPrepareValue;
    }
    if (opts.shouldBlock(prepareStackTraceGet as StackBoundaryFn)) {
      return getOrCreateSanitizedPrepare(rawPrepareValue as PrepareFn);
    }
    return rawPrepareValue;
  };

  const prepareStackTraceSet = function noEvalPrepareStackTraceSet(
    this: unknown,
    value: unknown,
  ): void {
    if (this !== nativeError) {
      if (isObjectLike(this)) {
        nativeDefineProperty(
          this,
          "prepareStackTrace",
          createNullProtoDataDescriptor(value, true, true, true),
        );
      }
      return;
    }
    if (opts.mode === "block") {
      if (opts.shouldBlock(prepareStackTraceSet as StackBoundaryFn)) {
        const message =
          "Error.prepareStackTrace modification is blocked by no-eval";
        const violation = opts.recordViolation(
          message,
          prepareStackTraceSet as StackBoundaryFn,
          "block",
        );
        throw new NoEvalViolationError(message, violation);
      }
      if (opts.shouldAudit(prepareStackTraceSet as StackBoundaryFn)) {
        opts.recordViolation(
          "Error.prepareStackTrace modification attempted (audit mode)",
          prepareStackTraceSet as StackBoundaryFn,
          "audit",
        );
      }
    }
    if (typeof value === "function") {
      const fn = value as PrepareFn;
      rawPrepareValue = safeWeakMapGet(sanitizedToRaw, fn) ?? fn;
    } else {
      rawPrepareValue = value;
    }
  };

  try {
    nativeDefineProperty(
      nativeError,
      "prepareStackTrace",
      createNullProtoAccessorDescriptor(
        prepareStackTraceGet,
        prepareStackTraceSet,
        originalDescriptor?.enumerable ?? false,
        !opts.hardLock,
      ),
    );
    safeSetAdd(trustedPrepareStackTraceGetters, prepareStackTraceGet);
    return true;
  } catch {
    return false;
  }
}
