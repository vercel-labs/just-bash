/**
 * Scoped / reversible `AsyncLocalStorage`-based protection (`NoEvalBox` and
 * ergonomic helpers `withNoEval`, `withNoEvalSync`, `runTrusted`, `runTrustedAsync`).
 */

import {
  type AsyncScopeStore,
  getAsyncContextStorage,
  isAsyncContextSupported,
} from "./async-context.js";
import {
  type AppliedPatchSession,
  applyNoEvalPatches,
  captureImmediateCaller,
  captureSafeStackString,
  cloneArray,
  configsEqual,
  createViolationStore,
  emitFallbackConsoleError,
  emitNoEvalViolationLog,
  type FeatureFlag,
  generateExecutionId,
  getSafeTimestamp,
  intersectCallerRules,
  isAllowedByCaller,
  isNoEvalLocked,
  observeAsyncCallback,
  type PatchController,
  type RecordViolationMeta,
  type ResolvedNoEvalConfig,
  registerBeforePermanentLockHook,
  resolveNoEvalConfig,
  type StackBoundaryFn,
  safeArrayPush,
  safeCopyConfigWithAllowCallers,
  safeCreateNullProtoObject,
  safeDefineOwnProperty,
  safeDefineOwnWritableProperty,
  safeFreeze,
  safeHasOwn,
  safeSetHas,
  safeSetToArray,
  type ViolationStore,
} from "./core.js";
import type {
  NoEvalConfig,
  NoEvalHandle,
  NoEvalPrepareStackTraceMode,
  NoEvalStatus,
  NoEvalViolation,
  NoEvalViolationType,
} from "./types.js";

const MAX_STORED_VIOLATIONS = 1000;

function createAsyncScopeStore(
  executionId: string,
  config: ResolvedNoEvalConfig,
  trusted: boolean,
  parent?: AsyncScopeStore,
): AsyncScopeStore {
  const store = safeCreateNullProtoObject();
  safeDefineOwnProperty(store, "protectedActive", true);
  safeDefineOwnProperty(store, "executionId", executionId);
  safeDefineOwnProperty(store, "config", config);
  safeDefineOwnProperty(store, "trusted", trusted);
  if (parent !== undefined) {
    safeDefineOwnProperty(store, "parent", parent);
  }
  if (trusted) {
    // Reserve mutable `active` liveness revocation strictly for privileged
    // `runTrusted` / `runTrustedAsync` frames so leaked timers cannot retain
    // trusted privilege after exit, while protected frames never expire
    // restrictions while an enclosing `withNoEval` scope remains active.
    safeDefineOwnWritableProperty(store, "active", true);
    return store as unknown as AsyncScopeStore;
  }
  safeDefineOwnProperty(store, "active", true);
  return safeFreeze(store) as unknown as AsyncScopeStore;
}

function getEffectiveProtectedStore(
  store: AsyncScopeStore | undefined,
): AsyncScopeStore | undefined {
  let current = store;
  let depth = 0;
  while (
    current &&
    depth < 64 &&
    safeHasOwn(current, "protectedActive") &&
    current.protectedActive === true
  ) {
    depth++;
    const isTrusted =
      safeHasOwn(current, "trusted") && current.trusted === true;
    if (isTrusted) {
      const isActive = safeHasOwn(current, "active") && current.active === true;
      // Live runTrusted frame suspends protection; once exited (active=false),
      // recover the enclosing protected parent store.
      if (isActive) {
        return undefined;
      }
      current = safeHasOwn(current, "parent") ? current.parent : undefined;
      continue;
    }
    return current;
  }
  return undefined;
}

function isStoreEffectivelyProtected(
  store: AsyncScopeStore | undefined,
): store is AsyncScopeStore {
  return getEffectiveProtectedStore(store) !== undefined;
}

function readOwnConfigProp<K extends keyof NoEvalConfig>(
  options: NoEvalConfig | undefined,
  key: K,
): NoEvalConfig[K] | undefined {
  if (!options || !safeHasOwn(options, key)) {
    return undefined;
  }
  return options[key];
}

function prepareStackTraceRank(mode: NoEvalPrepareStackTraceMode): number {
  if (mode === "block") return 2;
  if (mode === "sanitize") return 1;
  return 0;
}

function mergeNestedNoEvalConfig(
  parent: ResolvedNoEvalConfig,
  child: ResolvedNoEvalConfig,
): ResolvedNoEvalConfig {
  const parentCb = parent.onViolation;
  const childCb = child.onViolation;
  const onViolation =
    parentCb && childCb && parentCb !== childCb
      ? (violation: NoEvalViolation): void => {
          try {
            observeAsyncCallback(parentCb(violation));
          } catch {
            // Isolate parent telemetry callback errors
          }
          try {
            observeAsyncCallback(childCb(violation));
          } catch {
            // Isolate child telemetry callback errors
          }
        }
      : (childCb ?? parentCb);

  const parentLogger = parent.logViolations ? parent.logger : undefined;
  const childLogger = child.logViolations ? child.logger : undefined;
  const logger = parent.logViolations
    ? parentLogger && childLogger && parentLogger !== childLogger
      ? (line: string, violation: NoEvalViolation): unknown => {
          try {
            observeAsyncCallback(childLogger(line, violation));
          } catch {
            // Isolate nested logger errors from parent telemetry
          }
          return parentLogger(line, violation);
        }
      : !parentLogger && childLogger
        ? (line: string, violation: NoEvalViolation): void => {
            try {
              observeAsyncCallback(childLogger(line, violation));
            } catch {
              // Isolate child custom logger errors from outer default console sink
            }
            emitFallbackConsoleError(line);
          }
        : parentLogger
    : childLogger;

  const logViolations = parent.logViolations || child.logViolations;
  const logEmptyProbes = parent.logEmptyProbes || child.logEmptyProbes;

  // An outer audit scope must not promote its optional flags (such as
  // blockWebAssembly) into hard blocks inside an inner enforcing scope, and an
  // inner audit scope must neither weaken an outer enforcing scope nor promote
  // its own optional audit flags into hard blocks — while still preserving
  // telemetry (onViolation & logger/logging) from both scopes.
  if (parent.auditMode !== child.auditMode) {
    const enforcing = parent.auditMode ? child : parent;
    const mergedMixed = resolveNoEvalConfig({
      enabled: true,
      auditMode: false,
      onViolation,
      excludeViolationTypes: safeSetToArray(enforcing.excludeViolationTypes),
      blockStringTimers: enforcing.blockStringTimers,
      blockShadowRealm: enforcing.blockShadowRealm,
      blockWebAssembly: enforcing.blockWebAssembly,
      prepareStackTrace: enforcing.prepareStackTrace,
      logViolations,
      logEmptyProbes,
      logger,
    });
    return enforcing.allowCallers.length === 0
      ? mergedMixed
      : safeCopyConfigWithAllowCallers(mergedMixed, enforcing.allowCallers);
  }

  const parentExcluded = safeSetToArray(parent.excludeViolationTypes);
  const intersectedExcluded: NoEvalViolationType[] = [];
  for (let i = 0; i < parentExcluded.length; i += 1) {
    const type = parentExcluded[i];
    if (safeSetHas(child.excludeViolationTypes, type)) {
      safeArrayPush(intersectedExcluded, type);
    }
  }
  const stricterPrepare =
    prepareStackTraceRank(parent.prepareStackTrace) >=
    prepareStackTraceRank(child.prepareStackTrace)
      ? parent.prepareStackTrace
      : child.prepareStackTrace;

  const merged = resolveNoEvalConfig({
    enabled: true,
    auditMode: parent.auditMode && child.auditMode,
    onViolation,
    excludeViolationTypes: intersectedExcluded,
    blockStringTimers: parent.blockStringTimers || child.blockStringTimers,
    blockShadowRealm: parent.blockShadowRealm || child.blockShadowRealm,
    blockWebAssembly: parent.blockWebAssembly || child.blockWebAssembly,
    prepareStackTrace: stricterPrepare,
    logViolations,
    logEmptyProbes,
    logger,
  });
  const sharedRules = intersectCallerRules(
    parent.allowCallers,
    child.allowCallers,
  );
  return sharedRules.length === 0
    ? merged
    : safeCopyConfigWithAllowCallers(merged, sharedRules);
}

/**
 * Managed, reference-counted reversible protection box backed by
 * `AsyncLocalStorage`.
 *
 * Only code executing inside `handle.run(...)` (and async continuations spawned
 * within it) is blocked; unrelated concurrent work in the same process remains
 * unaffected, and all global descriptors are restored cleanly when the final
 * handle deactivates (unless permanent `installNoEval()` is active).
 */
export class NoEvalBox {
  private static instance: NoEvalBox | null = null;

  private config: ResolvedNoEvalConfig;
  private refCount = 0;
  private enforcingRefCount = 0;
  private generation = 0;
  private session: AppliedPatchSession | null = null;
  private patchFailures: string[] = [];
  private violationStore: ViolationStore = createViolationStore(
    MAX_STORED_VIOLATIONS,
  );

  private constructor(config: ResolvedNoEvalConfig) {
    this.config = config;
  }

  /**
   * Get or create the singleton `NoEvalBox` instance.
   *
   * Throws if called with a conflicting config while protection is actively
   * running (`refCount > 0`) to prevent silent security downgrades.
   */
  public static getInstance(config?: NoEvalConfig): NoEvalBox {
    if (!NoEvalBox.instance) {
      NoEvalBox.instance = new NoEvalBox(resolveNoEvalConfig(config));
      return NoEvalBox.instance;
    }
    if (config !== undefined) {
      const resolved = resolveNoEvalConfig(config);
      if (NoEvalBox.instance.refCount === 0) {
        NoEvalBox.instance.config = resolved;
      } else if (!configsEqual(resolved, NoEvalBox.instance.config)) {
        throw new Error(
          "NoEvalBox config conflict: configuration cannot change while protection is active. " +
            "Call NoEvalBox.resetInstance() between incompatible configurations or pass per-scope options to withNoEval().",
        );
      }
    }
    return NoEvalBox.instance;
  }

  /**
   * Force-deactivate and reset the singleton instance (primarily for tests).
   */
  public static resetInstance(): void {
    if (NoEvalBox.instance) {
      NoEvalBox.instance.forceDeactivate();
      NoEvalBox.instance = null;
    }
  }

  /**
   * Returns `true` when the current async context is inside an active
   * protected scope (and not inside `runTrusted`) or when permanent
   * `installNoEval()` lockdown is active.
   */
  public static isInProtectedContext(): boolean {
    if (isNoEvalLocked()) {
      return true;
    }
    const als = getAsyncContextStorage();
    if (!als) return false;
    return isStoreEffectivelyProtected(als.getStore());
  }

  /**
   * Internal check used before permanent `installNoEval()` installation so
   * `installNoEval({ auditMode: true })` cannot tear down active enforcing
   * scoped executions.
   */
  public static hasActiveEnforcingScopes(): boolean {
    return (
      NoEvalBox.instance !== null && NoEvalBox.instance.enforcingRefCount > 0
    );
  }

  public isSupported(): boolean {
    return isAsyncContextSupported();
  }

  public isActive(): boolean {
    return this.refCount > 0 || isNoEvalLocked();
  }

  public getStatus(): NoEvalStatus {
    const locked = isNoEvalLocked();
    const supported = isAsyncContextSupported();
    if (!supported && !locked) {
      return {
        supported: false,
        active: false,
        permanentlyLocked: false,
        reason:
          "AsyncLocalStorage is unavailable in this environment; use installNoEval() for permanent realm lockdown.",
      };
    }
    return {
      supported,
      active: this.refCount > 0 || locked,
      permanentlyLocked: locked,
    };
  }

  public getViolations(): readonly NoEvalViolation[] {
    return this.violationStore.getAll();
  }

  public clearViolations(): void {
    this.violationStore.clear();
  }

  public getPatchFailures(): readonly string[] {
    return cloneArray(this.patchFailures);
  }

  /**
   * Activate scoped protection (reference-counted) and return a handle whose
   * `run()` executes callbacks inside an isolated `AsyncLocalStorage` context.
   */
  public activate(scopeOptions?: NoEvalConfig): NoEvalHandle {
    const scopeAllowCallers = readOwnConfigProp(scopeOptions, "allowCallers");
    const explicitLogViolations = readOwnConfigProp(
      scopeOptions,
      "logViolations",
    );
    const explicitLogger = readOwnConfigProp(scopeOptions, "logger");
    const baseResolved = scopeOptions
      ? resolveNoEvalConfig({
          enabled:
            readOwnConfigProp(scopeOptions, "enabled") ?? this.config.enabled,
          auditMode:
            readOwnConfigProp(scopeOptions, "auditMode") ??
            this.config.auditMode,
          onViolation:
            readOwnConfigProp(scopeOptions, "onViolation") ??
            this.config.onViolation,
          excludeViolationTypes:
            readOwnConfigProp(scopeOptions, "excludeViolationTypes") ??
            safeSetToArray(this.config.excludeViolationTypes),
          blockStringTimers:
            readOwnConfigProp(scopeOptions, "blockStringTimers") ??
            this.config.blockStringTimers,
          blockShadowRealm:
            readOwnConfigProp(scopeOptions, "blockShadowRealm") ??
            this.config.blockShadowRealm,
          blockWebAssembly:
            readOwnConfigProp(scopeOptions, "blockWebAssembly") ??
            this.config.blockWebAssembly,
          prepareStackTrace:
            readOwnConfigProp(scopeOptions, "prepareStackTrace") ??
            this.config.prepareStackTrace,
          logViolations:
            explicitLogViolations ??
            (explicitLogger !== undefined ? true : this.config.logViolations),
          logEmptyProbes:
            readOwnConfigProp(scopeOptions, "logEmptyProbes") ??
            this.config.logEmptyProbes,
          logger: explicitLogger ?? this.config.logger,
          allowCallers: scopeAllowCallers,
        })
      : this.config;
    const resolvedScope: ResolvedNoEvalConfig =
      scopeOptions && scopeAllowCallers === undefined
        ? safeCopyConfigWithAllowCallers(baseResolved, this.config.allowCallers)
        : baseResolved;

    const executionId = generateExecutionId();
    const als = getAsyncContextStorage();

    // Disabled or unsupported environment (e.g. browser without AsyncLocalStorage)
    if (!resolvedScope.enabled || !als) {
      let deactivated = false;
      const assertHandleActive = (): void => {
        if (deactivated) {
          throw new Error(
            "no-eval: cannot run on a deactivated or invalidated NoEvalBox handle",
          );
        }
      };
      return {
        run: <T>(fn: () => T): T => {
          assertHandleActive();
          return fn();
        },
        runTrusted: <T>(fn: () => T): T => {
          assertHandleActive();
          return fn();
        },
        runTrustedAsync: async <T>(fn: () => Promise<T>): Promise<T> => {
          assertHandleActive();
          return await fn();
        },
        deactivate: (): void => {
          deactivated = true;
        },
        executionId,
      };
    }

    const isEnforcingScope = !resolvedScope.auditMode;
    this.refCount++;
    if (isEnforcingScope) {
      this.enforcingRefCount++;
    }
    if (!isNoEvalLocked()) {
      if (this.refCount === 1) {
        try {
          this.session = applyNoEvalPatches(
            this.createController(als),
            {
              blockStringTimers: resolvedScope.blockStringTimers,
              blockShadowRealm: resolvedScope.blockShadowRealm,
              blockWebAssembly: resolvedScope.blockWebAssembly,
              prepareStackTrace: resolvedScope.prepareStackTrace,
            },
            false,
          );
          this.patchFailures = [...this.session.patchFailures];
        } catch (error) {
          this.session?.restore();
          this.session = null;
          this.refCount = 0;
          this.enforcingRefCount = 0;
          throw error;
        }
      } else if (this.session) {
        // Lazily attach optional feature patches if a nested/concurrent scope
        // requests a feature that wasn't enabled on the first activation.
        if (resolvedScope.blockWebAssembly) {
          this.session.ensureWebAssemblyPatched();
        }
        if (resolvedScope.blockShadowRealm) {
          this.session.ensureShadowRealmPatched();
        }
        if (resolvedScope.blockStringTimers) {
          this.session.ensureStringTimersPatched();
        }
        if (resolvedScope.prepareStackTrace !== "allow") {
          this.session.ensureErrorPrepareStackTracePatched();
        }
        this.patchFailures = [...this.session.patchFailures];
      }
    }

    const store: AsyncScopeStore = createAsyncScopeStore(
      executionId,
      resolvedScope,
      false,
    );
    const handleGeneration = this.generation;
    let deactivated = false;

    const assertHandleValid = (): void => {
      if (deactivated || handleGeneration !== this.generation) {
        throw new Error(
          "no-eval: cannot run on a deactivated or invalidated NoEvalBox handle",
        );
      }
    };

    return {
      run: <T>(fn: () => T): T => {
        assertHandleValid();
        const parent = getEffectiveProtectedStore(als.getStore());
        const runStore = parent
          ? createAsyncScopeStore(
              executionId,
              mergeNestedNoEvalConfig(parent.config, resolvedScope),
              false,
              parent,
            )
          : store;
        return als.run(runStore, fn);
      },
      runTrusted: <T>(fn: () => T): T => {
        assertHandleValid();
        const current = als.getStore();
        if (!current) {
          return fn();
        }
        const trustedStore = createAsyncScopeStore(
          current.executionId,
          current.config,
          true,
          current,
        );
        try {
          return als.run(trustedStore, fn);
        } finally {
          trustedStore.active = false;
        }
      },
      runTrustedAsync: async <T>(fn: () => Promise<T>): Promise<T> => {
        assertHandleValid();
        const current = als.getStore();
        if (!current) {
          return await fn();
        }
        const trustedStore = createAsyncScopeStore(
          current.executionId,
          current.config,
          true,
          current,
        );
        try {
          return await als.run(trustedStore, fn);
        } finally {
          trustedStore.active = false;
        }
      },
      deactivate: (): void => {
        if (deactivated) return;
        deactivated = true;
        if (handleGeneration !== this.generation) return;
        this.refCount--;
        if (isEnforcingScope && this.enforcingRefCount > 0) {
          this.enforcingRefCount--;
        }
        if (this.refCount <= 0) {
          this.refCount = 0;
          this.enforcingRefCount = 0;
          if (!isNoEvalLocked() && this.session) {
            this.session.restore();
            this.session = null;
          }
        }
      },
      executionId,
    };
  }

  /**
   * Force-restore reversible patches regardless of reference count.
   * Never affects permanent `installNoEval()` lockdown.
   */
  public forceDeactivate(): void {
    this.generation++;
    if (!isNoEvalLocked() && this.session) {
      this.session.restore();
      this.session = null;
    }
    this.refCount = 0;
    this.enforcingRefCount = 0;
  }

  private createController(
    als: NonNullable<ReturnType<typeof getAsyncContextStorage>>,
  ): PatchController {
    const box = this;
    let inCallback = false;
    return {
      isActive(): boolean {
        return box.refCount > 0;
      },
      shouldBlock(
        type: NoEvalViolationType,
        boundaryFn?: StackBoundaryFn,
      ): boolean {
        const store = als.getStore();
        if (!isStoreEffectivelyProtected(store)) {
          return false;
        }
        if (store.config.auditMode) {
          return false;
        }
        if (safeSetHas(store.config.excludeViolationTypes, type)) {
          return false;
        }
        if (isAllowedByCaller(type, store.config.allowCallers, boundaryFn)) {
          return false;
        }
        return true;
      },
      shouldAudit(
        type: NoEvalViolationType,
        boundaryFn?: StackBoundaryFn,
      ): boolean {
        const store = als.getStore();
        if (!isStoreEffectivelyProtected(store)) {
          return false;
        }
        if (!store.config.auditMode) {
          return false;
        }
        if (safeSetHas(store.config.excludeViolationTypes, type)) {
          return false;
        }
        if (isAllowedByCaller(type, store.config.allowCallers, boundaryFn)) {
          return false;
        }
        return true;
      },
      isFeatureEnabled(feature: FeatureFlag): boolean {
        const store = als.getStore();
        if (
          !store ||
          !safeHasOwn(store, "protectedActive") ||
          store.protectedActive !== true
        ) {
          return false;
        }
        return store.config[feature];
      },
      getPrepareStackTraceMode(): NoEvalPrepareStackTraceMode {
        const store = als.getStore();
        if (
          !store ||
          !safeHasOwn(store, "protectedActive") ||
          store.protectedActive !== true
        ) {
          return "allow";
        }
        return store.config.prepareStackTrace;
      },
      recordViolation(
        type: NoEvalViolationType,
        path: string,
        message: string,
        meta?: RecordViolationMeta,
      ): NoEvalViolation {
        const store = als.getStore();
        const activeConfig = store?.config ?? box.config;
        const caller = captureImmediateCaller(meta?.boundaryFn);
        const isEmptyProbe =
          meta !== undefined &&
          safeHasOwn(meta, "emptyProbe") &&
          meta.emptyProbe === true;
        const violation = box.violationStore.record({
          timestamp: getSafeTimestamp(),
          type,
          path,
          message,
          ...(caller !== undefined ? { caller } : {}),
          stack: captureSafeStackString(),
          ...(store?.executionId !== undefined
            ? { executionId: store.executionId }
            : {}),
          ...(isEmptyProbe ? { emptyProbe: true } : {}),
        });
        const mode: "block" | "audit" =
          meta?.mode ?? (activeConfig.auditMode ? "audit" : "block");
        const callback = activeConfig.onViolation;
        // Emit logs and run user callbacks OUTSIDE `runTrusted()` so attacker
        // hooks on `process.stderr.write` or re-entrant callbacks NEVER execute
        // with `store.trusted === true`.
        if (!inCallback) {
          inCallback = true;
          try {
            emitNoEvalViolationLog(violation, mode, activeConfig);
            if (callback) {
              try {
                observeAsyncCallback(callback(violation));
              } catch {
                // Ignore user callback errors so protection stays intact
              }
            }
          } finally {
            inCallback = false;
          }
        }
        return violation;
      },
    };
  }
}

// Ensure permanent `installNoEval()` refuses to downgrade active enforcing
// scoped contexts into observational-only audit mode, and otherwise cleanly
// restores reversible patches so permanent lockdown wraps true native descriptors.
registerBeforePermanentLockHook((incoming) => {
  if (incoming.auditMode && NoEvalBox.hasActiveEnforcingScopes()) {
    throw new Error(
      "no-eval: cannot install auditMode while enforcing scoped NoEvalBox / withNoEval contexts are active",
    );
  }
  NoEvalBox.resetInstance();
});

/**
 * Execute an async or sync function inside a scoped, reversible `no-eval`
 * protection context. Automatically restores patches when finished.
 *
 * Fails closed by throwing when `AsyncLocalStorage` is unavailable in the
 * current runtime (unless `options.enabled === false`). Use `installNoEval()`
 * in runtimes without `AsyncLocalStorage` (such as browsers).
 */
export async function withNoEval<T>(
  fn: () => Promise<T> | T,
  options?: NoEvalConfig,
): Promise<T> {
  const explicitEnabled = readOwnConfigProp(options, "enabled");
  if (explicitEnabled !== false && !isAsyncContextSupported()) {
    throw new Error(
      "no-eval: withNoEval() requires AsyncLocalStorage (unavailable in this runtime); use installNoEval() instead.",
    );
  }
  const box = NoEvalBox.getInstance();
  // Explicitly resolve `enabled` from `options` (default `true`) so an earlier
  // `NoEvalBox.getInstance({ enabled: false })` call cannot silently disable
  // `withNoEval()`.
  const effectiveOptions: NoEvalConfig = options
    ? { ...options, enabled: explicitEnabled ?? true }
    : { enabled: true };
  const handle = box.activate(effectiveOptions);
  try {
    return await handle.run(fn);
  } finally {
    handle.deactivate();
  }
}

/**
 * Execute a synchronous function inside a scoped, reversible `no-eval`
 * protection context. Automatically restores patches when finished.
 *
 * Fails closed by throwing when `AsyncLocalStorage` is unavailable in the
 * current runtime (unless `options.enabled === false`). Use `installNoEval()`
 * in runtimes without `AsyncLocalStorage` (such as browsers).
 */
export function withNoEvalSync<T>(fn: () => T, options?: NoEvalConfig): T {
  const explicitEnabled = readOwnConfigProp(options, "enabled");
  if (explicitEnabled !== false && !isAsyncContextSupported()) {
    throw new Error(
      "no-eval: withNoEvalSync() requires AsyncLocalStorage (unavailable in this runtime); use installNoEval() instead.",
    );
  }
  const box = NoEvalBox.getInstance();
  const effectiveOptions: NoEvalConfig = options
    ? { ...options, enabled: explicitEnabled ?? true }
    : { enabled: true };
  const handle = box.activate(effectiveOptions);
  try {
    return handle.run(fn);
  } finally {
    handle.deactivate();
  }
}
