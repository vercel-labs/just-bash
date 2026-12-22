/**
 * Core runtime hardening engine for `no-eval`.
 *
 * Zero Node-only imports: works natively in Node.js, Bun, Deno, Edge runtimes,
 * and Browsers.
 */

import {
  type InstallNoEvalOptions,
  type NoEvalLockHandle,
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";

// Capture native primordials before any patches are installed so our own
// patching, teardown, and proxy forwarding never self-block or get tampered.
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeReflectApply = Reflect.apply;
const nativeReflectConstruct = Reflect.construct;
const nativeReflectDeleteProperty = Reflect.deleteProperty;
const nativeReflectDefineProperty = Reflect.defineProperty;
const nativeReflectSetPrototypeOf = Reflect.setPrototypeOf;
const nativeReflectOwnKeys = Reflect.ownKeys;
const nativeProxy = Proxy;
const nativeError = Error;
const nativeFunction = Function;
const nativeFunctionProto = Function.prototype;
const nativeObject = Object;
const nativeObjectProto = Object.prototype;
const nativeReflect = Reflect;
const nativeDateNow = Date.now;
const nativePerformance =
  typeof performance !== "undefined" ? performance : undefined;
const nativePerformanceTimeOrigin = nativePerformance?.timeOrigin;
const nativePerformanceNow =
  typeof nativePerformance?.now === "function"
    ? nativePerformance.now.bind(nativePerformance)
    : undefined;

const MAX_STORED_VIOLATIONS = 1000;

export function getSafeTimestamp(): number {
  if (
    typeof nativePerformanceTimeOrigin === "number" &&
    typeof nativePerformanceNow === "function"
  ) {
    return Math.floor(nativePerformanceTimeOrigin + nativePerformanceNow());
  }
  return nativeDateNow();
}

export function generateExecutionId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export interface ResolvedNoEvalConfig {
  readonly enabled: boolean;
  readonly auditMode: boolean;
  readonly onViolation?: (violation: NoEvalViolation) => void;
  readonly excludeViolationTypes: ReadonlySet<NoEvalViolationType>;
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly blockErrorPrepareStackTrace: boolean;
}

export function resolveNoEvalConfig(
  options?: InstallNoEvalOptions & { enabled?: boolean },
): ResolvedNoEvalConfig {
  return {
    enabled: options?.enabled ?? true,
    auditMode: options?.auditMode ?? false,
    onViolation: options?.onViolation,
    excludeViolationTypes: new Set(options?.excludeViolationTypes ?? []),
    blockStringTimers: options?.blockStringTimers ?? true,
    blockShadowRealm: options?.blockShadowRealm ?? true,
    blockWebAssembly: options?.blockWebAssembly ?? false,
    blockErrorPrepareStackTrace: options?.blockErrorPrepareStackTrace ?? true,
  };
}

export function configsEqual(
  left: ResolvedNoEvalConfig,
  right: ResolvedNoEvalConfig,
): boolean {
  if (
    left.enabled !== right.enabled ||
    left.auditMode !== right.auditMode ||
    left.onViolation !== right.onViolation ||
    left.blockStringTimers !== right.blockStringTimers ||
    left.blockShadowRealm !== right.blockShadowRealm ||
    left.blockWebAssembly !== right.blockWebAssembly ||
    left.blockErrorPrepareStackTrace !== right.blockErrorPrepareStackTrace
  ) {
    return false;
  }
  if (left.excludeViolationTypes.size !== right.excludeViolationTypes.size) {
    return false;
  }
  for (const item of left.excludeViolationTypes) {
    if (!right.excludeViolationTypes.has(item)) {
      return false;
    }
  }
  return true;
}

export type FeatureFlag =
  | "blockStringTimers"
  | "blockShadowRealm"
  | "blockWebAssembly"
  | "blockErrorPrepareStackTrace";

export interface PatchFeatureSet {
  readonly blockStringTimers: boolean;
  readonly blockShadowRealm: boolean;
  readonly blockWebAssembly: boolean;
  readonly blockErrorPrepareStackTrace: boolean;
}

export interface PatchController {
  isActive(): boolean;
  shouldBlock(type: NoEvalViolationType): boolean;
  shouldAudit(type: NoEvalViolationType): boolean;
  isFeatureEnabled(feature: FeatureFlag): boolean;
  recordViolation(
    type: NoEvalViolationType,
    path: string,
    message: string,
  ): NoEvalViolation;
}

interface OriginalDescriptorEntry {
  readonly target: object;
  readonly prop: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
}

export interface AppliedPatchSession {
  readonly patchFailures: readonly string[];
  ensureWebAssemblyPatched(): void;
  ensureShadowRealmPatched(): void;
  ensureStringTimersPatched(): void;
  ensureErrorPrepareStackTracePatched(): void;
  restore(): void;
}

function isObjectLike(value: unknown): value is object {
  return (
    (typeof value === "object" || typeof value === "function") && value !== null
  );
}

/**
 * Coerce a property key once to a primitive `string | symbol` so stateful
 * `toString()` / `[Symbol.toPrimitive]()` objects cannot bypass property
 * allow/deny checks via TOCTOU.
 */
function toPropertyKey(value: unknown): PropertyKey {
  if (typeof value === "string" || typeof value === "symbol") {
    return value;
  }
  if (isObjectLike(value)) {
    const toPrim = (value as Record<PropertyKey, unknown>)[Symbol.toPrimitive];
    if (typeof toPrim === "function") {
      const prim = nativeReflectApply(
        toPrim as (hint: string) => unknown,
        value,
        ["string"],
      );
      if (typeof prim === "symbol") {
        return prim;
      }
      return String(prim);
    }
  }
  return String(value);
}

function getFunctionFamilyPrototypes(): {
  asyncFnProto: object | null;
  genFnProto: object | null;
  asyncGenFnProto: object | null;
} {
  let asyncFnProto: object | null = null;
  let genFnProto: object | null = null;
  let asyncGenFnProto: object | null = null;

  try {
    const proto = nativeGetPrototypeOf(async () => {});
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      asyncFnProto = proto;
    }
  } catch {
    // Environment does not support async functions
  }

  try {
    const proto = nativeGetPrototypeOf(function* () {});
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      genFnProto = proto;
    }
  } catch {
    // Environment does not support generator functions
  }

  try {
    const proto = nativeGetPrototypeOf(async function* () {});
    if (
      isObjectLike(proto) &&
      proto !== nativeFunctionProto &&
      proto !== asyncFnProto &&
      proto !== genFnProto
    ) {
      asyncGenFnProto = proto;
    }
  } catch {
    // Environment does not support async generator functions
  }

  return { asyncFnProto, genFnProto, asyncGenFnProto };
}

function readOwnValue(target: object, prop: PropertyKey): unknown {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  if (!desc) {
    return (target as Record<PropertyKey, unknown>)[prop];
  }
  if ("value" in desc) {
    return desc.value;
  }
  if (typeof desc.get === "function") {
    return nativeReflectApply(desc.get, target, []);
  }
  return undefined;
}

function createBlockingFunctionProxy<T extends (...args: unknown[]) => unknown>(
  original: T,
  path: string,
  violationType: NoEvalViolationType,
  controller: PatchController,
  featureGate?: FeatureFlag,
  prototypeOverride?: object,
): T {
  const isGatedEnabled = (): boolean =>
    featureGate === undefined || controller.isFeatureEnabled(featureGate);

  const handler: ProxyHandler<T> = {
    apply(target, thisArg, args) {
      if (
        controller.isActive() &&
        isGatedEnabled() &&
        controller.shouldBlock(violationType)
      ) {
        const message = `${path} is blocked by no-eval`;
        const violation = controller.recordViolation(
          violationType,
          path,
          message,
        );
        throw new NoEvalViolationError(message, violation);
      }
      if (
        controller.isActive() &&
        isGatedEnabled() &&
        controller.shouldAudit(violationType)
      ) {
        controller.recordViolation(
          violationType,
          path,
          `${path} called (audit mode)`,
        );
      }
      return nativeReflectApply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      if (
        controller.isActive() &&
        isGatedEnabled() &&
        controller.shouldBlock(violationType)
      ) {
        const message = `${path} constructor is blocked by no-eval`;
        const violation = controller.recordViolation(
          violationType,
          path,
          message,
        );
        throw new NoEvalViolationError(message, violation);
      }
      if (
        controller.isActive() &&
        isGatedEnabled() &&
        controller.shouldAudit(violationType)
      ) {
        controller.recordViolation(
          violationType,
          path,
          `${path} constructor called (audit mode)`,
        );
      }
      return nativeReflectConstruct(target, args, newTarget);
    },
  };

  if (prototypeOverride !== undefined) {
    handler.getPrototypeOf = () => prototypeOverride;
  }

  return new nativeProxy(original, handler);
}

/**
 * Apply all `no-eval` runtime patches.
 *
 * When `permanent` is `true`, descriptors are made non-configurable where
 * supported and no restoration state is retained.
 * When `permanent` is `false`, all descriptors stay `configurable: true` and
 * `session.restore()` cleanly restores every original descriptor.
 */
export function applyNoEvalPatches(
  controller: PatchController,
  initialFeatures: PatchFeatureSet,
  permanent: boolean,
): AppliedPatchSession {
  const originals: OriginalDescriptorEntry[] = [];
  const patchFailures: string[] = [];
  const structuralProtectedTargets = new Set<object>();
  const protectedProperties = new Map<object, Set<PropertyKey>>();

  const addProtectedProperty = (target: object, prop: PropertyKey): void => {
    let props = protectedProperties.get(target);
    if (!props) {
      props = new Set<PropertyKey>();
      protectedProperties.set(target, props);
    }
    props.add(prop);
  };

  const recordOriginal = (
    target: object,
    prop: PropertyKey,
    descriptor: PropertyDescriptor | undefined,
  ): void => {
    if (!permanent) {
      originals.push({ target, prop, descriptor });
    }
  };

  const installGuardedAccessor = (
    target: object,
    prop: string,
    proxyValue: unknown,
    path: string,
    featureGate?: FeatureFlag,
  ): boolean => {
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(target, prop);
      if (originalDescriptor && !originalDescriptor.configurable) {
        patchFailures.push(path);
        return false;
      }
      recordOriginal(target, prop, originalDescriptor);
      addProtectedProperty(target, prop);

      let fallbackValue = readOwnValue(target, prop);

      nativeDefineProperty(target, prop, {
        get() {
          if (
            controller.isActive() &&
            (featureGate === undefined ||
              controller.isFeatureEnabled(featureGate))
          ) {
            return proxyValue;
          }
          return fallbackValue;
        },
        set(value: unknown) {
          const gated =
            featureGate === undefined ||
            controller.isFeatureEnabled(featureGate);
          if (
            controller.isActive() &&
            gated &&
            controller.shouldBlock("tamper_attempt")
          ) {
            const message = `${path} modification is blocked by no-eval`;
            const violation = controller.recordViolation(
              "tamper_attempt",
              path,
              message,
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            controller.isActive() &&
            gated &&
            controller.shouldAudit("tamper_attempt")
          ) {
            controller.recordViolation(
              "tamper_attempt",
              path,
              `${path} modification attempted (audit mode)`,
            );
          }
          if (!permanent) {
            fallbackValue = value;
          }
        },
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent,
      });
      return true;
    } catch {
      patchFailures.push(path);
      return false;
    }
  };

  // 1. Capture Function-family constructors before patching `.prototype.constructor`
  const { asyncFnProto, genFnProto, asyncGenFnProto } =
    getFunctionFamilyPrototypes();
  const rawEval = readOwnValue(globalThis, "eval");
  const rawFunction = readOwnValue(globalThis, "Function") ?? nativeFunction;
  const rawAsyncFunction = asyncFnProto
    ? readOwnValue(asyncFnProto, "constructor")
    : undefined;
  const rawGeneratorFunction = genFnProto
    ? readOwnValue(genFnProto, "constructor")
    : undefined;
  const rawAsyncGeneratorFunction = asyncGenFnProto
    ? readOwnValue(asyncGenFnProto, "constructor")
    : undefined;

  // 2. Build blocking proxies for eval & all 4 Function-family constructors
  const evalProxy =
    typeof rawEval === "function"
      ? createBlockingFunctionProxy(
          rawEval as (...args: unknown[]) => unknown,
          "globalThis.eval",
          "eval",
          controller,
        )
      : undefined;

  const functionProxy =
    typeof rawFunction === "function"
      ? createBlockingFunctionProxy(
          rawFunction as (...args: unknown[]) => unknown,
          "globalThis.Function",
          "function_constructor",
          controller,
        )
      : undefined;

  const asyncFunctionProxy =
    typeof rawAsyncFunction === "function"
      ? createBlockingFunctionProxy(
          rawAsyncFunction as (...args: unknown[]) => unknown,
          "AsyncFunction",
          "async_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  const generatorFunctionProxy =
    typeof rawGeneratorFunction === "function"
      ? createBlockingFunctionProxy(
          rawGeneratorFunction as (...args: unknown[]) => unknown,
          "GeneratorFunction",
          "generator_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  const asyncGeneratorFunctionProxy =
    typeof rawAsyncGeneratorFunction === "function"
      ? createBlockingFunctionProxy(
          rawAsyncGeneratorFunction as (...args: unknown[]) => unknown,
          "AsyncGeneratorFunction",
          "async_generator_function_constructor",
          controller,
          undefined,
          functionProxy,
        )
      : undefined;

  // 3. Patch globalThis.eval and globalThis.Function
  if (evalProxy !== undefined) {
    installGuardedAccessor(globalThis, "eval", evalProxy, "globalThis.eval");
    structuralProtectedTargets.add(rawEval as object);
    structuralProtectedTargets.add(evalProxy as object);
  }
  if (functionProxy !== undefined) {
    installGuardedAccessor(
      globalThis,
      "Function",
      functionProxy,
      "globalThis.Function",
    );
    structuralProtectedTargets.add(rawFunction as object);
    structuralProtectedTargets.add(functionProxy as object);
    addProtectedProperty(rawFunction as object, "prototype");
    addProtectedProperty(functionProxy as object, "prototype");
  }

  // 4. Patch all 4 Function-family `.prototype.constructor` chains
  const patchPrototypeConstructor = (
    prototype: object,
    proxyCtor: unknown,
    path: string,
  ): void => {
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        prototype,
        "constructor",
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        patchFailures.push(path);
        return;
      }
      recordOriginal(prototype, "constructor", originalDescriptor);
      addProtectedProperty(prototype, "constructor");
      structuralProtectedTargets.add(prototype);

      nativeDefineProperty(prototype, "constructor", {
        get() {
          return proxyCtor;
        },
        set(value: unknown) {
          // Preserve legitimate subclass / instance `this.constructor = ...`
          // assignments when `this` is NOT the prototype itself.
          if (this !== prototype && isObjectLike(this)) {
            nativeDefineProperty(this, "constructor", {
              value,
              writable: true,
              enumerable: true,
              configurable: true,
            });
            return;
          }
          if (
            controller.isActive() &&
            controller.shouldBlock("tamper_attempt")
          ) {
            const message = `${path} modification is blocked by no-eval`;
            const violation = controller.recordViolation(
              "tamper_attempt",
              path,
              message,
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            controller.isActive() &&
            controller.shouldAudit("tamper_attempt")
          ) {
            controller.recordViolation(
              "tamper_attempt",
              path,
              `${path} modification attempted (audit mode)`,
            );
          }
          if (!permanent) {
            nativeDefineProperty(prototype, "constructor", {
              value,
              writable: true,
              enumerable: false,
              configurable: true,
            });
          }
        },
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent,
      });
    } catch {
      patchFailures.push(path);
    }
  };

  if (functionProxy !== undefined) {
    patchPrototypeConstructor(
      nativeFunctionProto,
      functionProxy,
      "Function.prototype.constructor",
    );
  }
  if (asyncFnProto && asyncFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      asyncFnProto,
      asyncFunctionProxy,
      "AsyncFunction.prototype.constructor",
    );
    structuralProtectedTargets.add(rawAsyncFunction as object);
    structuralProtectedTargets.add(asyncFunctionProxy as object);
    addProtectedProperty(rawAsyncFunction as object, "prototype");
    addProtectedProperty(asyncFunctionProxy as object, "prototype");
  }
  if (genFnProto && generatorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      genFnProto,
      generatorFunctionProxy,
      "GeneratorFunction.prototype.constructor",
    );
    structuralProtectedTargets.add(rawGeneratorFunction as object);
    structuralProtectedTargets.add(generatorFunctionProxy as object);
    addProtectedProperty(rawGeneratorFunction as object, "prototype");
    addProtectedProperty(generatorFunctionProxy as object, "prototype");
  }
  if (asyncGenFnProto && asyncGeneratorFunctionProxy !== undefined) {
    patchPrototypeConstructor(
      asyncGenFnProto,
      asyncGeneratorFunctionProxy,
      "AsyncGeneratorFunction.prototype.constructor",
    );
    structuralProtectedTargets.add(rawAsyncGeneratorFunction as object);
    structuralProtectedTargets.add(asyncGeneratorFunctionProxy as object);
    addProtectedProperty(rawAsyncGeneratorFunction as object, "prototype");
    addProtectedProperty(asyncGeneratorFunctionProxy as object, "prototype");
  }

  // 5. Error.prepareStackTrace protection
  let errorPrepareStackTracePatched = false;
  const ensureErrorPrepareStackTracePatched = (): void => {
    if (errorPrepareStackTracePatched) return;
    errorPrepareStackTracePatched = true;

    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        nativeError,
        "prepareStackTrace",
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        patchFailures.push("Error.prepareStackTrace");
      } else {
        recordOriginal(nativeError, "prepareStackTrace", originalDescriptor);
        addProtectedProperty(nativeError, "prepareStackTrace");
        structuralProtectedTargets.add(nativeError);

        let currentValue = originalDescriptor
          ? "value" in originalDescriptor
            ? originalDescriptor.value
            : typeof originalDescriptor.get === "function"
              ? nativeReflectApply(originalDescriptor.get, nativeError, [])
              : undefined
          : undefined;

        nativeDefineProperty(nativeError, "prepareStackTrace", {
          get() {
            // V8 reads Error.prepareStackTrace internally when formatting .stack
            return currentValue;
          },
          set(value: unknown) {
            if (
              controller.isActive() &&
              controller.isFeatureEnabled("blockErrorPrepareStackTrace") &&
              controller.shouldBlock("error_prepare_stack_trace")
            ) {
              const message =
                "Error.prepareStackTrace modification is blocked by no-eval";
              const violation = controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                message,
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (
              controller.isActive() &&
              controller.isFeatureEnabled("blockErrorPrepareStackTrace") &&
              controller.shouldAudit("error_prepare_stack_trace")
            ) {
              controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                "Error.prepareStackTrace set (audit mode)",
              );
            }
            currentValue = value;
          },
          enumerable: originalDescriptor?.enumerable ?? false,
          configurable: !permanent,
        });
      }

      // Wrap globalThis.Error with a Proxy so `delete Error.prepareStackTrace`,
      // `Object.defineProperty(Error, "prepareStackTrace", ...)`, and
      // `Object.setPrototypeOf(Error, ...)` are blocked even in reversible mode.
      const errorGlobalDesc = nativeGetOwnPropertyDescriptor(
        globalThis,
        "Error",
      );
      const currentErrorGlobal = readOwnValue(globalThis, "Error");
      if (
        errorGlobalDesc?.configurable &&
        typeof currentErrorGlobal === "function"
      ) {
        const errorProxy = new nativeProxy(
          currentErrorGlobal as ErrorConstructor,
          {
            deleteProperty(target, prop) {
              if (
                prop === "prepareStackTrace" &&
                controller.isActive() &&
                controller.isFeatureEnabled("blockErrorPrepareStackTrace")
              ) {
                if (controller.shouldBlock("error_prepare_stack_trace")) {
                  const message =
                    "Error.prepareStackTrace deletion is blocked by no-eval";
                  const violation = controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    message,
                  );
                  throw new NoEvalViolationError(message, violation);
                }
                if (controller.shouldAudit("error_prepare_stack_trace")) {
                  controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    "Error.prepareStackTrace deleted (audit mode)",
                  );
                }
              }
              return nativeReflectDeleteProperty(target, prop);
            },
            defineProperty(target, prop, descriptor) {
              if (
                prop === "prepareStackTrace" &&
                controller.isActive() &&
                controller.isFeatureEnabled("blockErrorPrepareStackTrace")
              ) {
                if (controller.shouldBlock("error_prepare_stack_trace")) {
                  const message =
                    "Error.prepareStackTrace redefinition is blocked by no-eval";
                  const violation = controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    message,
                  );
                  throw new NoEvalViolationError(message, violation);
                }
                if (controller.shouldAudit("error_prepare_stack_trace")) {
                  controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    "Error.prepareStackTrace redefined (audit mode)",
                  );
                }
              }
              return nativeReflectDefineProperty(target, prop, descriptor);
            },
            setPrototypeOf(target, proto) {
              if (
                controller.isActive() &&
                controller.shouldBlock("tamper_attempt")
              ) {
                const message = "Error setPrototypeOf is blocked by no-eval";
                const violation = controller.recordViolation(
                  "tamper_attempt",
                  "Error",
                  message,
                );
                throw new NoEvalViolationError(message, violation);
              }
              if (
                controller.isActive() &&
                controller.shouldAudit("tamper_attempt")
              ) {
                controller.recordViolation(
                  "tamper_attempt",
                  "Error",
                  "Error setPrototypeOf attempted (audit mode)",
                );
              }
              return nativeReflectSetPrototypeOf(target, proto);
            },
          },
        );
        installGuardedAccessor(
          globalThis,
          "Error",
          errorProxy,
          "globalThis.Error",
          "blockErrorPrepareStackTrace",
        );
        addProtectedProperty(errorProxy, "prepareStackTrace");
        structuralProtectedTargets.add(errorProxy);
      }
    } catch {
      patchFailures.push("Error.prepareStackTrace");
    }
  };

  if (initialFeatures.blockErrorPrepareStackTrace) {
    ensureErrorPrepareStackTracePatched();
  }

  // 6. String-form setTimeout / setInterval protection
  let stringTimersPatched = false;
  const ensureStringTimersPatched = (): void => {
    if (stringTimersPatched) return;
    stringTimersPatched = true;

    for (const timerName of ["setTimeout", "setInterval"] as const) {
      const rawTimer = readOwnValue(globalThis, timerName);
      if (typeof rawTimer !== "function") continue;

      const path = `globalThis.${timerName}`;
      const timerProxy = new nativeProxy(
        rawTimer as (...args: unknown[]) => unknown,
        {
          apply(target, thisArg, args) {
            if (
              controller.isActive() &&
              controller.isFeatureEnabled("blockStringTimers") &&
              args.length > 0 &&
              typeof args[0] !== "function"
            ) {
              if (controller.shouldBlock("timer_string_eval")) {
                const message = `${path} with a non-function callback is blocked by no-eval`;
                const violation = controller.recordViolation(
                  "timer_string_eval",
                  path,
                  message,
                );
                throw new NoEvalViolationError(message, violation);
              }
              if (controller.shouldAudit("timer_string_eval")) {
                controller.recordViolation(
                  "timer_string_eval",
                  path,
                  `${path} called with a non-function callback (audit mode)`,
                );
              }
            }
            return nativeReflectApply(target, thisArg, args);
          },
        },
      );
      installGuardedAccessor(
        globalThis,
        timerName,
        timerProxy,
        path,
        "blockStringTimers",
      );
    }
  };

  if (initialFeatures.blockStringTimers) {
    ensureStringTimersPatched();
  }

  // 7. ShadowRealm protection
  let shadowRealmPatched = false;
  const ensureShadowRealmPatched = (): void => {
    if (shadowRealmPatched) return;
    const rawShadowRealm = readOwnValue(globalThis, "ShadowRealm");
    if (typeof rawShadowRealm !== "function") return;
    shadowRealmPatched = true;

    const shadowRealmProxy = createBlockingFunctionProxy(
      rawShadowRealm as (...args: unknown[]) => unknown,
      "globalThis.ShadowRealm",
      "shadow_realm",
      controller,
      "blockShadowRealm",
    );
    installGuardedAccessor(
      globalThis,
      "ShadowRealm",
      shadowRealmProxy,
      "globalThis.ShadowRealm",
      "blockShadowRealm",
    );
    structuralProtectedTargets.add(rawShadowRealm as object);
    structuralProtectedTargets.add(shadowRealmProxy as object);
  };

  if (initialFeatures.blockShadowRealm) {
    ensureShadowRealmPatched();
  }

  // 8. Opt-in WebAssembly protection
  let webAssemblyPatched = false;
  const ensureWebAssemblyPatched = (): void => {
    if (webAssemblyPatched) return;
    const rawWasm = readOwnValue(globalThis, "WebAssembly");
    if (!isObjectLike(rawWasm)) return;
    webAssemblyPatched = true;

    structuralProtectedTargets.add(rawWasm);
    installGuardedAccessor(
      globalThis,
      "WebAssembly",
      rawWasm,
      "globalThis.WebAssembly",
      "blockWebAssembly",
    );

    for (const methodName of [
      "compile",
      "compileStreaming",
      "instantiate",
      "instantiateStreaming",
      "Module",
    ] as const) {
      const rawMethod = readOwnValue(rawWasm, methodName);
      if (typeof rawMethod !== "function") continue;
      const path = `WebAssembly.${methodName}`;
      const methodProxy = createBlockingFunctionProxy(
        rawMethod as (...args: unknown[]) => unknown,
        path,
        "webassembly",
        controller,
        "blockWebAssembly",
      );
      installGuardedAccessor(
        rawWasm,
        methodName,
        methodProxy,
        path,
        "blockWebAssembly",
      );
    }
  };

  if (initialFeatures.blockWebAssembly) {
    ensureWebAssemblyPatched();
  }

  // 9. Tamper-resistance guards on Object, Reflect, Proxy, and Object.prototype.__proto__
  structuralProtectedTargets.add(globalThis);
  structuralProtectedTargets.add(nativeObject);
  structuralProtectedTargets.add(nativeObjectProto);
  structuralProtectedTargets.add(nativeReflect);
  structuralProtectedTargets.add(nativeProxy);

  addProtectedProperty(globalThis, "Object");
  addProtectedProperty(globalThis, "Reflect");
  addProtectedProperty(globalThis, "Proxy");
  addProtectedProperty(nativeProxy, "revocable");

  const blockTamper = (path: string, detail: string): void => {
    if (controller.shouldBlock("tamper_attempt")) {
      const message = `${path} ${detail} is blocked by no-eval`;
      const violation = controller.recordViolation(
        "tamper_attempt",
        path,
        message,
      );
      throw new NoEvalViolationError(message, violation);
    }
    if (controller.shouldAudit("tamper_attempt")) {
      controller.recordViolation(
        "tamper_attempt",
        path,
        `${path} ${detail} attempted (audit mode)`,
      );
    }
  };

  const wrapMutationMethod = (
    owner: object,
    prop: string,
    ownerName: "Object" | "Reflect",
  ): void => {
    const path = `${ownerName}.${prop}`;
    try {
      const descriptor = nativeGetOwnPropertyDescriptor(owner, prop);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        typeof descriptor.value !== "function"
      ) {
        return;
      }
      if (!descriptor.configurable) {
        patchFailures.push(path);
        return;
      }
      recordOriginal(owner, prop, descriptor);
      addProtectedProperty(owner, prop);

      const original = descriptor.value as (...args: unknown[]) => unknown;

      const guarded = function (this: unknown, ...args: unknown[]): unknown {
        const target = args[0];
        if (controller.isActive() && isObjectLike(target)) {
          if (
            prop === "setPrototypeOf" ||
            prop === "freeze" ||
            prop === "seal" ||
            prop === "preventExtensions"
          ) {
            if (structuralProtectedTargets.has(target)) {
              blockTamper(path, "on a protected target");
            }
          } else if (
            prop === "defineProperty" ||
            prop === "deleteProperty" ||
            prop === "set"
          ) {
            const props = protectedProperties.get(target);
            if (props) {
              const key = toPropertyKey(args[1]);
              if (props.has(key)) {
                blockTamper(path, `on protected property "${String(key)}"`);
              }
              // Forward the already-coerced primitive key to prevent TOCTOU
              // via stateful `toString()` / `[Symbol.toPrimitive]()`.
              const safeArgs = [...args];
              safeArgs[1] = key;
              return nativeReflectApply(original, this, safeArgs);
            }
          } else if (prop === "defineProperties") {
            const props = protectedProperties.get(target);
            const descriptors = args[1];
            if (props && isObjectLike(descriptors)) {
              const snapshot = nativeObject.create(null) as Record<
                PropertyKey,
                PropertyDescriptor
              >;
              for (const key of nativeReflectOwnKeys(descriptors)) {
                const descMeta = nativeGetOwnPropertyDescriptor(
                  descriptors,
                  key,
                );
                if (!descMeta?.enumerable) continue;
                if (props.has(key)) {
                  blockTamper(path, `on protected property "${String(key)}"`);
                }
                const entry = (descriptors as Record<PropertyKey, unknown>)[
                  key
                ];
                if (isObjectLike(entry)) {
                  snapshot[key] = entry as PropertyDescriptor;
                }
              }
              return nativeReflectApply(original, this, [target, snapshot]);
            }
          } else if (prop === "assign") {
            const props = protectedProperties.get(target);
            if (props) {
              for (let i = 1; i < args.length; i++) {
                const source = args[i];
                if (!isObjectLike(source)) continue;
                for (const key of nativeReflectOwnKeys(source)) {
                  const sourceMeta = nativeGetOwnPropertyDescriptor(
                    source,
                    key,
                  );
                  if (sourceMeta?.enumerable && props.has(key)) {
                    blockTamper(path, `on protected property "${String(key)}"`);
                  }
                }
              }
            }
          }
        }
        return nativeReflectApply(original, this, args);
      };

      nativeDefineProperty(owner, prop, {
        ...descriptor,
        value: guarded,
        writable: false,
        configurable: !permanent,
      });
    } catch {
      patchFailures.push(path);
    }
  };

  for (const prop of [
    "assign",
    "defineProperties",
    "defineProperty",
    "freeze",
    "preventExtensions",
    "seal",
    "setPrototypeOf",
  ]) {
    wrapMutationMethod(nativeObject, prop, "Object");
  }

  for (const prop of [
    "defineProperty",
    "deleteProperty",
    "preventExtensions",
    "set",
    "setPrototypeOf",
  ]) {
    wrapMutationMethod(nativeReflect, prop, "Reflect");
  }

  // Guard Object.prototype.__proto__ setter so `target.__proto__ = ...` and
  // extracted `Object.getOwnPropertyDescriptor(Object.prototype, "__proto__").set.call(...)`
  // cannot bypass Object.setPrototypeOf / Reflect.setPrototypeOf guards.
  try {
    const protoDescriptor = nativeGetOwnPropertyDescriptor(
      nativeObjectProto,
      "__proto__",
    );
    if (protoDescriptor && typeof protoDescriptor.set === "function") {
      if (!protoDescriptor.configurable) {
        patchFailures.push("Object.prototype.__proto__");
      } else {
        const originalProtoSet = protoDescriptor.set;
        recordOriginal(nativeObjectProto, "__proto__", protoDescriptor);
        addProtectedProperty(nativeObjectProto, "__proto__");

        nativeDefineProperty(nativeObjectProto, "__proto__", {
          ...protoDescriptor,
          set(value: unknown) {
            if (
              controller.isActive() &&
              isObjectLike(this) &&
              structuralProtectedTargets.has(this)
            ) {
              blockTamper(
                "Object.prototype.__proto__",
                "modification on a protected target",
              );
            }
            return nativeReflectApply(originalProtoSet, this, [value]);
          },
          configurable: !permanent,
        });
      }
    }
  } catch {
    patchFailures.push("Object.prototype.__proto__");
  }

  const restore = (): void => {
    if (permanent) return;
    for (let i = originals.length - 1; i >= 0; i--) {
      const entry = originals[i];
      try {
        if (entry.descriptor) {
          nativeDefineProperty(entry.target, entry.prop, entry.descriptor);
        } else {
          nativeReflectDeleteProperty(entry.target, entry.prop);
        }
      } catch {
        // Best-effort restoration
      }
    }
    originals.length = 0;
  };

  return {
    patchFailures,
    ensureWebAssemblyPatched,
    ensureShadowRealmPatched,
    ensureStringTimersPatched,
    ensureErrorPrepareStackTracePatched,
    restore,
  };
}

/**
 * Create a violation callback that logs detected violations to `console.warn`.
 */
export function createConsoleViolationCallback(
  prefix = "[no-eval]",
): (violation: NoEvalViolation) => void {
  return (violation: NoEvalViolation): void => {
    const execPart = violation.executionId
      ? ` (executionId=${violation.executionId})`
      : "";
    console.warn(
      `${prefix} ${violation.type} at ${violation.path}: ${violation.message}${execPart}`,
    );
  };
}

// ============================================================================
// Permanent Realm Lockdown API (zero AsyncLocalStorage overhead)
// ============================================================================

const NO_EVAL_LOCKED_SYMBOL: unique symbol = Symbol.for(
  "no-eval.permanentlyLocked",
) as never;

let permanentLockHandle: NoEvalLockHandle | null = null;
let beforePermanentLockHook: (() => void) | null = null;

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
  const ctorDesc = nativeGetOwnPropertyDescriptor(
    nativeFunctionProto,
    "constructor",
  );
  return (
    ctorDesc !== undefined &&
    ctorDesc.configurable === false &&
    typeof ctorDesc.get === "function"
  );
}

/**
 * Internal hook so `NoEvalBox` can cleanly release reversible patches before
 * permanent lockdown captures true originals.
 */
export function registerBeforePermanentLockHook(hook: () => void): void {
  beforePermanentLockHook = hook;
}

/**
 * Returns `true` if permanent lockdown via `installNoEval()` is active
 * (including across separate bundled copies in the same JS realm).
 */
export function isNoEvalLocked(): boolean {
  return permanentLockHandle !== null || isRealmLockedAcrossBundles();
}

/**
 * Permanently lock down the current JavaScript realm against dynamic code
 * generation (`eval`, `Function` constructors, `.constructor` escape chains,
 * string-form timers, `ShadowRealm`, `Error.prepareStackTrace`, and optional
 * `WebAssembly`).
 *
 * Idempotent: calling `installNoEval()` more than once returns the existing
 * handle without re-patching or corrupting `getPatchFailures()`.
 */
export function installNoEval(
  options?: InstallNoEvalOptions,
): NoEvalLockHandle {
  if (permanentLockHandle !== null) {
    return permanentLockHandle;
  }

  // Another bundled copy of `no-eval` (e.g. a separate Next.js server chunk
  // or CJS/ESM pair) already permanently locked this realm.
  if (isRealmLockedAcrossBundles()) {
    const existingHandle: NoEvalLockHandle = Object.freeze({
      isLocked(): boolean {
        return true;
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
    });
    permanentLockHandle = existingHandle;
    return existingHandle;
  }

  // If a reversible NoEvalBox is currently active, restore its patches first
  // so permanent lockdown patches the true native descriptors cleanly.
  if (beforePermanentLockHook !== null) {
    beforePermanentLockHook();
  }

  const resolved = resolveNoEvalConfig(options);
  const violations: NoEvalViolation[] = [];
  let inCallback = false;

  const controller: PatchController = {
    isActive(): boolean {
      return true;
    },
    shouldBlock(type: NoEvalViolationType): boolean {
      return !resolved.auditMode && !resolved.excludeViolationTypes.has(type);
    },
    shouldAudit(type: NoEvalViolationType): boolean {
      return resolved.auditMode && !resolved.excludeViolationTypes.has(type);
    },
    isFeatureEnabled(feature: FeatureFlag): boolean {
      return resolved[feature];
    },
    recordViolation(
      type: NoEvalViolationType,
      path: string,
      message: string,
    ): NoEvalViolation {
      const violation: NoEvalViolation = {
        timestamp: getSafeTimestamp(),
        type,
        path,
        message,
        stack: new nativeError().stack,
      };
      if (violations.length < MAX_STORED_VIOLATIONS) {
        violations.push(violation);
      }
      if (resolved.onViolation && !inCallback) {
        inCallback = true;
        try {
          resolved.onViolation(violation);
        } catch {
          // Never let user telemetry break runtime enforcement
        } finally {
          inCallback = false;
        }
      }
      return violation;
    },
  };

  const session = applyNoEvalPatches(
    controller,
    {
      blockStringTimers: resolved.blockStringTimers,
      blockShadowRealm: resolved.blockShadowRealm,
      blockWebAssembly: resolved.blockWebAssembly,
      blockErrorPrepareStackTrace: resolved.blockErrorPrepareStackTrace,
    },
    true,
  );

  const patchFailuresSnapshot: readonly string[] = [...session.patchFailures];

  try {
    nativeDefineProperty(globalThis, NO_EVAL_LOCKED_SYMBOL, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // Non-extensible globalThis; local permanentLockHandle still tracks lock state
  }

  const handle: NoEvalLockHandle = Object.freeze({
    isLocked(): boolean {
      return true;
    },
    getViolations(): readonly NoEvalViolation[] {
      return [...violations];
    },
    clearViolations(): void {
      violations.length = 0;
    },
    getPatchFailures(): readonly string[] {
      return [...patchFailuresSnapshot];
    },
  });

  permanentLockHandle = handle;
  return handle;
}
