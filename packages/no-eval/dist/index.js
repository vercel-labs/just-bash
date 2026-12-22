import {
  NoEvalViolationError,
  applyNoEvalPatches,
  configsEqual,
  createConsoleViolationCallback,
  generateExecutionId,
  getSafeTimestamp,
  installNoEval,
  isNoEvalLocked,
  registerBeforePermanentLockHook,
  resolveNoEvalConfig
} from "./chunks/chunk-E77JY3HA.js";

// src/async-context.ts
import * as nodeAsyncHooks from "node:async_hooks";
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

// src/box.ts
var nativeError = Error;
var MAX_STORED_VIOLATIONS = 1e3;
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
          stack: new nativeError().stack,
          executionId: store?.executionId
        };
        if (box.violations.length < MAX_STORED_VIOLATIONS) {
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
export {
  NoEvalBox,
  NoEvalViolationError,
  createConsoleViolationCallback,
  installNoEval,
  isNoEvalLocked,
  runTrusted,
  runTrustedAsync,
  withNoEval,
  withNoEvalSync
};
