/**
 * Permanent realm lockdown (`installNoEval`, `isNoEvalLocked`).
 *
 * Installs permanent, `configurable: false` (in enforcing mode) guards on:
 * - `globalThis.eval`
 * - `globalThis.Function` and `Function` / `AsyncFunction` / `GeneratorFunction`
 *   / `AsyncGeneratorFunction` `.prototype.constructor`
 * - V8 `Error.prepareStackTrace` (`sanitize` / `block` / `allow`)
 * - String-form `setTimeout` / `setInterval`
 * - `ShadowRealm` and `ShadowRealm.prototype.{evaluate,importValue}`
 * - Opt-in `WebAssembly` (`compile*`, `instantiate*`, `Module`, `Instance`)
 *
 * In `auditMode: true` (`no-eval/audit`), descriptors stay `configurable: true`
 * and global assignments are honored observationally while emitting
 * `[NO_EVAL_VIOLATION]` JSON alerts.
 */

import {
  type AsyncContextStorage,
  createAsyncContextStorage,
} from "./async-context.js";
import {
  fingerprintBuiltinPackageRules,
  isBuiltinMatched,
  type ResolvedBuiltinsConfig,
  resolveBuiltinsOptions,
} from "./builtins-config.js";
import {
  captureImmediateCaller,
  captureSafeStackString,
  DEFAULT_CODEGEN_VIOLATION_TYPES,
  fingerprintCallerRules,
  isAllowedByCaller,
  type ResolvedCallerAllowRule,
  resolveCallerAllowRules,
} from "./callers.js";
import {
  installErrorPrepareStackTraceGuard,
  lockErrorStackTraceLimit,
} from "./callsite.js";
import {
  createViolationStore,
  emitNoEvalViolationLog,
  getSafeTimestamp,
  observeAsyncCallback,
} from "./log.js";
import {
  canEnforceNodeBuiltins,
  canEnforceNodeDataImports,
  canEnforceNodeWorkerGuard,
  type InstalledNodeHooksState,
  installNodeHooks,
} from "./node-hooks.js";
import {
  assignOnNonTargetReceiver,
  cloneArray,
  createNullProtoAccessorDescriptor,
  createNullProtoDataDescriptor,
  createNullProtoProxyHandler,
  createSetFromArray,
  defineIndexProperty,
  EMPTY_ARGS,
  isObjectLike,
  NativeArray,
  NativeWeakSet,
  nativeDefineProperty,
  nativeError,
  nativeFunctionProto,
  nativeGetOwnPropertyDescriptor,
  nativeGetOwnPropertySymbols,
  nativeGetPrototypeOf,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeObjectHasOwn,
  nativeProxy,
  nativeReflectApply,
  nativeReflectConstruct,
  nativeStringLastIndexOf,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeStringTrim,
  nativeTypeError,
  readOwnOption,
  readOwnValue,
  type StackBoundaryFn,
  safeSetHas,
  safeSetToArray,
  safeWeakSetAdd,
  safeWeakSetHas,
  setOwnDataProperty,
} from "./primordials.js";
import { installProtoPollutionGuard } from "./proto.js";
import {
  type InstallNoEvalOptions,
  type NoEvalAllowOptions,
  type NoEvalLockHandle,
  type NoEvalPrepareStackTraceMode,
  type NoEvalProtoPollutionMode,
  type NoEvalViolation,
  type NoEvalViolationCallback,
  NoEvalViolationError,
  type NoEvalViolationLogger,
  type NoEvalViolationType,
} from "./types.js";

const MAX_STORED_VIOLATIONS = 1000;

const NO_EVAL_LOCKED_SYMBOL: unique symbol = Symbol.for(
  "no-eval.permanentlyLocked",
) as never;
const NO_EVAL_POLICY_SYMBOL: unique symbol = Symbol.for(
  "no-eval.permanentPolicy",
) as never;

interface ResolvedInstallOptions {
  readonly auditMode: boolean;
  readonly onViolation?: NoEvalViolationCallback;
  readonly excludeViolationTypes: ReadonlySet<NoEvalViolationType>;
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly protoPollution: NoEvalProtoPollutionMode;
  readonly blockDataImports: boolean;
  readonly builtins: ResolvedBuiltinsConfig;
  readonly prepareStackTrace: NoEvalPrepareStackTraceMode;
  readonly allowOptOut: boolean;
  readonly allowCallers: readonly ResolvedCallerAllowRule[];
  readonly logViolations: boolean;
  readonly logEmptyProbes: boolean;
  readonly logger?: NoEvalViolationLogger;
}

interface InstalledPermanentPolicy {
  readonly auditMode: boolean;
  readonly locked: boolean;
  readonly excludeViolationTypes: readonly NoEvalViolationType[];
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly protoPollution: NoEvalProtoPollutionMode;
  readonly blockDataImports: boolean;
  readonly blockDataImportsRequested?: boolean;
  readonly blockedBuiltins: readonly string[];
  readonly blockedBuiltinsRequested?: readonly string[];
  readonly blockNativeAddons: boolean;
  readonly blockWorkerEval: boolean;
  readonly allowBuiltinPackageFingerprints: readonly string[];
  readonly prepareStackTrace: NoEvalPrepareStackTraceMode;
  readonly allowOptOut: boolean;
  readonly allowCallerFingerprints: readonly string[];
  readonly logViolations: boolean;
}

interface OptOutToken {
  active: boolean;
  readonly types: ReadonlySet<NoEvalViolationType>;
  readonly parent?: OptOutToken;
}

const CRITICAL_PATCH_PATH_TYPES: ReadonlyArray<
  readonly [string, NoEvalViolationType]
> = nativeObjectFreeze([
  nativeObjectFreeze(["globalThis.eval", "eval"] as const),
  nativeObjectFreeze(["globalThis.Function", "function_constructor"] as const),
  nativeObjectFreeze([
    "Function.prototype.constructor",
    "function_constructor",
  ] as const),
  nativeObjectFreeze([
    "AsyncFunction.prototype.constructor",
    "async_function_constructor",
  ] as const),
  nativeObjectFreeze([
    "GeneratorFunction.prototype.constructor",
    "generator_function_constructor",
  ] as const),
  nativeObjectFreeze([
    "AsyncGeneratorFunction.prototype.constructor",
    "async_generator_function_constructor",
  ] as const),
]);

const FUNCTION_CTOR_TYPES: ReadonlySet<NoEvalViolationType> =
  createSetFromArray([
    "function_constructor",
    "async_function_constructor",
    "generator_function_constructor",
    "async_generator_function_constructor",
  ]);

function resolveInstallOptions(
  options?: InstallNoEvalOptions,
): ResolvedInstallOptions {
  const rawPrepare = readOwnOption(options, "prepareStackTrace");
  if (
    rawPrepare !== undefined &&
    rawPrepare !== "sanitize" &&
    rawPrepare !== "block" &&
    rawPrepare !== "allow"
  ) {
    throw new nativeError(
      'no-eval: prepareStackTrace must be "sanitize", "block", or "allow"',
    );
  }
  const rawProto = readOwnOption(options, "protoPollution");
  if (
    rawProto !== undefined &&
    rawProto !== "allow" &&
    rawProto !== "seal" &&
    rawProto !== "strict"
  ) {
    throw new nativeTypeError(
      'no-eval: protoPollution must be "allow", "seal", or "strict"',
    );
  }
  const readBooleanOption = (
    key:
      | "auditMode"
      | "blockStringTimers"
      | "blockShadowRealm"
      | "blockWebAssembly"
      | "blockDataImports"
      | "blockWorkerEval"
      | "allowOptOut"
      | "logViolations"
      | "logEmptyProbes",
    defaultValue: boolean,
  ): boolean => {
    const val = readOwnOption(options, key);
    if (val === undefined) {
      return defaultValue;
    }
    if (typeof val !== "boolean") {
      throw new nativeError(`no-eval: ${key} must be a boolean`);
    }
    return val;
  };

  const topLevelBlockWorkerEval = readBooleanOption("blockWorkerEval", true);
  const builtins = resolveBuiltinsOptions(
    readOwnOption(options, "blockBuiltins"),
    topLevelBlockWorkerEval,
  );
  const rawExcluded = readOwnOption(options, "excludeViolationTypes");
  const excludeSet: ReadonlySet<NoEvalViolationType> =
    rawExcluded !== undefined
      ? createSetFromArray(rawExcluded)
      : createSetFromArray<NoEvalViolationType>([]);
  const allowCallers = resolveCallerAllowRules(
    readOwnOption(options, "allowCallers"),
  );

  const resolved = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(
    resolved,
    "auditMode",
    readBooleanOption("auditMode", false),
  );
  setOwnDataProperty(
    resolved,
    "onViolation",
    readOwnOption(options, "onViolation"),
  );
  setOwnDataProperty(resolved, "excludeViolationTypes", excludeSet);
  setOwnDataProperty(
    resolved,
    "blockStringTimers",
    readBooleanOption("blockStringTimers", true),
  );
  setOwnDataProperty(
    resolved,
    "blockShadowRealm",
    readBooleanOption("blockShadowRealm", true),
  );
  setOwnDataProperty(
    resolved,
    "blockWebAssembly",
    readBooleanOption("blockWebAssembly", false),
  );
  setOwnDataProperty(resolved, "protoPollution", rawProto ?? "seal");
  setOwnDataProperty(
    resolved,
    "blockDataImports",
    readBooleanOption("blockDataImports", true),
  );
  setOwnDataProperty(resolved, "builtins", builtins);
  setOwnDataProperty(resolved, "prepareStackTrace", rawPrepare ?? "allow");
  setOwnDataProperty(
    resolved,
    "allowOptOut",
    readBooleanOption("allowOptOut", true),
  );
  setOwnDataProperty(resolved, "allowCallers", allowCallers);
  setOwnDataProperty(
    resolved,
    "logViolations",
    readBooleanOption("logViolations", true),
  );
  setOwnDataProperty(
    resolved,
    "logEmptyProbes",
    readBooleanOption("logEmptyProbes", false),
  );
  setOwnDataProperty(resolved, "logger", readOwnOption(options, "logger"));
  return nativeObjectFreeze(resolved) as unknown as ResolvedInstallOptions;
}

function isEmptyFunctionProbe(
  type: NoEvalViolationType,
  args: readonly unknown[],
): boolean {
  if (!safeSetHas(FUNCTION_CTOR_TYPES, type)) {
    return false;
  }
  if (args.length === 0) {
    return true;
  }
  if (args.length === 1 && typeof args[0] === "string") {
    return nativeReflectApply(nativeStringTrim, args[0], EMPTY_ARGS) === "";
  }
  return false;
}

function findCriticalPatchFailures(
  patchFailures: readonly string[],
  excludeViolationTypes: ReadonlySet<NoEvalViolationType>,
): string[] {
  const critical = new NativeArray<string>();
  let count = 0;
  for (let i = 0; i < patchFailures.length; i++) {
    const failedPath = patchFailures[i];
    for (let j = 0; j < CRITICAL_PATCH_PATH_TYPES.length; j++) {
      const pair = CRITICAL_PATCH_PATH_TYPES[j];
      if (
        pair[0] === failedPath &&
        !safeSetHas(excludeViolationTypes, pair[1])
      ) {
        defineIndexProperty(critical, count++, failedPath);
        break;
      }
    }
  }
  return critical;
}

function prepareStackTraceRank(mode: NoEvalPrepareStackTraceMode): number {
  if (mode === "block") return 2;
  if (mode === "sanitize") return 1;
  return 0;
}

function protoPollutionRank(mode: NoEvalProtoPollutionMode): number {
  if (mode === "strict") return 2;
  if (mode === "seal") return 1;
  return 0;
}

function describePolicyDowngrade(
  active: InstalledPermanentPolicy,
  requested: ResolvedInstallOptions,
): string | null {
  if (active.auditMode && !requested.auditMode) {
    return "auditMode is active (requested enforcing lockdown)";
  }
  if (!active.locked && !requested.auditMode) {
    return "realm lock failed critical patch installation";
  }
  for (let i = 0; i < active.excludeViolationTypes.length; i++) {
    const excluded = active.excludeViolationTypes[i];
    if (!safeSetHas(requested.excludeViolationTypes, excluded)) {
      return `violation type "${excluded}" is excluded by active policy`;
    }
  }
  if (requested.blockStringTimers && !active.blockStringTimers) {
    return "blockStringTimers is disabled by active policy";
  }
  if (requested.blockShadowRealm && !active.blockShadowRealm) {
    return "blockShadowRealm is disabled by active policy";
  }
  if (requested.blockWebAssembly && !active.blockWebAssembly) {
    return "blockWebAssembly is disabled by active policy";
  }
  const activeProto = active.protoPollution ?? "allow";
  if (
    protoPollutionRank(requested.protoPollution) >
    protoPollutionRank(activeProto)
  ) {
    return `protoPollution is "${activeProto}" (requested "${requested.protoPollution}")`;
  }
  const requestedDataImports =
    requested.blockDataImports &&
    !safeSetHas(requested.excludeViolationTypes, "data_import");
  if (
    requestedDataImports &&
    !active.blockDataImports &&
    (canEnforceNodeDataImports() || active.blockDataImportsRequested === false)
  ) {
    return "blockDataImports is disabled by active policy";
  }
  if (canEnforceNodeWorkerGuard()) {
    const requestedBuiltinsExcluded = safeSetHas(
      requested.excludeViolationTypes,
      "builtin_module",
    );
    const requestedModuleList = requestedBuiltinsExcluded
      ? []
      : requested.builtins.moduleList;
    if (requestedModuleList.length > 0) {
      const effectiveActiveBuiltins = canEnforceNodeBuiltins()
        ? (active.blockedBuiltins ?? [])
        : (active.blockedBuiltinsRequested ?? active.blockedBuiltins ?? []);
      const activeBlockedSet = createSetFromArray(effectiveActiveBuiltins);
      for (let i = 0; i < requestedModuleList.length; i++) {
        const modName = requestedModuleList[i];
        if (!isBuiltinMatched(activeBlockedSet, modName)) {
          return `built-in module "${modName}" is not blocked by active policy`;
        }
      }
    }
    const requestedNativeAddons =
      requested.builtins.blockNativeAddons &&
      !safeSetHas(requested.excludeViolationTypes, "native_addon");
    if (requestedNativeAddons && !active.blockNativeAddons) {
      return "blockNativeAddons is disabled by active policy";
    }
    const requestedWorkerEval =
      requested.builtins.blockWorkerEval && !requestedBuiltinsExcluded;
    if (requestedWorkerEval && !active.blockWorkerEval) {
      return "blockWorkerEval is disabled by active policy";
    }
    const activePkgFps = active.allowBuiltinPackageFingerprints ?? [];
    if (requestedModuleList.length > 0 && activePkgFps.length > 0) {
      const requestedPkgFps = createSetFromArray(
        fingerprintBuiltinPackageRules(requested.builtins.allowPackages),
      );
      for (let i = 0; i < activePkgFps.length; i++) {
        const fp = activePkgFps[i];
        const barIdx = nativeReflectApply(nativeStringLastIndexOf, fp, ["|"]);
        const builtinName =
          barIdx !== -1
            ? nativeReflectApply(nativeStringSlice, fp, [barIdx + 1])
            : "";
        let weakensRequested = isBuiltinMatched(
          requested.builtins.modules,
          builtinName,
        );
        if (!weakensRequested && builtinName !== "") {
          const prefix = `${builtinName}/`;
          for (let j = 0; j < requested.builtins.moduleList.length; j++) {
            if (
              nativeReflectApply(
                nativeStringStartsWith,
                requested.builtins.moduleList[j],
                [prefix],
              )
            ) {
              weakensRequested = true;
              break;
            }
          }
        }
        if (weakensRequested && !safeSetHas(requestedPkgFps, fp)) {
          return "blockBuiltins.allowPackages has broader allowlist rules in active policy";
        }
      }
    }
  }
  if (
    prepareStackTraceRank(requested.prepareStackTrace) >
    prepareStackTraceRank(active.prepareStackTrace)
  ) {
    return `prepareStackTrace is "${active.prepareStackTrace}" (requested "${requested.prepareStackTrace}")`;
  }
  if (active.allowOptOut && !requested.allowOptOut) {
    return "allowOptOut is enabled by active policy (requested allowOptOut: false)";
  }
  if (!active.logViolations && requested.logViolations) {
    return "logViolations is disabled by active policy (requested logViolations: true)";
  }
  if (active.allowCallerFingerprints.length > 0) {
    const requestedFps = createSetFromArray(
      fingerprintCallerRules(requested.allowCallers),
    );
    for (let i = 0; i < active.allowCallerFingerprints.length; i++) {
      if (!safeSetHas(requestedFps, active.allowCallerFingerprints[i])) {
        return "allowCallers has broader allowlist rules in active policy";
      }
    }
  }
  return null;
}

function createPolicySnapshot(
  resolved: ResolvedInstallOptions,
  locked: boolean,
  hookState: InstalledNodeHooksState,
): InstalledPermanentPolicy {
  const obj = nativeObjectCreate(null) as Record<string, unknown>;
  setOwnDataProperty(obj, "auditMode", resolved.auditMode);
  setOwnDataProperty(obj, "locked", locked);
  setOwnDataProperty(
    obj,
    "excludeViolationTypes",
    nativeObjectFreeze(safeSetToArray(resolved.excludeViolationTypes)),
  );
  setOwnDataProperty(obj, "blockStringTimers", resolved.blockStringTimers);
  setOwnDataProperty(obj, "blockShadowRealm", resolved.blockShadowRealm);
  setOwnDataProperty(obj, "blockWebAssembly", resolved.blockWebAssembly);
  setOwnDataProperty(obj, "protoPollution", resolved.protoPollution);
  setOwnDataProperty(obj, "blockDataImports", hookState.dataImportsActive);
  setOwnDataProperty(
    obj,
    "blockDataImportsRequested",
    resolved.blockDataImports,
  );
  setOwnDataProperty(
    obj,
    "blockedBuiltins",
    hookState.builtinsActive
      ? resolved.builtins.moduleList
      : nativeObjectFreeze([]),
  );
  setOwnDataProperty(
    obj,
    "blockedBuiltinsRequested",
    canEnforceNodeWorkerGuard()
      ? resolved.builtins.moduleList
      : nativeObjectFreeze([]),
  );
  setOwnDataProperty(obj, "blockNativeAddons", hookState.nativeAddonsActive);
  setOwnDataProperty(obj, "blockWorkerEval", hookState.workerEvalActive);
  setOwnDataProperty(
    obj,
    "allowBuiltinPackageFingerprints",
    hookState.builtinsActive ||
      (canEnforceNodeWorkerGuard() && resolved.builtins.enabled)
      ? fingerprintBuiltinPackageRules(resolved.builtins.allowPackages)
      : nativeObjectFreeze([]),
  );
  setOwnDataProperty(obj, "prepareStackTrace", resolved.prepareStackTrace);
  setOwnDataProperty(obj, "allowOptOut", resolved.allowOptOut);
  setOwnDataProperty(
    obj,
    "allowCallerFingerprints",
    fingerprintCallerRules(resolved.allowCallers),
  );
  setOwnDataProperty(obj, "logViolations", resolved.logViolations);
  return nativeObjectFreeze(obj) as unknown as InstalledPermanentPolicy;
}

function readCrossBundlePolicy(): InstalledPermanentPolicy | null {
  const desc = nativeGetOwnPropertyDescriptor(
    globalThis,
    NO_EVAL_POLICY_SYMBOL,
  );
  if (
    !desc ||
    desc.configurable !== false ||
    desc.writable !== false ||
    !isObjectLike(desc.value)
  ) {
    return null;
  }
  return desc.value as InstalledPermanentPolicy;
}

function isNonConfigurableAccessor(target: object, prop: PropertyKey): boolean {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  return (
    desc !== undefined &&
    desc.configurable === false &&
    typeof desc.get === "function"
  );
}

function isRealmLockedAcrossBundles(): boolean {
  const markerDesc = nativeGetOwnPropertyDescriptor(
    globalThis,
    NO_EVAL_LOCKED_SYMBOL,
  );
  if (
    !markerDesc ||
    markerDesc.value !== true ||
    markerDesc.configurable !== false ||
    markerDesc.writable !== false
  ) {
    return false;
  }
  const policy = readCrossBundlePolicy();
  if (policy === null || policy.locked !== true || policy.auditMode) {
    return false;
  }
  let evalExcluded = false;
  for (let i = 0; i < policy.excludeViolationTypes.length; i++) {
    if (policy.excludeViolationTypes[i] === "eval") {
      evalExcluded = true;
      break;
    }
  }
  return (
    isNonConfigurableAccessor(nativeFunctionProto, "constructor") &&
    isNonConfigurableAccessor(globalThis, "Function") &&
    (evalExcluded || isNonConfigurableAccessor(globalThis, "eval"))
  );
}

function assertNoPolicyDowngrade(
  active: InstalledPermanentPolicy,
  requested: ResolvedInstallOptions,
  boundaryFn?: StackBoundaryFn,
): void {
  const reason = describePolicyDowngrade(active, requested);
  if (reason === null) {
    return;
  }
  const message = `no-eval: cannot silently downgrade enforcement — realm was already initialized with a weaker policy (${reason})`;
  const caller = captureImmediateCaller(boundaryFn);
  const violation: NoEvalViolation = nativeObjectFreeze({
    timestamp: getSafeTimestamp(),
    type: "tamper_attempt",
    path: "installNoEval",
    message,
    ...(caller !== undefined ? { caller } : {}),
    stack: captureSafeStackString(),
  });
  emitNoEvalViolationLog(violation, "block", requested);
  throw new nativeError(message);
}

function createDeniedOptOutMethods(
  recordTamper: (
    methodName: string,
    boundaryFn?: StackBoundaryFn,
  ) => NoEvalViolation,
): Pick<NoEvalLockHandle, "allowEval" | "allowEvalAsync"> {
  const deniedAllowEval = function noEvalDeniedAllowEval<T>(
    _fn: () => T,
    _options?: NoEvalAllowOptions,
  ): T {
    const violation = recordTamper(
      "allowEval",
      deniedAllowEval as StackBoundaryFn,
    );
    throw new NoEvalViolationError(violation.message, violation);
  };
  const deniedAllowEvalAsync = async function noEvalDeniedAllowEvalAsync<T>(
    _fn: () => Promise<T>,
    _options?: NoEvalAllowOptions,
  ): Promise<T> {
    const violation = recordTamper(
      "allowEvalAsync",
      deniedAllowEvalAsync as StackBoundaryFn,
    );
    throw new NoEvalViolationError(violation.message, violation);
  };
  return {
    allowEval: deniedAllowEval,
    allowEvalAsync: deniedAllowEvalAsync,
  };
}

function getFunctionFamilyPrototypes(): Array<{
  readonly name: string;
  readonly type: NoEvalViolationType;
  readonly ctor: (...args: unknown[]) => unknown;
  readonly proto: object;
}> {
  const rawFunction = readOwnValue(globalThis, "Function") as (
    ...args: unknown[]
  ) => unknown;
  const entries: Array<{
    readonly name: string;
    readonly type: NoEvalViolationType;
    readonly ctor: (...args: unknown[]) => unknown;
    readonly proto: object;
  }> = [
    {
      name: "Function",
      type: "function_constructor",
      ctor: rawFunction,
      proto: nativeFunctionProto,
    },
  ];
  const samples: ReadonlyArray<
    readonly [string, NoEvalViolationType, unknown]
  > = [
    ["AsyncFunction", "async_function_constructor", async () => {}],
    ["GeneratorFunction", "generator_function_constructor", function* () {}],
    [
      "AsyncGeneratorFunction",
      "async_generator_function_constructor",
      async function* () {},
    ],
  ];
  for (let i = 0; i < samples.length; i++) {
    const [name, type, sample] = samples[i];
    const proto = nativeGetPrototypeOf(sample);
    if (isObjectLike(proto)) {
      const ctor = readOwnValue(proto, "constructor");
      if (typeof ctor === "function") {
        entries.push({
          name,
          type,
          ctor: ctor as (...args: unknown[]) => unknown,
          proto,
        });
      }
    }
  }
  return entries;
}

let permanentReadOnlyHandle: NoEvalLockHandle | null = null;
let permanentInstalledPolicy: InstalledPermanentPolicy | null = null;
let permanentLocked = false;

/** Returns `true` if permanent enforcing `installNoEval()` lockdown is active. */
export function isNoEvalLocked(): boolean {
  if (permanentInstalledPolicy !== null) {
    return permanentLocked;
  }
  return permanentLocked || isRealmLockedAcrossBundles();
}

/**
 * Permanently lock down the current JavaScript realm against dynamic code
 * generation (`eval`, `Function` constructors, `.constructor` escape chains,
 * string-form timers, `ShadowRealm`, `Error.prepareStackTrace`, and optional
 * `WebAssembly`).
 */
export function installNoEval(
  options?: InstallNoEvalOptions,
): NoEvalLockHandle {
  const requested = resolveInstallOptions(options);

  if (permanentReadOnlyHandle !== null) {
    if (permanentInstalledPolicy !== null) {
      assertNoPolicyDowngrade(
        permanentInstalledPolicy,
        requested,
        installNoEval as StackBoundaryFn,
      );
    }
    return permanentReadOnlyHandle;
  }

  const crossBundlePolicy = readCrossBundlePolicy();
  const lockedAcrossBundles = isRealmLockedAcrossBundles();
  if (crossBundlePolicy !== null) {
    assertNoPolicyDowngrade(
      crossBundlePolicy,
      requested,
      installNoEval as StackBoundaryFn,
    );
  }
  if (lockedAcrossBundles || crossBundlePolicy?.auditMode) {
    const isEffectivelyLocked =
      lockedAcrossBundles &&
      (crossBundlePolicy === null || crossBundlePolicy.locked);
    const recordCrossBundleTamper = (
      methodName: string,
      boundaryFn?: StackBoundaryFn,
    ): NoEvalViolation => {
      const caller = captureImmediateCaller(boundaryFn);
      const violation: NoEvalViolation = nativeObjectFreeze({
        timestamp: getSafeTimestamp(),
        type: "tamper_attempt",
        path: `NoEvalLockHandle.${methodName}`,
        message: `NoEvalLockHandle.${methodName} is unavailable on a secondary read-only handle`,
        ...(caller !== undefined ? { caller } : {}),
        stack: captureSafeStackString(),
      });
      emitNoEvalViolationLog(violation, "block", {
        logViolations: true,
        logEmptyProbes: false,
      });
      return violation;
    };
    const denied = createDeniedOptOutMethods(recordCrossBundleTamper);
    const existingHandle: NoEvalLockHandle = nativeObjectFreeze({
      isLocked(): boolean {
        return isEffectivelyLocked;
      },
      getViolations(): readonly NoEvalViolation[] {
        return [];
      },
      clearViolations(): void {
        // Violations are owned by the installing bundle instance
      },
      getPatchFailures(): readonly string[] {
        return [];
      },
      allowEval: denied.allowEval,
      allowEvalAsync: denied.allowEvalAsync,
    });
    permanentLocked = isEffectivelyLocked;
    permanentInstalledPolicy = crossBundlePolicy;
    permanentReadOnlyHandle = existingHandle;
    return existingHandle;
  }

  const resolved = requested;
  const hardLock = !resolved.auditMode;
  const violationStore = createViolationStore(MAX_STORED_VIOLATIONS);
  const patchFailures = new NativeArray<string>();
  let inCallback = false;

  const optOutAls: AsyncContextStorage<OptOutToken> | null =
    resolved.allowOptOut ? createAsyncContextStorage<OptOutToken>() : null;
  const syncOptOutStack = new NativeArray<OptOutToken>();
  const validOptOutTokens = new NativeWeakSet<OptOutToken>();

  const isOptedOut = (type: NoEvalViolationType): boolean => {
    if (!resolved.allowOptOut) {
      return false;
    }
    if (optOutAls !== null) {
      let current = optOutAls.getStore();
      while (
        current !== undefined &&
        isObjectLike(current) &&
        safeWeakSetHas(validOptOutTokens, current)
      ) {
        if (current.active && safeSetHas(current.types, type)) {
          return true;
        }
        current = current.parent;
      }
    }
    for (let i = syncOptOutStack.length - 1; i >= 0; i--) {
      const token = syncOptOutStack[i];
      if (
        safeWeakSetHas(validOptOutTokens, token) &&
        token.active &&
        safeSetHas(token.types, type)
      ) {
        return true;
      }
    }
    return false;
  };

  const shouldBlock = (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ): boolean => {
    if (resolved.auditMode) return false;
    if (safeSetHas(resolved.excludeViolationTypes, type)) return false;
    if (isOptedOut(type)) return false;
    if (
      isAllowedByCaller(
        type,
        resolved.allowCallers,
        boundaryFn,
        explicitCallerLocation,
      )
    )
      return false;
    return true;
  };

  const shouldAudit = (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ): boolean => {
    if (!resolved.auditMode) return false;
    if (safeSetHas(resolved.excludeViolationTypes, type)) return false;
    if (isOptedOut(type)) return false;
    if (
      isAllowedByCaller(
        type,
        resolved.allowCallers,
        boundaryFn,
        explicitCallerLocation,
      )
    )
      return false;
    return true;
  };

  const recordViolation = (
    type: NoEvalViolationType,
    path: string,
    message: string,
    meta?: {
      readonly boundaryFn?: StackBoundaryFn;
      readonly callerOverride?: string;
      readonly mode?: "block" | "audit";
      readonly emptyProbe?: boolean;
    },
  ): NoEvalViolation => {
    const caller =
      meta?.callerOverride ?? captureImmediateCaller(meta?.boundaryFn);
    const isEmptyProbe =
      meta !== undefined &&
      nativeObjectHasOwn(meta, "emptyProbe") &&
      meta.emptyProbe === true;
    const violation = violationStore.record({
      timestamp: getSafeTimestamp(),
      type,
      path,
      message,
      ...(caller !== undefined ? { caller } : {}),
      stack: captureSafeStackString(),
      ...(isEmptyProbe ? { emptyProbe: true } : {}),
    });
    const mode: "block" | "audit" =
      meta?.mode ?? (resolved.auditMode ? "audit" : "block");
    if (!inCallback) {
      inCallback = true;
      try {
        emitNoEvalViolationLog(violation, mode, resolved);
        if (resolved.onViolation) {
          observeAsyncCallback(resolved.onViolation(violation));
        }
      } catch {
        // Never let user telemetry break runtime enforcement
      } finally {
        inCallback = false;
      }
    }
    return violation;
  };

  const recordFailure = (path: string): void => {
    defineIndexProperty(patchFailures, patchFailures.length, path);
  };

  const createBlockingFunctionProxy = <
    T extends (...args: unknown[]) => unknown,
  >(
    targetFn: T,
    path: string,
    type: NoEvalViolationType,
    prototypeOverride?: object,
  ): T => {
    const applyTrap = function noEvalApplyTrap(
      target: T,
      thisArg: unknown,
      args: unknown[],
    ): unknown {
      const emptyProbe = isEmptyFunctionProbe(type, args);
      if (shouldBlock(type, applyTrap as StackBoundaryFn)) {
        const message = `${path} is blocked by no-eval`;
        const violation = recordViolation(type, path, message, {
          boundaryFn: applyTrap as StackBoundaryFn,
          mode: "block",
          emptyProbe,
        });
        throw new NoEvalViolationError(message, violation);
      }
      if (shouldAudit(type, applyTrap as StackBoundaryFn)) {
        recordViolation(type, path, `${path} called (audit mode)`, {
          boundaryFn: applyTrap as StackBoundaryFn,
          mode: "audit",
          emptyProbe,
        });
      }
      return nativeReflectApply(target, thisArg, args);
    };
    const constructTrap = function noEvalConstructTrap(
      target: T,
      args: unknown[],
      newTarget: (...ctorArgs: unknown[]) => unknown,
    ): object {
      const emptyProbe = isEmptyFunctionProbe(type, args);
      if (shouldBlock(type, constructTrap as StackBoundaryFn)) {
        const message = `${path} constructor is blocked by no-eval`;
        const violation = recordViolation(type, path, message, {
          boundaryFn: constructTrap as StackBoundaryFn,
          mode: "block",
          emptyProbe,
        });
        throw new NoEvalViolationError(message, violation);
      }
      if (shouldAudit(type, constructTrap as StackBoundaryFn)) {
        recordViolation(type, path, `${path} constructor called (audit mode)`, {
          boundaryFn: constructTrap as StackBoundaryFn,
          mode: "audit",
          emptyProbe,
        });
      }
      return nativeReflectConstruct(target, args, newTarget);
    };
    const traps: ProxyHandler<T> = {
      apply: applyTrap,
      construct: constructTrap,
    };
    if (prototypeOverride !== undefined) {
      traps.getPrototypeOf = function noEvalGetPrototypeOfTrap(): object {
        return prototypeOverride;
      };
    }
    return new nativeProxy(targetFn, createNullProtoProxyHandler(traps));
  };

  const installGuardedAccessor = (
    target: object,
    prop: PropertyKey,
    proxyValue: unknown,
    path: string,
    allowSubclassReceiver = false,
  ): boolean => {
    const origDesc = nativeGetOwnPropertyDescriptor(target, prop);
    if (origDesc && !origDesc.configurable) {
      recordFailure(path);
      return false;
    }
    let assignedValue = readOwnValue(target, prop);
    let assignedWhenUnblocked = false;
    const guardedGet = function noEvalAccessorGet(): unknown {
      return assignedWhenUnblocked &&
        !shouldBlock("tamper_attempt", guardedGet as StackBoundaryFn)
        ? assignedValue
        : proxyValue;
    };
    const guardedSet = function noEvalAccessorSet(
      this: unknown,
      value: unknown,
    ): void {
      if (allowSubclassReceiver && this !== target) {
        const forwardedToTarget = assignOnNonTargetReceiver(
          target,
          this,
          prop,
          value,
          guardedGet,
          guardedSet,
          accessorDesc,
        );
        if (!forwardedToTarget) {
          return;
        }
      }
      if (shouldBlock("tamper_attempt", guardedSet as StackBoundaryFn)) {
        const message = `${path} modification is blocked by no-eval`;
        const violation = recordViolation("tamper_attempt", path, message, {
          boundaryFn: guardedSet as StackBoundaryFn,
          mode: "block",
        });
        throw new NoEvalViolationError(message, violation);
      }
      if (shouldAudit("tamper_attempt", guardedSet as StackBoundaryFn)) {
        recordViolation(
          "tamper_attempt",
          path,
          `${path} modification attempted (audit mode)`,
          { boundaryFn: guardedSet as StackBoundaryFn, mode: "audit" },
        );
      }
      assignedValue = value;
      assignedWhenUnblocked = true;
    };
    const accessorDesc = createNullProtoAccessorDescriptor(
      guardedGet,
      guardedSet,
      origDesc?.enumerable ?? false,
      !hardLock,
    );
    try {
      nativeDefineProperty(target, prop, accessorDesc);
      return true;
    } catch {
      recordFailure(path);
      return false;
    }
  };

  const patchPrototypeConstructor = (
    prototype: object,
    proxyValue: unknown,
    path: string,
  ): boolean =>
    installGuardedAccessor(prototype, "constructor", proxyValue, path, true);

  // 1. globalThis.eval — skip patching when "eval" is excluded so direct
  // lexical `eval("localVar")` retains intrinsic `%eval%` local-scope semantics.
  if (!safeSetHas(resolved.excludeViolationTypes, "eval")) {
    const rawEval = readOwnValue(globalThis, "eval");
    if (typeof rawEval === "function") {
      const evalProxy = createBlockingFunctionProxy(
        rawEval as (...args: unknown[]) => unknown,
        "globalThis.eval",
        "eval",
      );
      installGuardedAccessor(globalThis, "eval", evalProxy, "globalThis.eval");
    }
  }

  // 2. Function family (globalThis.Function + 4 .prototype.constructor chains)
  const familyEntries = getFunctionFamilyPrototypes();
  let functionProxy: object | undefined;
  for (let i = 0; i < familyEntries.length; i++) {
    const entry = familyEntries[i];
    const proxy = createBlockingFunctionProxy(
      entry.ctor,
      entry.name === "Function" ? "globalThis.Function" : entry.name,
      entry.type,
      entry.name === "Function" ? undefined : functionProxy,
    );
    if (entry.name === "Function") {
      functionProxy = proxy;
      installGuardedAccessor(
        globalThis,
        "Function",
        proxy,
        "globalThis.Function",
      );
    }
    patchPrototypeConstructor(
      entry.proto,
      proxy,
      `${entry.name}.prototype.constructor`,
    );
  }

  // 3. Error.stackTraceLimit & Error.prepareStackTrace
  if (hardLock) {
    lockErrorStackTraceLimit();
  }
  const preparePatched = installErrorPrepareStackTraceGuard({
    mode: resolved.prepareStackTrace,
    hardLock,
    shouldBlock: (boundaryFn) =>
      shouldBlock("error_prepare_stack_trace", boundaryFn),
    shouldAudit: (boundaryFn) =>
      shouldAudit("error_prepare_stack_trace", boundaryFn),
    recordViolation: (message, boundaryFn, mode) =>
      recordViolation(
        "error_prepare_stack_trace",
        "Error.prepareStackTrace",
        message,
        { boundaryFn, mode },
      ),
  });
  if (!preparePatched) {
    recordFailure("Error.prepareStackTrace");
  }

  // 4. String-form setTimeout / setInterval (fast fixed-arity wrapper — zero Proxy apply tax!)
  if (resolved.blockStringTimers) {
    for (const timerName of ["setTimeout", "setInterval"] as const) {
      const rawTimerVal = readOwnValue(globalThis, timerName);
      if (typeof rawTimerVal !== "function") continue;
      const rawTimer = rawTimerVal as (...args: unknown[]) => unknown;
      const path = `globalThis.${timerName}`;
      const timerWrapper = function noEvalTimerGuard(
        callback: unknown,
        delay?: unknown,
        a2?: unknown,
        a3?: unknown,
      ): unknown {
        if (new.target !== undefined) {
          throw new nativeTypeError(`${timerName} is not a constructor`);
        }
        // biome-ignore lint/complexity/noArguments: zero-allocation fast path for hot setTimeout/setInterval calls
        const len = arguments.length;
        if (typeof callback === "function") {
          if (len === 2) return rawTimer(callback, delay);
          if (len === 1) return rawTimer(callback);
          if (len === 3) return rawTimer(callback, delay, a2);
          if (len === 4) return rawTimer(callback, delay, a2, a3);
          const fwd = new NativeArray<unknown>(len);
          for (let i = 0; i < len; i++) {
            // biome-ignore lint/complexity/noArguments: forward 5+ timer arguments without rest-array allocation on common 1..4 arg calls
            defineIndexProperty(fwd, i, arguments[i]);
          }
          return nativeReflectApply(rawTimer, undefined, fwd);
        }
        if (len > 0) {
          if (
            shouldBlock("timer_string_eval", timerWrapper as StackBoundaryFn)
          ) {
            const message = `${path} with a non-function callback is blocked by no-eval`;
            const violation = recordViolation(
              "timer_string_eval",
              path,
              message,
              { boundaryFn: timerWrapper as StackBoundaryFn, mode: "block" },
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            shouldAudit("timer_string_eval", timerWrapper as StackBoundaryFn)
          ) {
            recordViolation(
              "timer_string_eval",
              path,
              `${path} called with a non-function callback (audit mode)`,
              { boundaryFn: timerWrapper as StackBoundaryFn, mode: "audit" },
            );
          }
        }
        const fwd = new NativeArray<unknown>(len);
        for (let i = 0; i < len; i++) {
          // biome-ignore lint/complexity/noArguments: forward non-function timer arguments to native timer
          defineIndexProperty(fwd, i, arguments[i]);
        }
        return nativeReflectApply(rawTimer, undefined, fwd);
      };
      try {
        nativeDefineProperty(
          timerWrapper,
          "name",
          createNullProtoDataDescriptor(timerName, false, false, true),
        );
        nativeDefineProperty(
          timerWrapper,
          "length",
          createNullProtoDataDescriptor(
            readOwnValue(rawTimer as object, "length") ?? 1,
            false,
            false,
            true,
          ),
        );
        const symbols = nativeGetOwnPropertySymbols(rawTimer as object);
        for (let i = 0; i < symbols.length; i++) {
          const sym = symbols[i];
          const symDesc = nativeGetOwnPropertyDescriptor(
            rawTimer as object,
            sym,
          );
          if (!symDesc) continue;
          if (nativeObjectHasOwn(symDesc, "value")) {
            nativeDefineProperty(
              timerWrapper,
              sym,
              createNullProtoDataDescriptor(
                symDesc.value,
                Boolean(symDesc.writable),
                Boolean(symDesc.enumerable),
                Boolean(symDesc.configurable),
              ),
            );
          } else {
            nativeDefineProperty(
              timerWrapper,
              sym,
              createNullProtoAccessorDescriptor(
                symDesc.get as (() => unknown) | undefined,
                symDesc.set as ((v: unknown) => void) | undefined,
                Boolean(symDesc.enumerable),
                Boolean(symDesc.configurable),
              ),
            );
          }
        }
      } catch {
        // Best-effort metadata preservation
      }
      installGuardedAccessor(globalThis, timerName, timerWrapper, path);
    }
  }

  // 5. ShadowRealm + ShadowRealm.prototype.{constructor,evaluate,importValue}
  if (resolved.blockShadowRealm) {
    const rawShadowRealm = readOwnValue(globalThis, "ShadowRealm");
    if (typeof rawShadowRealm === "function") {
      const srProxy = createBlockingFunctionProxy(
        rawShadowRealm as (...args: unknown[]) => unknown,
        "globalThis.ShadowRealm",
        "shadow_realm",
      );
      installGuardedAccessor(
        globalThis,
        "ShadowRealm",
        srProxy,
        "globalThis.ShadowRealm",
      );
      const srProto = readOwnValue(rawShadowRealm as object, "prototype");
      if (isObjectLike(srProto)) {
        patchPrototypeConstructor(
          srProto,
          srProxy,
          "ShadowRealm.prototype.constructor",
        );
        for (const methodName of ["evaluate", "importValue"] as const) {
          const rawMethod = readOwnValue(srProto, methodName);
          if (typeof rawMethod !== "function") continue;
          const srPath = `ShadowRealm.prototype.${methodName}`;
          const methodProxy = createBlockingFunctionProxy(
            rawMethod as (...args: unknown[]) => unknown,
            srPath,
            "shadow_realm",
          );
          installGuardedAccessor(srProto, methodName, methodProxy, srPath);
        }
      }
    }
  }

  // 6. Opt-in WebAssembly protection
  if (resolved.blockWebAssembly) {
    const rawWasm = readOwnValue(globalThis, "WebAssembly");
    if (isObjectLike(rawWasm)) {
      for (const methodName of [
        "compile",
        "compileStreaming",
        "instantiate",
        "instantiateStreaming",
        "Module",
        "Instance",
      ] as const) {
        const rawMember = readOwnValue(rawWasm, methodName);
        if (typeof rawMember !== "function") continue;
        const memberPath = `WebAssembly.${methodName}`;
        const memberProxy = createBlockingFunctionProxy(
          rawMember as (...args: unknown[]) => unknown,
          memberPath,
          "webassembly",
        );
        installGuardedAccessor(rawWasm, methodName, memberProxy, memberPath);
        if (methodName === "Module" || methodName === "Instance") {
          const memberProto = readOwnValue(rawMember as object, "prototype");
          if (isObjectLike(memberProto)) {
            patchPrototypeConstructor(
              memberProto,
              memberProxy,
              `${memberPath}.prototype.constructor`,
            );
          }
        }
      }
    }
  }

  // 7. Node.js module hooks (`blockDataImports` + opt-in `blockBuiltins` / `dlopen` / `Worker({ eval: true })`)
  const installedHookState = installNodeHooks({
    blockDataImports: resolved.blockDataImports,
    builtins: resolved.builtins,
    excludeViolationTypes: resolved.excludeViolationTypes,
    shouldBlock,
    shouldAudit,
    recordViolation,
    recordFailure,
    createBlockingFunctionProxy,
    installGuardedAccessor,
    patchPrototypeConstructor,
  });

  // 8. Prototype-pollution hardening (`protoPollution`: "seal" | "strict" | "allow")
  installProtoPollutionGuard({
    mode: resolved.protoPollution,
    hardLock,
    excluded: safeSetHas(resolved.excludeViolationTypes, "proto_pollution"),
    shouldBlock: (boundaryFn) => shouldBlock("proto_pollution", boundaryFn),
    shouldAudit: (boundaryFn) => shouldAudit("proto_pollution", boundaryFn),
    recordViolation: (path, message, boundaryFn, mode) =>
      recordViolation("proto_pollution", path, message, { boundaryFn, mode }),
    recordFailure,
  });

  const patchFailuresSnapshot: readonly string[] = cloneArray(patchFailures);
  const criticalFailures = findCriticalPatchFailures(
    patchFailuresSnapshot,
    resolved.excludeViolationTypes,
  );
  const hasCriticalFailure = criticalFailures.length > 0;
  const isEffectivelyLocked = !resolved.auditMode && !hasCriticalFailure;

  if (hasCriticalFailure) {
    let failedList = "";
    for (let i = 0; i < criticalFailures.length; i++) {
      if (i > 0) failedList += ", ";
      failedList += criticalFailures[i];
    }
    recordViolation(
      "tamper_attempt",
      "installNoEval",
      `installNoEval failed to patch critical enforcement target(s): ${failedList}`,
      {
        boundaryFn: installNoEval as StackBoundaryFn,
        mode: resolved.auditMode ? "audit" : "block",
      },
    );
  }

  const installedPolicy = createPolicySnapshot(
    resolved,
    isEffectivelyLocked,
    installedHookState,
  );
  permanentInstalledPolicy = installedPolicy;
  permanentLocked = isEffectivelyLocked;

  try {
    nativeDefineProperty(
      globalThis,
      NO_EVAL_LOCKED_SYMBOL,
      createNullProtoDataDescriptor(isEffectivelyLocked, false, false, false),
    );
  } catch {
    // Non-extensible globalThis; local permanentLocked still tracks lock state
  }
  try {
    nativeDefineProperty(
      globalThis,
      NO_EVAL_POLICY_SYMBOL,
      createNullProtoDataDescriptor(installedPolicy, false, false, false),
    );
  } catch {
    // Non-extensible globalThis; local permanentInstalledPolicy still tracks policy
  }

  const deniedOptOut = createDeniedOptOutMethods((methodName, boundaryFn) => {
    const path = `NoEvalLockHandle.${methodName}`;
    const message = resolved.allowOptOut
      ? `${path} is unavailable on a secondary read-only handle`
      : `${path} is disabled because allowOptOut is false`;
    return recordViolation("tamper_attempt", path, message, {
      boundaryFn,
      mode: "block",
    });
  });

  permanentReadOnlyHandle = nativeObjectFreeze({
    isLocked(): boolean {
      return isEffectivelyLocked;
    },
    getViolations(): readonly NoEvalViolation[] {
      return violationStore.list();
    },
    clearViolations(): void {
      // Secondary read-only handles cannot clear the primary owner's violations
    },
    getPatchFailures(): readonly string[] {
      return cloneArray(patchFailuresSnapshot);
    },
    allowEval: deniedOptOut.allowEval,
    allowEvalAsync: deniedOptOut.allowEvalAsync,
  });

  if (!resolved.allowOptOut) {
    return nativeObjectFreeze({
      isLocked(): boolean {
        return isEffectivelyLocked;
      },
      getViolations(): readonly NoEvalViolation[] {
        return violationStore.list();
      },
      clearViolations(): void {
        violationStore.clear();
      },
      getPatchFailures(): readonly string[] {
        return cloneArray(patchFailuresSnapshot);
      },
      allowEval: deniedOptOut.allowEval,
      allowEvalAsync: deniedOptOut.allowEvalAsync,
    });
  }

  const createOptOutToken = (
    allowOptions?: NoEvalAllowOptions,
  ): OptOutToken => {
    const rawTypes = readOwnOption(allowOptions, "types");
    const types: ReadonlySet<NoEvalViolationType> =
      rawTypes !== undefined
        ? createSetFromArray(rawTypes)
        : createSetFromArray(DEFAULT_CODEGEN_VIOLATION_TYPES);
    const parent = optOutAls !== null ? optOutAls.getStore() : undefined;
    const validParent =
      parent !== undefined &&
      isObjectLike(parent) &&
      safeWeakSetHas(validOptOutTokens, parent)
        ? parent
        : undefined;
    const token = nativeObjectCreate(null) as OptOutToken;
    nativeDefineProperty(
      token,
      "active",
      createNullProtoDataDescriptor(true, true, true, false),
    );
    nativeDefineProperty(
      token,
      "types",
      createNullProtoDataDescriptor(types, false, true, false),
    );
    if (validParent !== undefined) {
      nativeDefineProperty(
        token,
        "parent",
        createNullProtoDataDescriptor(validParent, false, true, false),
      );
    }
    safeWeakSetAdd(validOptOutTokens, token);
    return token;
  };

  return nativeObjectFreeze({
    isLocked(): boolean {
      return isEffectivelyLocked;
    },
    getViolations(): readonly NoEvalViolation[] {
      return violationStore.list();
    },
    clearViolations(): void {
      violationStore.clear();
    },
    getPatchFailures(): readonly string[] {
      return cloneArray(patchFailuresSnapshot);
    },
    allowEval<T>(fn: () => T, allowOptions?: NoEvalAllowOptions): T {
      const token = createOptOutToken(allowOptions);
      if (optOutAls !== null) {
        try {
          return optOutAls.run(token, fn);
        } finally {
          token.active = false;
        }
      }
      defineIndexProperty(syncOptOutStack, syncOptOutStack.length, token);
      try {
        return fn();
      } finally {
        token.active = false;
        syncOptOutStack.length = syncOptOutStack.length - 1;
      }
    },
    async allowEvalAsync<T>(
      fn: () => Promise<T>,
      allowOptions?: NoEvalAllowOptions,
    ): Promise<T> {
      if (optOutAls === null) {
        throw new nativeError(
          "no-eval: allowEvalAsync() requires AsyncLocalStorage (unavailable in this runtime); use synchronous allowEval() instead.",
        );
      }
      const token = createOptOutToken(allowOptions);
      try {
        return await optOutAls.run(token, fn);
      } finally {
        token.active = false;
      }
    },
  });
}
