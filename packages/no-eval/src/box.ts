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
  emitNoEvalViolationLog,
  type FeatureFlag,
  generateExecutionId,
  getSafeTimestamp,
  isAllowedByCaller,
  isNoEvalLocked,
  type PatchController,
  type RecordViolationMeta,
  type ResolvedNoEvalConfig,
  registerBeforePermanentLockHook,
  resolveNoEvalConfig,
  type StackBoundaryFn,
  safeCopyConfigWithAllowCallers,
  safeCreateNullProtoObject,
  safeCreateSet,
  safeDefineOwnProperty,
  safeDefineOwnWritableProperty,
  safeFreeze,
  safeHasOwn,
  safeSetAdd,
  safeSetDelete,
  safeSetHas,
  safeSetSize,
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
  trustedExecutionId?: string,
  suspendTrusted?: boolean,
): AsyncScopeStore {
  const store = safeCreateNullProtoObject();
  safeDefineOwnProperty(store, "protectedActive", true);
  safeDefineOwnProperty(store, "executionId", executionId);
  safeDefineOwnProperty(store, "config", config);
  safeDefineOwnProperty(store, "trusted", trusted);
  if (parent !== undefined) {
    safeDefineOwnProperty(store, "parent", parent);
  }
  if (trustedExecutionId !== undefined) {
    safeDefineOwnProperty(store, "trustedExecutionId", trustedExecutionId);
  }
  if (suspendTrusted === true) {
    safeDefineOwnProperty(store, "suspendTrusted", true);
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

function walkProtectedStores(
  store: AsyncScopeStore | undefined,
  visitor: (protectedStore: AsyncScopeStore) => boolean,
): void {
  let current = store;
  let depth = 0;
  let visited: Set<AsyncScopeStore> | undefined;
  let trustedSuspended = false;
  let firstSkippedId: string | undefined;
  let extraSkippedIds: Set<string> | undefined;

  while (
    current &&
    safeHasOwn(current, "protectedActive") &&
    current.protectedActive === true
  ) {
    if (depth >= 64) {
      visited ??= safeCreateSet<AsyncScopeStore>();
      if (safeSetHas(visited, current)) {
        break;
      }
      safeSetAdd(visited, current);
    }
    depth += 1;

    if (
      safeHasOwn(current, "suspendTrusted") &&
      current.suspendTrusted === true
    ) {
      trustedSuspended = true;
      current = safeHasOwn(current, "parent") ? current.parent : undefined;
      continue;
    }

    const isTrusted =
      safeHasOwn(current, "trusted") && current.trusted === true;
    if (isTrusted) {
      const isActive = safeHasOwn(current, "active") && current.active === true;
      if (isActive && !trustedSuspended) {
        const targetId =
          safeHasOwn(current, "trustedExecutionId") &&
          typeof current.trustedExecutionId === "string"
            ? current.trustedExecutionId
            : current.executionId;
        if (firstSkippedId === undefined) {
          firstSkippedId = targetId;
        } else if (firstSkippedId !== targetId) {
          extraSkippedIds ??= safeCreateSet<string>();
          safeSetAdd(extraSkippedIds, targetId);
        }
      }
      current = safeHasOwn(current, "parent") ? current.parent : undefined;
      continue;
    }

    const isSkipped =
      current.executionId === firstSkippedId ||
      (extraSkippedIds !== undefined &&
        safeSetHas(extraSkippedIds, current.executionId));
    if (!isSkipped && visitor(current)) {
      return;
    }
    current = safeHasOwn(current, "parent") ? current.parent : undefined;
  }
}

function hasActiveTrustedFrame(store: AsyncScopeStore | undefined): boolean {
  let current = store;
  let depth = 0;
  let visited: Set<AsyncScopeStore> | undefined;
  while (
    current &&
    safeHasOwn(current, "protectedActive") &&
    current.protectedActive === true
  ) {
    if (depth >= 64) {
      visited ??= safeCreateSet<AsyncScopeStore>();
      if (safeSetHas(visited, current)) {
        return false;
      }
      safeSetAdd(visited, current);
    }
    depth += 1;
    if (
      safeHasOwn(current, "suspendTrusted") &&
      current.suspendTrusted === true
    ) {
      return false;
    }
    if (
      safeHasOwn(current, "trusted") &&
      current.trusted === true &&
      safeHasOwn(current, "active") &&
      current.active === true
    ) {
      return true;
    }
    current = safeHasOwn(current, "parent") ? current.parent : undefined;
  }
  return false;
}

function countActiveEnforcingIdsInChain(
  store: AsyncScopeStore | undefined,
  activeEnforcingIds: ReadonlySet<string>,
): number {
  let current = store;
  let depth = 0;
  let visited: Set<AsyncScopeStore> | undefined;
  let firstMatchedId: string | undefined;
  let extraMatchedIds: Set<string> | undefined;
  let count = 0;

  while (
    current &&
    safeHasOwn(current, "protectedActive") &&
    current.protectedActive === true
  ) {
    if (depth >= 64) {
      visited ??= safeCreateSet<AsyncScopeStore>();
      if (safeSetHas(visited, current)) {
        break;
      }
      safeSetAdd(visited, current);
    }
    depth += 1;

    const isControlFrame =
      (safeHasOwn(current, "trusted") && current.trusted === true) ||
      (safeHasOwn(current, "suspendTrusted") &&
        current.suspendTrusted === true);
    if (
      !isControlFrame &&
      safeSetHas(activeEnforcingIds, current.executionId)
    ) {
      if (firstMatchedId === undefined) {
        firstMatchedId = current.executionId;
        count += 1;
      } else if (firstMatchedId !== current.executionId) {
        extraMatchedIds ??= safeCreateSet<string>();
        if (!safeSetHas(extraMatchedIds, current.executionId)) {
          safeSetAdd(extraMatchedIds, current.executionId);
          count += 1;
        }
      }
    }
    current = safeHasOwn(current, "parent") ? current.parent : undefined;
  }
  return count;
}

function isStoreEffectivelyProtected(
  store: AsyncScopeStore | undefined,
): boolean {
  let found = false;
  walkProtectedStores(store, () => {
    found = true;
    return true;
  });
  return found;
}

function prepareStackTraceRank(mode: NoEvalPrepareStackTraceMode): number {
  if (mode === "block") return 2;
  if (mode === "sanitize") return 1;
  return 0;
}

function isTypeEnabledInConfig(
  config: ResolvedNoEvalConfig,
  type: NoEvalViolationType,
): boolean {
  if (type === "webassembly") return config.blockWebAssembly;
  if (type === "shadow_realm") return config.blockShadowRealm;
  if (type === "timer_string_eval") {
    return config.blockStringTimers;
  }
  if (type === "error_prepare_stack_trace") {
    return config.prepareStackTrace === "block";
  }
  return true;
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
  private activeEnforcingIds: Set<string> = safeCreateSet<string>();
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
      NoEvalBox.instance !== null &&
      safeSetSize(NoEvalBox.instance.activeEnforcingIds) > 0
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
            readOwnConfigProp(scopeOptions, "logViolations") ??
            this.config.logViolations,
          logEmptyProbes:
            readOwnConfigProp(scopeOptions, "logEmptyProbes") ??
            this.config.logEmptyProbes,
          logger:
            readOwnConfigProp(scopeOptions, "logger") ?? this.config.logger,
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
    this.refCount += 1;
    if (isEnforcingScope) {
      safeSetAdd(this.activeEnforcingIds, executionId);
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
          this.activeEnforcingIds = safeCreateSet<string>();
          throw error;
        }
      } else if (this.session) {
        try {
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
        } catch (error) {
          this.refCount -= 1;
          if (isEnforcingScope) {
            safeSetDelete(this.activeEnforcingIds, executionId);
          }
          throw error;
        }
      }
    }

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
        const store = createAsyncScopeStore(
          executionId,
          resolvedScope,
          false,
          als.getStore(),
        );
        return als.run(store, fn);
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
          executionId,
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
          executionId,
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
        this.refCount -= 1;
        if (isEnforcingScope) {
          safeSetDelete(this.activeEnforcingIds, executionId);
        }
        if (this.refCount <= 0) {
          this.refCount = 0;
          this.activeEnforcingIds = safeCreateSet<string>();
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
    this.generation += 1;
    if (!isNoEvalLocked() && this.session) {
      this.session.restore();
      this.session = null;
    }
    this.refCount = 0;
    this.activeEnforcingIds = safeCreateSet<string>();
  }

  private createController(
    als: NonNullable<ReturnType<typeof getAsyncContextStorage>>,
  ): PatchController {
    const box = this;
    let inCallback = false;
    const isStoreBlocking = (
      s: AsyncScopeStore,
      type: NoEvalViolationType,
      boundaryFn?: StackBoundaryFn,
    ): boolean =>
      !s.config.auditMode &&
      isTypeEnabledInConfig(s.config, type) &&
      !safeSetHas(s.config.excludeViolationTypes, type) &&
      !isAllowedByCaller(type, s.config.allowCallers, boundaryFn);

    const isStoreAuditing = (
      s: AsyncScopeStore,
      type: NoEvalViolationType,
      boundaryFn?: StackBoundaryFn,
    ): boolean =>
      s.config.auditMode &&
      isTypeEnabledInConfig(s.config, type) &&
      !safeSetHas(s.config.excludeViolationTypes, type) &&
      !isAllowedByCaller(type, s.config.allowCallers, boundaryFn);

    return {
      isActive(): boolean {
        return box.refCount > 0;
      },
      shouldBlock(
        type: NoEvalViolationType,
        boundaryFn?: StackBoundaryFn,
      ): boolean {
        let blocked = false;
        walkProtectedStores(als.getStore(), (s) => {
          if (isStoreBlocking(s, type, boundaryFn)) {
            blocked = true;
            return true;
          }
          return false;
        });
        return blocked;
      },
      shouldAudit(
        type: NoEvalViolationType,
        boundaryFn?: StackBoundaryFn,
      ): boolean {
        let blocked = false;
        let audited = false;
        walkProtectedStores(als.getStore(), (s) => {
          if (isStoreBlocking(s, type, boundaryFn)) {
            blocked = true;
            return true;
          }
          if (isStoreAuditing(s, type, boundaryFn)) {
            audited = true;
          }
          return false;
        });
        return !blocked && audited;
      },
      isFeatureEnabled(feature: FeatureFlag): boolean {
        let enabled = false;
        walkProtectedStores(als.getStore(), (s) => {
          if (s.config[feature]) {
            enabled = true;
            return true;
          }
          return false;
        });
        return enabled;
      },
      getPrepareStackTraceMode(): NoEvalPrepareStackTraceMode {
        let strictest: NoEvalPrepareStackTraceMode = "allow";
        walkProtectedStores(als.getStore(), (s) => {
          const candidate = s.config.prepareStackTrace;
          if (
            prepareStackTraceRank(candidate) > prepareStackTraceRank(strictest)
          ) {
            strictest = candidate;
            if (strictest === "block") {
              return true;
            }
          }
          return false;
        });
        return strictest;
      },
      shouldSanitizePrepareStackTrace(boundaryFn?: StackBoundaryFn): boolean {
        let sanitize = false;
        walkProtectedStores(als.getStore(), (s) => {
          if (
            s.config.prepareStackTrace === "sanitize" &&
            !s.config.auditMode &&
            !safeSetHas(
              s.config.excludeViolationTypes,
              "error_prepare_stack_trace",
            ) &&
            !isAllowedByCaller(
              "error_prepare_stack_trace",
              s.config.allowCallers,
              boundaryFn,
            )
          ) {
            sanitize = true;
            return true;
          }
          return false;
        });
        return sanitize;
      },
      isOptOutActive(): boolean {
        return hasActiveTrustedFrame(als.getStore());
      },
      runWithoutOptOut<T>(fn: () => T): T {
        const current = als.getStore();
        if (!current || !hasActiveTrustedFrame(current)) {
          return fn();
        }
        const suspendedStore = createAsyncScopeStore(
          current.executionId,
          current.config,
          false,
          current,
          undefined,
          true,
        );
        return als.run(suspendedStore, fn);
      },
      hasConcurrentEnforcingScope(): boolean {
        const totalEnforcing = safeSetSize(box.activeEnforcingIds);
        if (totalEnforcing === 0) {
          return false;
        }
        return (
          countActiveEnforcingIdsInChain(
            als.getStore(),
            box.activeEnforcingIds,
          ) < totalEnforcing
        );
      },
      recordViolation(
        type: NoEvalViolationType,
        path: string,
        message: string,
        meta?: RecordViolationMeta,
      ): NoEvalViolation {
        const rawStore = als.getStore();
        let matchedStore: AsyncScopeStore | undefined;
        let firstProtectedStore: AsyncScopeStore | undefined;
        const targetMode = meta?.mode;
        walkProtectedStores(rawStore, (s) => {
          firstProtectedStore ??= s;
          if (
            (targetMode === "block" &&
              isStoreBlocking(s, type, meta?.boundaryFn)) ||
            (targetMode === "audit" &&
              isStoreAuditing(s, type, meta?.boundaryFn))
          ) {
            matchedStore = s;
            return true;
          }
          return false;
        });
        const attributionStore =
          matchedStore ?? firstProtectedStore ?? rawStore;
        const activeConfig = attributionStore?.config ?? box.config;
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
          ...(attributionStore?.executionId !== undefined
            ? { executionId: attributionStore.executionId }
            : {}),
          ...(isEmptyProbe ? { emptyProbe: true } : {}),
        });
        const mode: "block" | "audit" =
          targetMode ?? (activeConfig.auditMode ? "audit" : "block");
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
                callback(violation);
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
