"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var index_exports = {};
__export(index_exports, {
  NoEvalBox: () => NoEvalBox,
  NoEvalViolationError: () => NoEvalViolationError,
  createConsoleViolationCallback: () => createConsoleViolationCallback,
  installNoEval: () => installNoEval,
  isNoEvalLocked: () => isNoEvalLocked,
  runTrusted: () => runTrusted,
  runTrustedAsync: () => runTrustedAsync,
  withNoEval: () => withNoEval,
  withNoEvalSync: () => withNoEvalSync
});
module.exports = __toCommonJS(index_exports);

// src/async-context.ts
var nodeAsyncHooks = __toESM(require("node:async_hooks"), 1);
var cachedStorage;
function getAsyncContextStorage() {
  if (cachedStorage !== void 0) {
    return cachedStorage;
  }
  try {
    const ALS = nodeAsyncHooks.AsyncLocalStorage;
    cachedStorage = typeof ALS === "function" ? new ALS() : null;
  } catch {
    cachedStorage = null;
  }
  return cachedStorage;
}
function isAsyncContextSupported() {
  return getAsyncContextStorage() !== null;
}

// src/types.ts
var NO_EVAL_ERROR_BRAND = /* @__PURE__ */ Symbol.for(
  "no-eval.NoEvalViolationError"
);
var NoEvalViolationError = class extends Error {
  violation;
  constructor(message, violation) {
    super(message);
    this.name = "NoEvalViolationError";
    this.violation = violation;
    Object.defineProperty(this, NO_EVAL_ERROR_BRAND, {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false
    });
  }
  static [Symbol.hasInstance](instance) {
    return typeof instance === "object" && instance !== null && NO_EVAL_ERROR_BRAND in instance;
  }
};

// src/core.ts
var nativeDefineProperty = Object.defineProperty;
var nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
var nativeGetPrototypeOf = Object.getPrototypeOf;
var nativeReflectApply = Reflect.apply;
var nativeReflectConstruct = Reflect.construct;
var nativeReflectDeleteProperty = Reflect.deleteProperty;
var nativeReflectDefineProperty = Reflect.defineProperty;
var nativeReflectSetPrototypeOf = Reflect.setPrototypeOf;
var nativeReflectOwnKeys = Reflect.ownKeys;
var nativeProxy = Proxy;
var nativeError = Error;
var nativeFunction = Function;
var nativeFunctionProto = Function.prototype;
var nativeObject = Object;
var nativeObjectProto = Object.prototype;
var nativeReflect = Reflect;
var nativeDateNow = Date.now;
var nativePerformance = typeof performance !== "undefined" ? performance : void 0;
var nativePerformanceTimeOrigin = nativePerformance?.timeOrigin;
var nativePerformanceNow = typeof nativePerformance?.now === "function" ? nativePerformance.now.bind(nativePerformance) : void 0;
var MAX_STORED_VIOLATIONS = 1e3;
function getSafeTimestamp() {
  if (typeof nativePerformanceTimeOrigin === "number" && typeof nativePerformanceNow === "function") {
    return Math.floor(nativePerformanceTimeOrigin + nativePerformanceNow());
  }
  return nativeDateNow();
}
function generateExecutionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === "x" ? r : r & 3 | 8;
    return v.toString(16);
  });
}
function resolveNoEvalConfig(options) {
  return {
    enabled: options?.enabled ?? true,
    auditMode: options?.auditMode ?? false,
    onViolation: options?.onViolation,
    excludeViolationTypes: new Set(options?.excludeViolationTypes ?? []),
    blockStringTimers: options?.blockStringTimers ?? true,
    blockShadowRealm: options?.blockShadowRealm ?? true,
    blockWebAssembly: options?.blockWebAssembly ?? false,
    blockErrorPrepareStackTrace: options?.blockErrorPrepareStackTrace ?? true
  };
}
function configsEqual(left, right) {
  if (left.enabled !== right.enabled || left.auditMode !== right.auditMode || left.onViolation !== right.onViolation || left.blockStringTimers !== right.blockStringTimers || left.blockShadowRealm !== right.blockShadowRealm || left.blockWebAssembly !== right.blockWebAssembly || left.blockErrorPrepareStackTrace !== right.blockErrorPrepareStackTrace) {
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
function isObjectLike(value) {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}
function toPropertyKey(value) {
  if (typeof value === "string" || typeof value === "symbol") {
    return value;
  }
  if (isObjectLike(value)) {
    const toPrim = value[Symbol.toPrimitive];
    if (typeof toPrim === "function") {
      const prim = nativeReflectApply(
        toPrim,
        value,
        ["string"]
      );
      if (typeof prim === "symbol") {
        return prim;
      }
      return String(prim);
    }
  }
  return String(value);
}
function getFunctionFamilyPrototypes() {
  let asyncFnProto = null;
  let genFnProto = null;
  let asyncGenFnProto = null;
  try {
    const proto = nativeGetPrototypeOf(async () => {
    });
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      asyncFnProto = proto;
    }
  } catch {
  }
  try {
    const proto = nativeGetPrototypeOf(function* () {
    });
    if (isObjectLike(proto) && proto !== nativeFunctionProto) {
      genFnProto = proto;
    }
  } catch {
  }
  try {
    const proto = nativeGetPrototypeOf(async function* () {
    });
    if (isObjectLike(proto) && proto !== nativeFunctionProto && proto !== asyncFnProto && proto !== genFnProto) {
      asyncGenFnProto = proto;
    }
  } catch {
  }
  return { asyncFnProto, genFnProto, asyncGenFnProto };
}
function readOwnValue(target, prop) {
  const desc = nativeGetOwnPropertyDescriptor(target, prop);
  if (!desc) {
    return target[prop];
  }
  if ("value" in desc) {
    return desc.value;
  }
  if (typeof desc.get === "function") {
    return nativeReflectApply(desc.get, target, []);
  }
  return void 0;
}
function createBlockingFunctionProxy(original, path, violationType, controller, featureGate, prototypeOverride) {
  const isGatedEnabled = () => featureGate === void 0 || controller.isFeatureEnabled(featureGate);
  const handler = {
    apply(target, thisArg, args) {
      if (controller.isActive() && isGatedEnabled() && controller.shouldBlock(violationType)) {
        const message = `${path} is blocked by no-eval`;
        const violation = controller.recordViolation(
          violationType,
          path,
          message
        );
        throw new NoEvalViolationError(message, violation);
      }
      if (controller.isActive() && isGatedEnabled() && controller.shouldAudit(violationType)) {
        controller.recordViolation(
          violationType,
          path,
          `${path} called (audit mode)`
        );
      }
      return nativeReflectApply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      if (controller.isActive() && isGatedEnabled() && controller.shouldBlock(violationType)) {
        const message = `${path} constructor is blocked by no-eval`;
        const violation = controller.recordViolation(
          violationType,
          path,
          message
        );
        throw new NoEvalViolationError(message, violation);
      }
      if (controller.isActive() && isGatedEnabled() && controller.shouldAudit(violationType)) {
        controller.recordViolation(
          violationType,
          path,
          `${path} constructor called (audit mode)`
        );
      }
      return nativeReflectConstruct(target, args, newTarget);
    }
  };
  if (prototypeOverride !== void 0) {
    handler.getPrototypeOf = () => prototypeOverride;
  }
  return new nativeProxy(original, handler);
}
function applyNoEvalPatches(controller, initialFeatures, permanent) {
  const originals = [];
  const patchFailures = [];
  const structuralProtectedTargets = /* @__PURE__ */ new Set();
  const protectedProperties = /* @__PURE__ */ new Map();
  const addProtectedProperty = (target, prop) => {
    let props = protectedProperties.get(target);
    if (!props) {
      props = /* @__PURE__ */ new Set();
      protectedProperties.set(target, props);
    }
    props.add(prop);
  };
  const recordOriginal = (target, prop, descriptor) => {
    if (!permanent) {
      originals.push({ target, prop, descriptor });
    }
  };
  const installGuardedAccessor = (target, prop, proxyValue, path, featureGate) => {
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
          if (controller.isActive() && (featureGate === void 0 || controller.isFeatureEnabled(featureGate))) {
            return proxyValue;
          }
          return fallbackValue;
        },
        set(value) {
          const gated = featureGate === void 0 || controller.isFeatureEnabled(featureGate);
          if (controller.isActive() && gated && controller.shouldBlock("tamper_attempt")) {
            const message = `${path} modification is blocked by no-eval`;
            const violation = controller.recordViolation(
              "tamper_attempt",
              path,
              message
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (controller.isActive() && gated && controller.shouldAudit("tamper_attempt")) {
            controller.recordViolation(
              "tamper_attempt",
              path,
              `${path} modification attempted (audit mode)`
            );
          }
          if (!permanent) {
            fallbackValue = value;
          }
        },
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent
      });
      return true;
    } catch {
      patchFailures.push(path);
      return false;
    }
  };
  const { asyncFnProto, genFnProto, asyncGenFnProto } = getFunctionFamilyPrototypes();
  const rawEval = readOwnValue(globalThis, "eval");
  const rawFunction = readOwnValue(globalThis, "Function") ?? nativeFunction;
  const rawAsyncFunction = asyncFnProto ? readOwnValue(asyncFnProto, "constructor") : void 0;
  const rawGeneratorFunction = genFnProto ? readOwnValue(genFnProto, "constructor") : void 0;
  const rawAsyncGeneratorFunction = asyncGenFnProto ? readOwnValue(asyncGenFnProto, "constructor") : void 0;
  const evalProxy = typeof rawEval === "function" ? createBlockingFunctionProxy(
    rawEval,
    "globalThis.eval",
    "eval",
    controller
  ) : void 0;
  const functionProxy = typeof rawFunction === "function" ? createBlockingFunctionProxy(
    rawFunction,
    "globalThis.Function",
    "function_constructor",
    controller
  ) : void 0;
  const asyncFunctionProxy = typeof rawAsyncFunction === "function" ? createBlockingFunctionProxy(
    rawAsyncFunction,
    "AsyncFunction",
    "async_function_constructor",
    controller,
    void 0,
    functionProxy
  ) : void 0;
  const generatorFunctionProxy = typeof rawGeneratorFunction === "function" ? createBlockingFunctionProxy(
    rawGeneratorFunction,
    "GeneratorFunction",
    "generator_function_constructor",
    controller,
    void 0,
    functionProxy
  ) : void 0;
  const asyncGeneratorFunctionProxy = typeof rawAsyncGeneratorFunction === "function" ? createBlockingFunctionProxy(
    rawAsyncGeneratorFunction,
    "AsyncGeneratorFunction",
    "async_generator_function_constructor",
    controller,
    void 0,
    functionProxy
  ) : void 0;
  if (evalProxy !== void 0) {
    installGuardedAccessor(globalThis, "eval", evalProxy, "globalThis.eval");
    structuralProtectedTargets.add(rawEval);
    structuralProtectedTargets.add(evalProxy);
  }
  if (functionProxy !== void 0) {
    installGuardedAccessor(
      globalThis,
      "Function",
      functionProxy,
      "globalThis.Function"
    );
    structuralProtectedTargets.add(rawFunction);
    structuralProtectedTargets.add(functionProxy);
    addProtectedProperty(rawFunction, "prototype");
    addProtectedProperty(functionProxy, "prototype");
  }
  const patchPrototypeConstructor = (prototype, proxyCtor, path) => {
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        prototype,
        "constructor"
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
        set(value) {
          if (this !== prototype && isObjectLike(this)) {
            nativeDefineProperty(this, "constructor", {
              value,
              writable: true,
              enumerable: true,
              configurable: true
            });
            return;
          }
          if (controller.isActive() && controller.shouldBlock("tamper_attempt")) {
            const message = `${path} modification is blocked by no-eval`;
            const violation = controller.recordViolation(
              "tamper_attempt",
              path,
              message
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (controller.isActive() && controller.shouldAudit("tamper_attempt")) {
            controller.recordViolation(
              "tamper_attempt",
              path,
              `${path} modification attempted (audit mode)`
            );
          }
          if (!permanent) {
            nativeDefineProperty(prototype, "constructor", {
              value,
              writable: true,
              enumerable: false,
              configurable: true
            });
          }
        },
        enumerable: originalDescriptor?.enumerable ?? false,
        configurable: !permanent
      });
    } catch {
      patchFailures.push(path);
    }
  };
  if (functionProxy !== void 0) {
    patchPrototypeConstructor(
      nativeFunctionProto,
      functionProxy,
      "Function.prototype.constructor"
    );
  }
  if (asyncFnProto && asyncFunctionProxy !== void 0) {
    patchPrototypeConstructor(
      asyncFnProto,
      asyncFunctionProxy,
      "AsyncFunction.prototype.constructor"
    );
    structuralProtectedTargets.add(rawAsyncFunction);
    structuralProtectedTargets.add(asyncFunctionProxy);
    addProtectedProperty(rawAsyncFunction, "prototype");
    addProtectedProperty(asyncFunctionProxy, "prototype");
  }
  if (genFnProto && generatorFunctionProxy !== void 0) {
    patchPrototypeConstructor(
      genFnProto,
      generatorFunctionProxy,
      "GeneratorFunction.prototype.constructor"
    );
    structuralProtectedTargets.add(rawGeneratorFunction);
    structuralProtectedTargets.add(generatorFunctionProxy);
    addProtectedProperty(rawGeneratorFunction, "prototype");
    addProtectedProperty(generatorFunctionProxy, "prototype");
  }
  if (asyncGenFnProto && asyncGeneratorFunctionProxy !== void 0) {
    patchPrototypeConstructor(
      asyncGenFnProto,
      asyncGeneratorFunctionProxy,
      "AsyncGeneratorFunction.prototype.constructor"
    );
    structuralProtectedTargets.add(rawAsyncGeneratorFunction);
    structuralProtectedTargets.add(asyncGeneratorFunctionProxy);
    addProtectedProperty(rawAsyncGeneratorFunction, "prototype");
    addProtectedProperty(asyncGeneratorFunctionProxy, "prototype");
  }
  let errorPrepareStackTracePatched = false;
  const ensureErrorPrepareStackTracePatched = () => {
    if (errorPrepareStackTracePatched) return;
    errorPrepareStackTracePatched = true;
    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        nativeError,
        "prepareStackTrace"
      );
      if (originalDescriptor && !originalDescriptor.configurable) {
        patchFailures.push("Error.prepareStackTrace");
      } else {
        recordOriginal(nativeError, "prepareStackTrace", originalDescriptor);
        addProtectedProperty(nativeError, "prepareStackTrace");
        structuralProtectedTargets.add(nativeError);
        let currentValue = originalDescriptor ? "value" in originalDescriptor ? originalDescriptor.value : typeof originalDescriptor.get === "function" ? nativeReflectApply(originalDescriptor.get, nativeError, []) : void 0 : void 0;
        nativeDefineProperty(nativeError, "prepareStackTrace", {
          get() {
            return currentValue;
          },
          set(value) {
            if (controller.isActive() && controller.isFeatureEnabled("blockErrorPrepareStackTrace") && controller.shouldBlock("error_prepare_stack_trace")) {
              const message = "Error.prepareStackTrace modification is blocked by no-eval";
              const violation = controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                message
              );
              throw new NoEvalViolationError(message, violation);
            }
            if (controller.isActive() && controller.isFeatureEnabled("blockErrorPrepareStackTrace") && controller.shouldAudit("error_prepare_stack_trace")) {
              controller.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                "Error.prepareStackTrace set (audit mode)"
              );
            }
            currentValue = value;
          },
          enumerable: originalDescriptor?.enumerable ?? false,
          configurable: !permanent
        });
      }
      const errorGlobalDesc = nativeGetOwnPropertyDescriptor(
        globalThis,
        "Error"
      );
      const currentErrorGlobal = readOwnValue(globalThis, "Error");
      if (errorGlobalDesc?.configurable && typeof currentErrorGlobal === "function") {
        const errorProxy = new nativeProxy(
          currentErrorGlobal,
          {
            deleteProperty(target, prop) {
              if (prop === "prepareStackTrace" && controller.isActive() && controller.isFeatureEnabled("blockErrorPrepareStackTrace")) {
                if (controller.shouldBlock("error_prepare_stack_trace")) {
                  const message = "Error.prepareStackTrace deletion is blocked by no-eval";
                  const violation = controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    message
                  );
                  throw new NoEvalViolationError(message, violation);
                }
                if (controller.shouldAudit("error_prepare_stack_trace")) {
                  controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    "Error.prepareStackTrace deleted (audit mode)"
                  );
                }
              }
              return nativeReflectDeleteProperty(target, prop);
            },
            defineProperty(target, prop, descriptor) {
              if (prop === "prepareStackTrace" && controller.isActive() && controller.isFeatureEnabled("blockErrorPrepareStackTrace")) {
                if (controller.shouldBlock("error_prepare_stack_trace")) {
                  const message = "Error.prepareStackTrace redefinition is blocked by no-eval";
                  const violation = controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    message
                  );
                  throw new NoEvalViolationError(message, violation);
                }
                if (controller.shouldAudit("error_prepare_stack_trace")) {
                  controller.recordViolation(
                    "error_prepare_stack_trace",
                    "Error.prepareStackTrace",
                    "Error.prepareStackTrace redefined (audit mode)"
                  );
                }
              }
              return nativeReflectDefineProperty(target, prop, descriptor);
            },
            setPrototypeOf(target, proto) {
              if (controller.isActive() && controller.shouldBlock("tamper_attempt")) {
                const message = "Error setPrototypeOf is blocked by no-eval";
                const violation = controller.recordViolation(
                  "tamper_attempt",
                  "Error",
                  message
                );
                throw new NoEvalViolationError(message, violation);
              }
              if (controller.isActive() && controller.shouldAudit("tamper_attempt")) {
                controller.recordViolation(
                  "tamper_attempt",
                  "Error",
                  "Error setPrototypeOf attempted (audit mode)"
                );
              }
              return nativeReflectSetPrototypeOf(target, proto);
            }
          }
        );
        installGuardedAccessor(
          globalThis,
          "Error",
          errorProxy,
          "globalThis.Error",
          "blockErrorPrepareStackTrace"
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
  let stringTimersPatched = false;
  const ensureStringTimersPatched = () => {
    if (stringTimersPatched) return;
    stringTimersPatched = true;
    for (const timerName of ["setTimeout", "setInterval"]) {
      const rawTimer = readOwnValue(globalThis, timerName);
      if (typeof rawTimer !== "function") continue;
      const path = `globalThis.${timerName}`;
      const timerProxy = new nativeProxy(
        rawTimer,
        {
          apply(target, thisArg, args) {
            if (controller.isActive() && controller.isFeatureEnabled("blockStringTimers") && args.length > 0 && typeof args[0] !== "function") {
              if (controller.shouldBlock("timer_string_eval")) {
                const message = `${path} with a non-function callback is blocked by no-eval`;
                const violation = controller.recordViolation(
                  "timer_string_eval",
                  path,
                  message
                );
                throw new NoEvalViolationError(message, violation);
              }
              if (controller.shouldAudit("timer_string_eval")) {
                controller.recordViolation(
                  "timer_string_eval",
                  path,
                  `${path} called with a non-function callback (audit mode)`
                );
              }
            }
            return nativeReflectApply(target, thisArg, args);
          }
        }
      );
      installGuardedAccessor(
        globalThis,
        timerName,
        timerProxy,
        path,
        "blockStringTimers"
      );
    }
  };
  if (initialFeatures.blockStringTimers) {
    ensureStringTimersPatched();
  }
  let shadowRealmPatched = false;
  const ensureShadowRealmPatched = () => {
    if (shadowRealmPatched) return;
    const rawShadowRealm = readOwnValue(globalThis, "ShadowRealm");
    if (typeof rawShadowRealm !== "function") return;
    shadowRealmPatched = true;
    const shadowRealmProxy = createBlockingFunctionProxy(
      rawShadowRealm,
      "globalThis.ShadowRealm",
      "shadow_realm",
      controller,
      "blockShadowRealm"
    );
    installGuardedAccessor(
      globalThis,
      "ShadowRealm",
      shadowRealmProxy,
      "globalThis.ShadowRealm",
      "blockShadowRealm"
    );
    structuralProtectedTargets.add(rawShadowRealm);
    structuralProtectedTargets.add(shadowRealmProxy);
  };
  if (initialFeatures.blockShadowRealm) {
    ensureShadowRealmPatched();
  }
  let webAssemblyPatched = false;
  const ensureWebAssemblyPatched = () => {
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
      "blockWebAssembly"
    );
    for (const methodName of [
      "compile",
      "compileStreaming",
      "instantiate",
      "instantiateStreaming",
      "Module"
    ]) {
      const rawMethod = readOwnValue(rawWasm, methodName);
      if (typeof rawMethod !== "function") continue;
      const path = `WebAssembly.${methodName}`;
      const methodProxy = createBlockingFunctionProxy(
        rawMethod,
        path,
        "webassembly",
        controller,
        "blockWebAssembly"
      );
      installGuardedAccessor(
        rawWasm,
        methodName,
        methodProxy,
        path,
        "blockWebAssembly"
      );
    }
  };
  if (initialFeatures.blockWebAssembly) {
    ensureWebAssemblyPatched();
  }
  structuralProtectedTargets.add(globalThis);
  structuralProtectedTargets.add(nativeObject);
  structuralProtectedTargets.add(nativeObjectProto);
  structuralProtectedTargets.add(nativeReflect);
  structuralProtectedTargets.add(nativeProxy);
  addProtectedProperty(globalThis, "Object");
  addProtectedProperty(globalThis, "Reflect");
  addProtectedProperty(globalThis, "Proxy");
  addProtectedProperty(nativeProxy, "revocable");
  const blockTamper = (path, detail) => {
    if (controller.shouldBlock("tamper_attempt")) {
      const message = `${path} ${detail} is blocked by no-eval`;
      const violation = controller.recordViolation(
        "tamper_attempt",
        path,
        message
      );
      throw new NoEvalViolationError(message, violation);
    }
    if (controller.shouldAudit("tamper_attempt")) {
      controller.recordViolation(
        "tamper_attempt",
        path,
        `${path} ${detail} attempted (audit mode)`
      );
    }
  };
  const wrapMutationMethod = (owner, prop, ownerName) => {
    const path = `${ownerName}.${prop}`;
    try {
      const descriptor = nativeGetOwnPropertyDescriptor(owner, prop);
      if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function") {
        return;
      }
      if (!descriptor.configurable) {
        patchFailures.push(path);
        return;
      }
      recordOriginal(owner, prop, descriptor);
      addProtectedProperty(owner, prop);
      const original = descriptor.value;
      const guarded = function(...args) {
        const target = args[0];
        if (controller.isActive() && isObjectLike(target)) {
          if (prop === "setPrototypeOf" || prop === "freeze" || prop === "seal" || prop === "preventExtensions") {
            if (structuralProtectedTargets.has(target)) {
              blockTamper(path, "on a protected target");
            }
          } else if (prop === "defineProperty" || prop === "deleteProperty" || prop === "set") {
            const props = protectedProperties.get(target);
            if (props) {
              const key = toPropertyKey(args[1]);
              if (props.has(key)) {
                blockTamper(path, `on protected property "${String(key)}"`);
              }
              const safeArgs = [...args];
              safeArgs[1] = key;
              return nativeReflectApply(original, this, safeArgs);
            }
          } else if (prop === "defineProperties") {
            const props = protectedProperties.get(target);
            const descriptors = args[1];
            if (props && isObjectLike(descriptors)) {
              const snapshot = nativeObject.create(null);
              for (const key of nativeReflectOwnKeys(descriptors)) {
                const descMeta = nativeGetOwnPropertyDescriptor(
                  descriptors,
                  key
                );
                if (!descMeta?.enumerable) continue;
                if (props.has(key)) {
                  blockTamper(path, `on protected property "${String(key)}"`);
                }
                const entry = descriptors[key];
                if (isObjectLike(entry)) {
                  snapshot[key] = entry;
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
                    key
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
        configurable: !permanent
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
    "setPrototypeOf"
  ]) {
    wrapMutationMethod(nativeObject, prop, "Object");
  }
  for (const prop of [
    "defineProperty",
    "deleteProperty",
    "preventExtensions",
    "set",
    "setPrototypeOf"
  ]) {
    wrapMutationMethod(nativeReflect, prop, "Reflect");
  }
  try {
    const protoDescriptor = nativeGetOwnPropertyDescriptor(
      nativeObjectProto,
      "__proto__"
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
          set(value) {
            if (controller.isActive() && isObjectLike(this) && structuralProtectedTargets.has(this)) {
              blockTamper(
                "Object.prototype.__proto__",
                "modification on a protected target"
              );
            }
            return nativeReflectApply(originalProtoSet, this, [value]);
          },
          configurable: !permanent
        });
      }
    }
  } catch {
    patchFailures.push("Object.prototype.__proto__");
  }
  const restore = () => {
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
    restore
  };
}
function createConsoleViolationCallback(prefix = "[no-eval]") {
  return (violation) => {
    const execPart = violation.executionId ? ` (executionId=${violation.executionId})` : "";
    console.warn(
      `${prefix} ${violation.type} at ${violation.path}: ${violation.message}${execPart}`
    );
  };
}
var NO_EVAL_LOCKED_SYMBOL = /* @__PURE__ */ Symbol.for(
  "no-eval.permanentlyLocked"
);
var permanentLockHandle = null;
var beforePermanentLockHook = null;
function isRealmLockedAcrossBundles() {
  const markerDesc = nativeGetOwnPropertyDescriptor(
    globalThis,
    NO_EVAL_LOCKED_SYMBOL
  );
  if (!markerDesc || markerDesc.value !== true || markerDesc.configurable !== false || markerDesc.writable !== false) {
    return false;
  }
  const ctorDesc = nativeGetOwnPropertyDescriptor(
    nativeFunctionProto,
    "constructor"
  );
  return ctorDesc !== void 0 && ctorDesc.configurable === false && typeof ctorDesc.get === "function";
}
function registerBeforePermanentLockHook(hook) {
  beforePermanentLockHook = hook;
}
function isNoEvalLocked() {
  return permanentLockHandle !== null || isRealmLockedAcrossBundles();
}
function installNoEval(options) {
  if (permanentLockHandle !== null) {
    return permanentLockHandle;
  }
  if (isRealmLockedAcrossBundles()) {
    const existingHandle = Object.freeze({
      isLocked() {
        return true;
      },
      getViolations() {
        return [];
      },
      clearViolations() {
      },
      getPatchFailures() {
        return [];
      }
    });
    permanentLockHandle = existingHandle;
    return existingHandle;
  }
  if (beforePermanentLockHook !== null) {
    beforePermanentLockHook();
  }
  const resolved = resolveNoEvalConfig(options);
  const violations = [];
  let inCallback = false;
  const controller = {
    isActive() {
      return true;
    },
    shouldBlock(type) {
      return !resolved.auditMode && !resolved.excludeViolationTypes.has(type);
    },
    shouldAudit(type) {
      return resolved.auditMode && !resolved.excludeViolationTypes.has(type);
    },
    isFeatureEnabled(feature) {
      return resolved[feature];
    },
    recordViolation(type, path, message) {
      const violation = {
        timestamp: getSafeTimestamp(),
        type,
        path,
        message,
        stack: new nativeError().stack
      };
      if (violations.length < MAX_STORED_VIOLATIONS) {
        violations.push(violation);
      }
      if (resolved.onViolation && !inCallback) {
        inCallback = true;
        try {
          resolved.onViolation(violation);
        } catch {
        } finally {
          inCallback = false;
        }
      }
      return violation;
    }
  };
  const session = applyNoEvalPatches(
    controller,
    {
      blockStringTimers: resolved.blockStringTimers,
      blockShadowRealm: resolved.blockShadowRealm,
      blockWebAssembly: resolved.blockWebAssembly,
      blockErrorPrepareStackTrace: resolved.blockErrorPrepareStackTrace
    },
    true
  );
  const patchFailuresSnapshot = [...session.patchFailures];
  try {
    nativeDefineProperty(globalThis, NO_EVAL_LOCKED_SYMBOL, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false
    });
  } catch {
  }
  const handle = Object.freeze({
    isLocked() {
      return true;
    },
    getViolations() {
      return [...violations];
    },
    clearViolations() {
      violations.length = 0;
    },
    getPatchFailures() {
      return [...patchFailuresSnapshot];
    }
  });
  permanentLockHandle = handle;
  return handle;
}

// src/box.ts
var nativeError2 = Error;
var MAX_STORED_VIOLATIONS2 = 1e3;
var NoEvalBox = class _NoEvalBox {
  static instance = null;
  config;
  refCount = 0;
  session = null;
  patchFailures = [];
  violations = [];
  constructor(config) {
    this.config = config;
  }
  /**
   * Get or create the singleton `NoEvalBox` instance.
   *
   * Throws if called with a conflicting config while protection is actively
   * running (`refCount > 0`) to prevent silent security downgrades.
   */
  static getInstance(config) {
    if (!_NoEvalBox.instance) {
      _NoEvalBox.instance = new _NoEvalBox(resolveNoEvalConfig(config));
      return _NoEvalBox.instance;
    }
    if (config !== void 0) {
      const resolved = resolveNoEvalConfig(config);
      if (_NoEvalBox.instance.refCount === 0) {
        _NoEvalBox.instance.config = resolved;
      } else if (!configsEqual(resolved, _NoEvalBox.instance.config)) {
        throw new Error(
          "NoEvalBox config conflict: configuration cannot change while protection is active. Call NoEvalBox.resetInstance() between incompatible configurations or pass per-scope options to withNoEval()."
        );
      }
    }
    return _NoEvalBox.instance;
  }
  /**
   * Force-deactivate and reset the singleton instance (primarily for tests).
   */
  static resetInstance() {
    if (_NoEvalBox.instance) {
      _NoEvalBox.instance.forceDeactivate();
      _NoEvalBox.instance = null;
    }
  }
  /**
   * Returns `true` when the current async context is inside an active
   * protected scope (and not inside `runTrusted`) or when permanent
   * `installNoEval()` lockdown is active.
   */
  static isInProtectedContext() {
    if (isNoEvalLocked()) {
      return true;
    }
    const als = getAsyncContextStorage();
    if (!als) return false;
    const store = als.getStore();
    return store?.protectedActive === true && store.trusted !== true;
  }
  /**
   * Temporarily suspend scoped blocking for trusted infrastructure code inside
   * the current async context. Does NOT bypass permanent `installNoEval()`.
   */
  static runTrusted(fn) {
    const als = getAsyncContextStorage();
    if (!als) return fn();
    const current = als.getStore();
    if (!current) return fn();
    return als.run({ ...current, trusted: true }, fn);
  }
  /**
   * Async version of `NoEvalBox.runTrusted`.
   */
  static async runTrustedAsync(fn) {
    const als = getAsyncContextStorage();
    if (!als) return fn();
    const current = als.getStore();
    if (!current) return fn();
    return await als.run({ ...current, trusted: true }, fn);
  }
  isSupported() {
    return isAsyncContextSupported();
  }
  isActive() {
    return this.refCount > 0 || isNoEvalLocked();
  }
  getStatus() {
    const locked = isNoEvalLocked();
    const supported = isAsyncContextSupported();
    if (!supported && !locked) {
      return {
        supported: false,
        active: false,
        permanentlyLocked: false,
        reason: "AsyncLocalStorage is unavailable in this environment; use installNoEval() for permanent realm lockdown."
      };
    }
    return {
      supported,
      active: this.refCount > 0 || locked,
      permanentlyLocked: locked
    };
  }
  getViolations() {
    return [...this.violations];
  }
  clearViolations() {
    this.violations.length = 0;
  }
  getPatchFailures() {
    return [...this.patchFailures];
  }
  /**
   * Activate scoped protection (reference-counted) and return a handle whose
   * `run()` executes callbacks inside an isolated `AsyncLocalStorage` context.
   */
  activate(scopeOptions) {
    const resolvedScope = scopeOptions ? resolveNoEvalConfig({
      enabled: scopeOptions.enabled ?? this.config.enabled,
      auditMode: scopeOptions.auditMode ?? this.config.auditMode,
      onViolation: scopeOptions.onViolation ?? this.config.onViolation,
      excludeViolationTypes: scopeOptions.excludeViolationTypes ?? Array.from(this.config.excludeViolationTypes),
      blockStringTimers: scopeOptions.blockStringTimers ?? this.config.blockStringTimers,
      blockShadowRealm: scopeOptions.blockShadowRealm ?? this.config.blockShadowRealm,
      blockWebAssembly: scopeOptions.blockWebAssembly ?? this.config.blockWebAssembly,
      blockErrorPrepareStackTrace: scopeOptions.blockErrorPrepareStackTrace ?? this.config.blockErrorPrepareStackTrace
    }) : this.config;
    const executionId = generateExecutionId();
    const als = getAsyncContextStorage();
    if (!resolvedScope.enabled || !als) {
      let deactivated2 = false;
      return {
        run: (fn) => {
          if (deactivated2) {
            throw new Error(
              "NoEvalBox handle is deactivated and cannot run new work"
            );
          }
          return fn();
        },
        deactivate: () => {
          deactivated2 = true;
        },
        executionId
      };
    }
    this.refCount++;
    if (!isNoEvalLocked()) {
      if (this.refCount === 1) {
        try {
          this.session = applyNoEvalPatches(
            this.createController(als),
            {
              blockStringTimers: resolvedScope.blockStringTimers,
              blockShadowRealm: resolvedScope.blockShadowRealm,
              blockWebAssembly: resolvedScope.blockWebAssembly,
              blockErrorPrepareStackTrace: resolvedScope.blockErrorPrepareStackTrace
            },
            false
          );
          this.patchFailures = [...this.session.patchFailures];
        } catch (error) {
          this.session?.restore();
          this.session = null;
          this.refCount = 0;
          throw error;
        }
      } else if (this.session) {
        if (resolvedScope.blockWebAssembly) {
          this.session.ensureWebAssemblyPatched();
        }
        if (resolvedScope.blockShadowRealm) {
          this.session.ensureShadowRealmPatched();
        }
        if (resolvedScope.blockStringTimers) {
          this.session.ensureStringTimersPatched();
        }
        if (resolvedScope.blockErrorPrepareStackTrace) {
          this.session.ensureErrorPrepareStackTracePatched();
        }
        this.patchFailures = [...this.session.patchFailures];
      }
    }
    const store = {
      protectedActive: true,
      executionId,
      config: resolvedScope
    };
    let deactivated = false;
    return {
      run: (fn) => {
        if (deactivated) {
          throw new Error(
            "NoEvalBox handle is deactivated and cannot run new work"
          );
        }
        return als.run(store, fn);
      },
      deactivate: () => {
        if (deactivated) return;
        deactivated = true;
        this.refCount--;
        if (this.refCount <= 0) {
          this.refCount = 0;
          if (!isNoEvalLocked() && this.session) {
            this.session.restore();
            this.session = null;
          }
        }
      },
      executionId
    };
  }
  /**
   * Force-restore reversible patches regardless of reference count.
   * Never affects permanent `installNoEval()` lockdown.
   */
  forceDeactivate() {
    if (!isNoEvalLocked() && this.session) {
      this.session.restore();
      this.session = null;
    }
    this.refCount = 0;
  }
  createController(als) {
    const box = this;
    return {
      isActive() {
        return box.refCount > 0;
      },
      shouldBlock(type) {
        const store = als.getStore();
        if (!store || !store.protectedActive || store.trusted === true) {
          return false;
        }
        if (store.config.auditMode) {
          return false;
        }
        return !store.config.excludeViolationTypes.has(type);
      },
      shouldAudit(type) {
        const store = als.getStore();
        if (!store || !store.protectedActive || store.trusted === true) {
          return false;
        }
        if (!store.config.auditMode) {
          return false;
        }
        return !store.config.excludeViolationTypes.has(type);
      },
      isFeatureEnabled(feature) {
        const store = als.getStore();
        if (!store || !store.protectedActive) {
          return false;
        }
        return store.config[feature];
      },
      recordViolation(type, path, message) {
        const store = als.getStore();
        const violation = {
          timestamp: getSafeTimestamp(),
          type,
          path,
          message,
          stack: new nativeError2().stack,
          executionId: store?.executionId
        };
        if (box.violations.length < MAX_STORED_VIOLATIONS2) {
          box.violations.push(violation);
        }
        const callback = store?.config.onViolation ?? box.config.onViolation;
        if (callback) {
          _NoEvalBox.runTrusted(() => {
            try {
              callback(violation);
            } catch {
            }
          });
        }
        return violation;
      }
    };
  }
};
registerBeforePermanentLockHook(() => {
  NoEvalBox.resetInstance();
});
async function withNoEval(fn, options) {
  const box = NoEvalBox.getInstance();
  const handle = box.activate(options);
  try {
    return await handle.run(fn);
  } finally {
    handle.deactivate();
  }
}
function withNoEvalSync(fn, options) {
  const box = NoEvalBox.getInstance();
  const handle = box.activate(options);
  try {
    return handle.run(fn);
  } finally {
    handle.deactivate();
  }
}
function runTrusted(fn) {
  return NoEvalBox.runTrusted(fn);
}
function runTrustedAsync(fn) {
  return NoEvalBox.runTrustedAsync(fn);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  NoEvalBox,
  NoEvalViolationError,
  createConsoleViolationCallback,
  installNoEval,
  isNoEvalLocked,
  runTrusted,
  runTrustedAsync,
  withNoEval,
  withNoEvalSync
});
