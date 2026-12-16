/**
 * Worker Defense-in-Depth
 *
 * A simplified version of DefenseInDepthBox designed for use in Worker threads.
 * Since workers have their own isolated V8 context, we don't need AsyncLocalStorage
 * to track execution context - the entire worker IS the sandboxed context.
 *
 * Key differences from DefenseInDepthBox:
 * - No AsyncLocalStorage (always blocks, no context tracking needed)
 * - Single activation model (apply patches once at worker startup)
 * - Violations reported via callback (typically postMessage to parent)
 *
 * Usage in a worker:
 * ```typescript
 * import { parentPort } from 'node:worker_threads';
 * import { WorkerDefenseInDepth } from '../security/worker-defense-in-depth.js';
 *
 * // Apply patches at worker startup
 * const defense = new WorkerDefenseInDepth({
 *   onViolation: (v) => parentPort?.postMessage({ type: 'security-violation', violation: v }),
 * });
 *
 * // All code in the worker is now protected
 * // Attempting Function, eval, etc. will throw SecurityViolationError
 * ```
 *
 * Constructor Protection:
 * Function.prototype.constructor returns a proxy that allows property reads
 * (e.g., `.constructor.name` for type introspection) but blocks invocation
 * (e.g., `.constructor("code")` for dynamic code execution).
 *
 * IMPORTANT: This is a SECONDARY defense layer. It should never be relied upon
 * as the primary security mechanism. The primary security comes from proper
 * sandboxing, input validation, and architectural constraints.
 *
 * Dynamic import() mitigation (three layers):
 * 1. Module._resolveFilename blocked — catches file-based specifiers
 * 2. Main-thread ESM loader hooks block data:/blob: URLs (not in workers)
 * 3. Filesystem restrictions — OverlayFs writes to memory only
 *
 * Note: ESM loader hooks are registered by DefenseInDepthBox in the main
 * thread. Workers inherit the hooks automatically. Worker-level registration
 * is not needed (and would require require('node:module') which is blocked).
 */

import {
  type BlockedGlobal,
  getBlockedGlobals,
  getBlockedGlobalViolationTypes,
} from "./blocked-globals.js";
import {
  ADDITIONAL_MODULE_SURFACE_PROPS,
  getCoreProtectedConstructors,
  getCoreProtectedPrototypes,
  getUndiciGlobalDispatcherSymbols,
  LAZY_HOST_GLOBAL_SPECS,
  LAZY_PROCESS_PROPERTY_SPECS,
  LEGACY_REGEXP_STATIC_PROPS,
} from "./defense-shared.js";
import { getSafeTimestamp } from "./safe-timestamp.js";
import type {
  DefenseInDepthConfig,
  SecurityViolation,
  SecurityViolationType,
} from "./types.js";
import {
  assertExcludableViolationTypes,
  formatViolationErrorMessage,
} from "./violation-error-message.js";

const WORKER_SPECIAL_EXCLUDABLE_VIOLATION_TYPES =
  new Set<SecurityViolationType>([
    "error_prepare_stack_trace" as const,
    "module_load" as const,
    "module_resolve_filename" as const,
    "process_main_module" as const,
    "process_exec_path" as const,
    "process_connected" as const,
  ]);

/**
 * Error thrown when a security violation is detected.
 */
export class WorkerSecurityViolationError extends Error {
  constructor(
    message: string,
    public readonly violation: SecurityViolation,
  ) {
    super(
      formatViolationErrorMessage(
        message,
        violation.type,
        WORKER_SPECIAL_EXCLUDABLE_VIOLATION_TYPES.has(violation.type) ||
          getBlockedGlobalViolationTypes().has(violation.type),
      ),
    );
    this.name = "WorkerSecurityViolationError";
  }
}

/**
 * Statistics about the worker defense layer.
 */
export interface WorkerDefenseStats {
  /** Total number of violations detected */
  violationsBlocked: number;
  /** List of all violations detected (capped to prevent memory issues) */
  violations: SecurityViolation[];
  /** Whether patches are currently active */
  isActive: boolean;
}

// Maximum number of violations to store (prevent memory issues)
const MAX_STORED_VIOLATIONS = 1000;

// Capture native descriptor APIs before worker patches wrap Object/Reflect
// so patch installation and teardown never self-block.
const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

type NodeModuleClass = Record<string, unknown>;
type WorkerNodeModuleApi = {
  Module?: NodeModuleClass;
  default?: NodeModuleClass;
};
let nodeModuleClass: NodeModuleClass | null = null;
let nodeBufferApi: Record<string, unknown> | null = null;
try {
  const getBuiltinModule = (
    process as typeof process & {
      getBuiltinModule?: (specifier: string) => unknown;
    }
  ).getBuiltinModule;
  const moduleApi =
    typeof getBuiltinModule === "function"
      ? (getBuiltinModule("module") as unknown as WorkerNodeModuleApi)
      : typeof require === "function"
        ? // eslint-disable-next-line @typescript-eslint/no-require-imports
          (require("node:module") as unknown as WorkerNodeModuleApi)
        : null;
  nodeModuleClass = moduleApi?.Module ?? moduleApi?.default ?? null;
  if (typeof getBuiltinModule === "function") {
    nodeBufferApi =
      (getBuiltinModule("node:buffer") as
        | Record<string, unknown>
        | undefined) ?? null;
    const workerThreads = getBuiltinModule("worker_threads") as
      | { isMainThread?: boolean }
      | undefined;
    const isWorkerThread = workerThreads?.isMainThread === false;
    if (isWorkerThread) {
      // Node initializes parts of worker message serialization lazily through
      // node:crypto. Force that host-only bootstrap before Module methods are
      // sealed; no guest callback is reachable during module evaluation.
      const cryptoApi = getBuiltinModule("crypto") as
        | { randomUUID?: () => string }
        | undefined;
      cryptoApi?.randomUUID?.();
    }
  }
} catch {
  nodeModuleClass = null;
}

/**
 * Generate a random execution ID for correlation.
 */
function generateExecutionId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Worker Defense-in-Depth
 *
 * Applies security patches to dangerous JavaScript globals in a worker context.
 * Unlike DefenseInDepthBox, this is designed for workers where the entire
 * execution context is sandboxed.
 */
export class WorkerDefenseInDepth {
  private config: DefenseInDepthConfig;
  private isActivated = false;
  private originalDescriptors: Array<{
    target: object;
    prop: string;
    descriptor: PropertyDescriptor | undefined;
  }> = [];
  /**
   * Restores the native accessor backing slot for module methods patched via
   * their setter (see protectModuleMethod). Restoring the descriptor alone
   * does not clear that slot, since the runtime's setter, not the descriptor
   * shape, is what tracks the active override.
   */
  private moduleAccessorResets: Array<() => void> = [];
  private patchFailures: string[] = [];
  private violations: SecurityViolation[] = [];
  private executionId: string;

  /**
   * Original Proxy constructor, captured before patching.
   * This is captured at instance creation time to ensure we get the unpatched version.
   */
  private originalProxy: ProxyConstructor;

  /**
   * Recursion guard to prevent infinite loops when proxy traps trigger
   * code that accesses the same proxied object (e.g., process.env).
   */
  private inTrap = false;

  /**
   * Create and activate the worker defense layer.
   *
   * @param config - Configuration for the defense layer
   */
  constructor(config: DefenseInDepthConfig) {
    assertExcludableViolationTypes(config.excludeViolationTypes);

    // Capture original Proxy BEFORE any patching occurs
    // This ensures we can create blocking proxies even after patching
    this.originalProxy = Proxy;

    this.config = config;
    this.executionId = generateExecutionId();

    // Default to enabled if not explicitly set to false
    if (config.enabled !== false) {
      this.activate();
    }
  }

  /**
   * Get statistics about the defense layer.
   */
  getStats(): WorkerDefenseStats {
    return {
      violationsBlocked: this.violations.length,
      violations: [...this.violations],
      isActive: this.isActivated,
    };
  }

  /**
   * Clear stored violations. Useful for testing.
   */
  clearViolations(): void {
    this.violations = [];
  }

  /**
   * Get the execution ID for this worker.
   */
  getExecutionId(): string {
    return this.executionId;
  }

  /**
   * Deactivate the defense layer and restore original globals.
   * Typically only needed for testing.
   */
  deactivate(): void {
    if (!this.isActivated) {
      return;
    }
    this.restorePatches();
    this.isActivated = false;
  }

  /**
   * Activate the defense layer by applying patches.
   */
  private activate(): void {
    if (this.isActivated) {
      return;
    }

    try {
      this.applyPatches();
      this.isActivated = true;
    } catch (error) {
      this.restorePatches();
      this.isActivated = false;
      throw error;
    }
  }

  /**
   * Get a human-readable path for a target object and property.
   */
  private getPathForTarget(target: object, prop: string): string {
    if (target === globalThis) {
      return `globalThis.${prop}`;
    }
    if (typeof process !== "undefined" && target === process) {
      return `process.${prop}`;
    }
    if (target === Error) {
      return `Error.${prop}`;
    }
    if (target === Function.prototype) {
      return `Function.prototype.${prop}`;
    }
    if (target === Object.prototype) {
      return `Object.prototype.${prop}`;
    }
    return `<object>.${prop}`;
  }

  /**
   * Record a violation and invoke the callback.
   * In worker context, blocking always happens (no audit mode context check).
   */
  private recordViolation(
    type: SecurityViolationType,
    path: string,
    message: string,
  ): SecurityViolation {
    const violation: SecurityViolation = {
      timestamp: getSafeTimestamp(),
      type,
      message,
      path,
      stack: new Error().stack,
      executionId: this.executionId,
    };

    // Store violation (with cap to prevent memory issues)
    if (this.violations.length < MAX_STORED_VIOLATIONS) {
      this.violations.push(violation);
    }

    // Invoke callback if configured (typically sends to parent thread)
    if (this.config.onViolation) {
      try {
        this.config.onViolation(violation);
      } catch (e) {
        // Ignore callback errors
        console.debug(
          "[WorkerDefenseInDepth] onViolation callback threw:",
          e instanceof Error ? e.message : e,
        );
      }
    }

    return violation;
  }

  /**
   * Create a blocking proxy for a function.
   * In worker context, always blocks (no context check needed).
   */
  private createBlockingProxy<T extends (...args: unknown[]) => unknown>(
    original: T,
    path: string,
    violationType: SecurityViolationType,
  ): T {
    const self = this;
    const auditMode = this.config.auditMode;

    // @banned-pattern-ignore: intentional Proxy usage for security blocking
    // Use this.originalProxy to avoid being blocked by our own patches
    return new this.originalProxy(original, {
      apply(target, thisArg, args) {
        const message = `${path} is blocked in worker context`;
        const violation = self.recordViolation(violationType, path, message);

        if (!auditMode) {
          throw new WorkerSecurityViolationError(message, violation);
        }
        // Audit mode: log but allow
        return Reflect.apply(target, thisArg, args);
      },
      construct(target, args, newTarget) {
        const message = `${path} constructor is blocked in worker context`;
        const violation = self.recordViolation(violationType, path, message);

        if (!auditMode) {
          throw new WorkerSecurityViolationError(message, violation);
        }
        // Audit mode: log but allow
        return Reflect.construct(target, args, newTarget);
      },
    }) as T;
  }

  /**
   * Create a blocking proxy for an object (blocks all property access).
   */
  private createBlockingObjectProxy<T extends object>(
    original: T,
    path: string,
    violationType: SecurityViolationType,
    allowedKeys?: Set<string>,
  ): T {
    const self = this;
    const auditMode = this.config.auditMode;

    // @banned-pattern-ignore: intentional Proxy usage for security blocking
    // Use this.originalProxy to avoid being blocked by our own patches
    return new this.originalProxy(original, {
      get(target, prop, receiver) {
        // Recursion guard: if we're already in a trap (e.g., recordViolation
        // triggers process.env access), just return the value to avoid infinite loop
        if (self.inTrap) {
          return Reflect.get(target, prop, receiver);
        }
        // Allow specific keys through (e.g., Node.js internal env vars like FORCE_COLOR)
        if (allowedKeys && typeof prop === "string" && allowedKeys.has(prop)) {
          return Reflect.get(target, prop, receiver);
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.get(target, prop, receiver);
        } finally {
          self.inTrap = false;
        }
      },
      set(target, prop, value, receiver) {
        const setValue = () =>
          path === "process.env" && prop === "DEBUG"
            ? Reflect.set(target, prop, value)
            : Reflect.set(target, prop, value, receiver);
        if (self.inTrap) {
          return setValue();
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} modification is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return setValue();
        } finally {
          self.inTrap = false;
        }
      },
      ownKeys(target) {
        if (self.inTrap) {
          return Reflect.ownKeys(target);
        }
        self.inTrap = true;
        try {
          const message = `${path} enumeration is blocked in worker context`;
          const violation = self.recordViolation(violationType, path, message);

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.ownKeys(target);
        } finally {
          self.inTrap = false;
        }
      },
      getOwnPropertyDescriptor(target, prop) {
        if (self.inTrap) {
          return Reflect.getOwnPropertyDescriptor(target, prop);
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} descriptor access is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
        } finally {
          self.inTrap = false;
        }
      },
      has(target, prop) {
        if (self.inTrap) {
          return Reflect.has(target, prop);
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} existence check is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.has(target, prop);
        } finally {
          self.inTrap = false;
        }
      },
      deleteProperty(target, prop) {
        if (self.inTrap) {
          return Reflect.deleteProperty(target, prop);
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} deletion is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.deleteProperty(target, prop);
        } finally {
          self.inTrap = false;
        }
      },
      setPrototypeOf(target, proto) {
        if (self.inTrap) {
          return Reflect.setPrototypeOf(target, proto);
        }
        self.inTrap = true;
        try {
          const message = `${path} setPrototypeOf is blocked in worker context`;
          const violation = self.recordViolation(violationType, path, message);

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.setPrototypeOf(target, proto);
        } finally {
          self.inTrap = false;
        }
      },
      defineProperty(target, prop, descriptor) {
        if (self.inTrap) {
          return Reflect.defineProperty(target, prop, descriptor);
        }
        self.inTrap = true;
        try {
          const fullPath = `${path}.${String(prop)}`;
          const message = `${fullPath} defineProperty is blocked in worker context`;
          const violation = self.recordViolation(
            violationType,
            fullPath,
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return Reflect.defineProperty(target, prop, descriptor);
        } finally {
          self.inTrap = false;
        }
      },
    }) as T;
  }

  private createReadonlyObjectProxy<T extends object>(
    original: T,
    path: string,
    violationType: SecurityViolationType,
  ): T {
    const auditMode = this.config.auditMode;
    const allowOrThrow = (operation: string): void => {
      const message = `${path} ${operation} is blocked in worker context`;
      const violation = this.recordViolation(violationType, path, message);
      if (!auditMode) {
        throw new WorkerSecurityViolationError(message, violation);
      }
    };

    // @banned-pattern-ignore: intentional Proxy usage for reversible security blocking
    return new this.originalProxy(original, {
      set(target, prop, value, receiver) {
        allowOrThrow("modification");
        return Reflect.set(target, prop, value, receiver);
      },
      defineProperty(target, prop, descriptor) {
        allowOrThrow("defineProperty");
        return Reflect.defineProperty(target, prop, descriptor);
      },
      deleteProperty(target, prop) {
        allowOrThrow("deletion");
        return Reflect.deleteProperty(target, prop);
      },
      setPrototypeOf(target, prototype) {
        allowOrThrow("setPrototypeOf");
        return Reflect.setPrototypeOf(target, prototype);
      },
      preventExtensions(target) {
        allowOrThrow("preventExtensions");
        return Reflect.preventExtensions(target);
      },
    });
  }

  /**
   * Apply security patches to dangerous globals.
   */
  private applyPatches(): void {
    this.patchFailures = [];
    // Resolve Headers before patching globals. On Node 20 its first access
    // in protectPatchedDescriptors would initialize undici mid-installation.
    // Workers that removed Headers during bootstrap leave it undefined.
    void globalThis.Headers;
    const blockedGlobals = getBlockedGlobals();
    const excludeTypes = new Set(this.config.excludeViolationTypes ?? []);
    const workerInfrastructureListenerMethods = new Set([
      "on",
      "once",
      "addListener",
      "prependListener",
      "prependOnceListener",
      "removeListener",
      "off",
      "emit",
      "_fatalException",
    ]);
    const permanentIntrinsicPatches: BlockedGlobal[] = [];

    for (const blocked of blockedGlobals) {
      // Skip globals that are explicitly excluded
      if (excludeTypes.has(blocked.violationType)) {
        continue;
      }
      // Embedded guests cannot access the host process object, while worker
      // bootstrap/error plumbing legitimately registers process listeners.
      if (
        blocked.target === process &&
        workerInfrastructureListenerMethods.has(blocked.prop)
      ) {
        continue;
      }
      if (blocked.strategy === "freeze") {
        permanentIntrinsicPatches.push(blocked);
        continue;
      }
      this.applyPatch(blocked);
    }

    // Protect against .constructor.constructor escape vector
    // (only if function constructors are not excluded)
    if (!excludeTypes.has("function_constructor")) {
      this.protectConstructorChain(excludeTypes);
    }

    // Protect Error.prepareStackTrace
    // (only if not excluded)
    if (!excludeTypes.has("error_prepare_stack_trace")) {
      this.protectErrorPrepareStackTrace();
    }

    // Protect Module._load and Module._resolveFilename BEFORE process.mainModule,
    // since these methods need to read process.mainModule to find the Module class.
    if (!excludeTypes.has("module_load")) {
      this.protectModuleLoad();
      this.protectAdditionalModuleSurface();
    }
    if (!excludeTypes.has("module_resolve_filename")) {
      this.protectModuleResolveFilename();
    }

    // Protect process.mainModule (may be undefined in ESM but still blockable)
    if (!excludeTypes.has("process_main_module")) {
      this.protectProcessMainModule();
    }

    // Protect process.execPath, process.argv0, and process.title (string primitives)
    if (!excludeTypes.has("process_exec_path")) {
      this.protectProcessExecPath();
      this.protectProcessArgv0();
      this.protectProcessTitle();
    }

    // Protect process.connected (boolean primitive, needs defineProperty)
    if (!excludeTypes.has("process_connected")) {
      this.protectProcessConnected();
    }

    // Block Proxy.revocable to prevent bypassing Proxy constructor blocking
    if (!excludeTypes.has("proxy")) {
      this.protectProxyRevocable();
    }

    // Zero-fill Buffer.allocUnsafe / Buffer.allocUnsafeSlow / SlowBuffer inside
    // worker contexts to prevent uninitialized host heap disclosure.
    this.protectBufferAllocUnsafe();

    // Guard lazy host globals (localStorage, sessionStorage, navigator) without
    // eagerly triggering their getters.
    this.protectLazyHostGlobals(excludeTypes);

    // Guard lazy process properties (stdin, finalization, debugPort) without
    // eagerly triggering their getters.
    this.protectLazyProcessProperties(excludeTypes);

    // Guard Node's undici global HTTP dispatcher symbol when present.
    if (!excludeTypes.has("network_global")) {
      this.protectUndiciGlobalDispatcher();
    }

    // Block deprecated V8 process-global static RegExp properties.
    if (!excludeTypes.has("regexp_static")) {
      this.protectLegacyRegExpStatics();
    }

    const criticalPaths = [
      "Function.prototype.constructor",
      "Module._load",
      "Module._resolveFilename",
    ];
    const criticalFailures = this.patchFailures.filter((path) =>
      criticalPaths.includes(path),
    );
    if (criticalFailures.length > 0) {
      this.restorePatches();
      throw new Error(
        `WorkerDefenseInDepth: critical patches failed: ${criticalFailures.join(", ")}`,
      );
    }

    // Guard patched (target, prop) descriptors against Object/Reflect
    // redefinition before Reflect is frozen below.
    this.protectPatchedDescriptors();

    // Apply worker-realm lifetime locks only after reversible critical
    // protection has succeeded, so bootstrap failure cannot leave half-active
    // loader/global proxies behind.
    for (const blocked of permanentIntrinsicPatches) {
      this.applyPatch(blocked);
    }
    this.lockWellKnownSymbols();
  }

  /**
   * Wrap Object/Reflect mutation entry points so guest code in the worker
   * cannot redefine or delete patched security descriptors (e.g.
   * Function.prototype.constructor, globalThis.Function, process.*, Module.*,
   * Error.prepareStackTrace, Proxy.revocable).
   */
  private protectPatchedDescriptors(): void {
    const protectedTargets = new Set<object>([
      ...getCoreProtectedPrototypes(),
      ...getCoreProtectedConstructors(),
    ]);
    for (const entry of this.originalDescriptors) {
      if (
        entry.target === globalThis &&
        (entry.prop === "Function" || entry.prop === "Error") &&
        typeof entry.descriptor?.value === "function"
      ) {
        protectedTargets.add(entry.descriptor.value);
      }
    }
    const protectedProperties = new Map<object, Set<PropertyKey>>();
    const addProtectedProperty = (target: object, prop: PropertyKey): void => {
      let props = protectedProperties.get(target);
      if (!props) {
        props = new Set<PropertyKey>();
        protectedProperties.set(target, props);
      }
      props.add(prop);
    };

    for (const entry of this.originalDescriptors) {
      addProtectedProperty(entry.target, entry.prop);
    }
    for (const sym of getUndiciGlobalDispatcherSymbols()) {
      addProtectedProperty(globalThis, sym);
    }
    if (typeof process !== "undefined") {
      addProtectedProperty(process, "stdout");
      addProtectedProperty(process, "stderr");
    }

    const isObjectLike = (value: unknown): value is object =>
      (typeof value === "object" || typeof value === "function") &&
      value !== null;

    const mutatesProtectedProperty = (
      prop: string,
      target: object,
      args: unknown[],
    ): boolean => {
      const props = protectedProperties.get(target);
      if (!props) return false;
      if (
        prop === "defineProperty" ||
        prop === "deleteProperty" ||
        prop === "set"
      ) {
        return props.has(args[1] as PropertyKey);
      }
      if (prop === "defineProperties") {
        const descriptors = args[1];
        return (
          isObjectLike(descriptors) &&
          Reflect.ownKeys(descriptors).some((key) => props.has(key))
        );
      }
      if (prop === "assign") {
        for (let i = 1; i < args.length; i++) {
          const source = args[i];
          if (
            isObjectLike(source) &&
            Reflect.ownKeys(source).some((key) => props.has(key))
          ) {
            return true;
          }
        }
        return false;
      }
      if (
        prop === "setPrototypeOf" ||
        prop === "freeze" ||
        prop === "seal" ||
        prop === "preventExtensions"
      ) {
        return true;
      }
      return false;
    };

    const self = this;
    const auditMode = this.config.auditMode;

    const wrapMutationMethod = (
      owner: object,
      prop: string,
      operation: string,
      recordForRestore: boolean,
    ): void => {
      const descriptor = nativeGetOwnPropertyDescriptor(owner, prop);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        typeof descriptor.value !== "function" ||
        descriptor.configurable !== true
      ) {
        return;
      }
      addProtectedProperty(owner, prop);
      const original = descriptor.value as (...args: unknown[]) => unknown;
      const guarded = function (this: unknown, ...args: unknown[]): unknown {
        const target = args[0];
        if (
          self.isActivated &&
          !self.inTrap &&
          isObjectLike(target) &&
          (protectedTargets.has(target) ||
            mutatesProtectedProperty(prop, target, args))
        ) {
          self.inTrap = true;
          try {
            const path = `${operation}.${prop}`;
            const message = `${path} is blocked for protected intrinsics in worker context`;
            const violation = self.recordViolation(
              "prototype_mutation",
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
          } finally {
            self.inTrap = false;
          }
        }
        return Reflect.apply(original, this, args);
      };
      if (recordForRestore) {
        this.originalDescriptors.push({
          target: owner,
          prop,
          descriptor,
        });
      }
      nativeDefineProperty(owner, prop, {
        ...descriptor,
        value: guarded,
        writable: false,
      });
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
      wrapMutationMethod(Object, prop, "Object", true);
    }
    for (const prop of [
      "defineProperty",
      "deleteProperty",
      "preventExtensions",
      "set",
      "setPrototypeOf",
    ]) {
      // Reflect is frozen right after this in worker realms, so these wrappers
      // cannot be restored on deactivate; they become transparent pass-throughs
      // once isActivated is cleared.
      wrapMutationMethod(Reflect, prop, "Reflect", false);
    }

    // Wrap Object.prototype.__proto__ setter so target.__proto__ = ... and
    // extracted setter calls cannot bypass Object.setPrototypeOf protection.
    const protoDescriptor = nativeGetOwnPropertyDescriptor(
      Object.prototype,
      "__proto__",
    );
    if (
      protoDescriptor?.configurable &&
      typeof protoDescriptor.set === "function"
    ) {
      const originalProtoSet = protoDescriptor.set;
      addProtectedProperty(Object.prototype, "__proto__");
      this.originalDescriptors.push({
        target: Object.prototype,
        prop: "__proto__",
        descriptor: protoDescriptor,
      });
      nativeDefineProperty(Object.prototype, "__proto__", {
        ...protoDescriptor,
        set(value: unknown) {
          if (
            self.isActivated &&
            !self.inTrap &&
            isObjectLike(this) &&
            (protectedTargets.has(this) || protectedProperties.has(this))
          ) {
            self.inTrap = true;
            try {
              const path = "Object.prototype.__proto__";
              const message = `${path} modification is blocked for protected intrinsics in worker context`;
              const violation = self.recordViolation(
                "prototype_mutation",
                path,
                message,
              );
              if (!auditMode) {
                throw new WorkerSecurityViolationError(message, violation);
              }
            } finally {
              self.inTrap = false;
            }
          }
          return Reflect.apply(originalProtoSet, this, [value]);
        },
      });
    }
  }

  /**
   * Lock well-known Symbol properties on built-in constructors/prototypes.
   */
  private lockWellKnownSymbols(): void {
    const lock = (obj: object, sym: symbol): void => {
      try {
        const desc = Object.getOwnPropertyDescriptor(obj, sym);
        if (desc?.configurable) {
          if ("value" in desc) {
            Object.defineProperty(obj, sym, {
              ...desc,
              configurable: false,
              writable: false,
            });
            return;
          }
          Object.defineProperty(obj, sym, { ...desc, configurable: false });
        }
      } catch {
        // Best-effort
      }
    };

    // biome-ignore lint/style/noRestrictedGlobals: intentional access to built-in RegExp constructor for security locking
    for (const ctor of [Array, Map, Set, RegExp, Promise]) {
      lock(ctor, Symbol.species);
    }
    for (const proto of [
      Array.prototype,
      String.prototype,
      Map.prototype,
      Set.prototype,
    ]) {
      lock(proto, Symbol.iterator);
    }
    lock(Symbol.prototype, Symbol.toPrimitive);
    lock(Date.prototype, Symbol.toPrimitive);

    // Lock RegExp Symbol methods (controls String.prototype.match/replace/search/split behavior)
    for (const sym of [
      Symbol.match,
      Symbol.matchAll,
      Symbol.replace,
      Symbol.search,
      Symbol.split,
    ]) {
      // biome-ignore lint/style/noRestrictedGlobals: intentional access to built-in RegExp prototype for security locking
      lock(RegExp.prototype, sym);
    }

    // Lock Symbol.hasInstance (controls instanceof behavior)
    lock(Function.prototype, Symbol.hasInstance);

    // Lock Symbol.unscopables (controls with-statement scoping)
    lock(Array.prototype, Symbol.unscopables);

    // Lock Symbol.toStringTag (prevents type spoofing via Object.prototype.toString)
    for (const proto of [
      Map.prototype,
      Set.prototype,
      Promise.prototype,
      ArrayBuffer.prototype,
    ]) {
      lock(proto, Symbol.toStringTag);
    }

    // These symbol descriptors are intentionally permanent within the worker
    // realm. Error.stackTraceLimit is diagnostic and remains host-managed.
  }

  /**
   * Block Proxy.revocable to prevent bypassing Proxy constructor blocking.
   *
   * Proxy.revocable internally uses the real Proxy constructor, so it bypasses
   * our blocking proxy on globalThis.Proxy. We replace it with a wrapper that
   * always blocks in worker context.
   */
  private protectProxyRevocable(): void {
    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalRevocable = this.originalProxy.revocable;
      if (typeof originalRevocable !== "function") return;

      const descriptor = Object.getOwnPropertyDescriptor(
        this.originalProxy,
        "revocable",
      );
      this.originalDescriptors.push({
        target: this.originalProxy,
        prop: "revocable",
        descriptor,
      });

      Object.defineProperty(this.originalProxy, "revocable", {
        value: function revocable(
          _target: object,
          _handler: ProxyHandler<object>,
        ) {
          const message = "Proxy.revocable is blocked in worker context";
          const violation = self.recordViolation(
            "proxy",
            "Proxy.revocable",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return originalRevocable(_target, _handler);
        },
        writable: false,
        configurable: true, // Must be configurable for restoration
      });
    } catch {
      // Could not protect Proxy.revocable
    }
  }

  /**
   * Zero-fill Buffer.allocUnsafe, Buffer.allocUnsafeSlow, and SlowBuffer in
   * worker contexts to prevent uninitialized host heap memory disclosure.
   */
  private protectBufferAllocUnsafe(): void {
    if (typeof Buffer === "undefined") return;
    const self = this;
    const auditMode = this.config.auditMode;
    const originalAlloc = Buffer.alloc.bind(Buffer);

    const wrapAlloc = (
      target: object,
      prop: string,
      unpooled: boolean,
    ): void => {
      try {
        const descriptor = nativeGetOwnPropertyDescriptor(target, prop);
        if (
          !descriptor?.configurable ||
          typeof descriptor.value !== "function"
        ) {
          return;
        }
        const original = descriptor.value as (size: number) => Buffer;
        this.originalDescriptors.push({ target, prop, descriptor });
        const safeWrapper = function (this: unknown, size: number): Buffer {
          if (self.isActivated && !auditMode) {
            return unpooled
              ? Reflect.apply(original, this, [size]).fill(0)
              : originalAlloc(size);
          }
          return Reflect.apply(original, this, [size]);
        };
        nativeDefineProperty(target, prop, {
          ...descriptor,
          value: safeWrapper,
        });
      } catch {
        // Best-effort
      }
    };

    wrapAlloc(Buffer, "allocUnsafe", false);
    wrapAlloc(Buffer, "allocUnsafeSlow", true);
    if (nodeBufferApi) {
      wrapAlloc(nodeBufferApi, "SlowBuffer", true);
    }

    // Prevent guest mutation of Buffer.poolSize while keeping reads working.
    try {
      const poolDesc = nativeGetOwnPropertyDescriptor(Buffer, "poolSize");
      if (poolDesc?.configurable && "value" in poolDesc) {
        let currentPoolSize = poolDesc.value as number;
        this.originalDescriptors.push({
          target: Buffer,
          prop: "poolSize",
          descriptor: poolDesc,
        });
        nativeDefineProperty(Buffer, "poolSize", {
          enumerable: poolDesc.enumerable,
          configurable: true,
          get() {
            return currentPoolSize;
          },
          set(value: number) {
            if (self.isActivated) {
              const path = "Buffer.poolSize";
              const message = `${path} modification is blocked in worker context`;
              const violation = self.recordViolation(
                "prototype_mutation",
                path,
                message,
              );
              if (!auditMode) {
                throw new WorkerSecurityViolationError(message, violation);
              }
            }
            currentPoolSize = value;
          },
        });
      }
    } catch {
      // Best-effort
    }
  }

  /**
   * Protect lazy host globals (localStorage, sessionStorage, navigator)
   * without eagerly triggering their getters.
   */
  private protectLazyHostGlobals(
    excludeTypes: Set<SecurityViolationType>,
  ): void {
    const self = this;
    const auditMode = this.config.auditMode;

    for (const [prop, violationType] of LAZY_HOST_GLOBAL_SPECS) {
      if (excludeTypes.has(violationType)) continue;
      try {
        const descriptor = nativeGetOwnPropertyDescriptor(globalThis, prop);
        if (!descriptor?.configurable) continue;
        this.originalDescriptors.push({
          target: globalThis,
          prop,
          descriptor,
        });
        const path = `globalThis.${prop}`;
        let currentValue = descriptor.value;
        nativeDefineProperty(globalThis, prop, {
          enumerable: descriptor.enumerable,
          configurable: true,
          get() {
            const message = `${path} access is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return descriptor.get
              ? descriptor.get.call(globalThis)
              : currentValue;
          },
          set(value: unknown) {
            const message = `${path} modification is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            if (descriptor.set) {
              descriptor.set.call(globalThis, value);
            } else {
              currentValue = value;
            }
          },
        });
      } catch {
        // Best-effort
      }
    }
  }

  /**
   * Protect lazy process properties (stdin, finalization, debugPort) without
   * eagerly invoking their getters.
   */
  private protectLazyProcessProperties(
    excludeTypes: Set<SecurityViolationType>,
  ): void {
    if (typeof process === "undefined") return;
    const self = this;
    const auditMode = this.config.auditMode;

    for (const [prop, violationType] of LAZY_PROCESS_PROPERTY_SPECS) {
      if (excludeTypes.has(violationType)) continue;
      try {
        const descriptor = nativeGetOwnPropertyDescriptor(process, prop);
        if (!descriptor?.configurable) continue;
        this.originalDescriptors.push({
          target: process,
          prop,
          descriptor,
        });
        const path = `process.${prop}`;
        let currentValue = descriptor.value;
        nativeDefineProperty(process, prop, {
          enumerable: descriptor.enumerable,
          configurable: true,
          get() {
            const message = `${path} access is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return descriptor.get ? descriptor.get.call(process) : currentValue;
          },
          set(value: unknown) {
            const message = `${path} modification is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            if (descriptor.set) {
              descriptor.set.call(process, value);
            } else {
              currentValue = value;
            }
          },
        });
      } catch {
        // Best-effort
      }
    }
  }

  /**
   * Guard Node's undici global HTTP dispatcher symbol when present on
   * globalThis in worker realms.
   */
  private protectUndiciGlobalDispatcher(): void {
    for (const sym of getUndiciGlobalDispatcherSymbols()) {
      try {
        const descriptor = nativeGetOwnPropertyDescriptor(globalThis, sym);
        if (
          !descriptor ||
          !descriptor.writable ||
          !descriptor.value ||
          typeof descriptor.value !== "object"
        ) {
          continue;
        }
        const original = descriptor.value as object;
        const label = Symbol.keyFor(sym) ?? sym.description ?? "undici";
        const proxy = this.createBlockingObjectProxy(
          original,
          `globalThis[Symbol.for('${label}')]`,
          "network_global",
        );
        nativeDefineProperty(globalThis, sym, { value: proxy });
        this.moduleAccessorResets.push(() => {
          nativeDefineProperty(globalThis, sym, { value: original });
        });
      } catch {
        // Best-effort
      }
    }
  }

  /**
   * Block deprecated V8 static RegExp properties in worker contexts.
   */
  private protectLegacyRegExpStatics(): void {
    const self = this;
    const auditMode = this.config.auditMode;
    // biome-ignore lint/style/noRestrictedGlobals: security protection intentionally targets the intrinsic
    const RegExpCtor = RegExp;

    for (const prop of LEGACY_REGEXP_STATIC_PROPS) {
      try {
        const descriptor = nativeGetOwnPropertyDescriptor(RegExpCtor, prop);
        if (!descriptor?.configurable) continue;
        this.originalDescriptors.push({
          target: RegExpCtor,
          prop,
          descriptor,
        });
        const path = `RegExp.${prop}`;
        nativeDefineProperty(RegExpCtor, prop, {
          enumerable: descriptor.enumerable,
          configurable: true,
          get() {
            const message = `${path} access is blocked in worker context`;
            const violation = self.recordViolation(
              "regexp_static",
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return descriptor.get
              ? descriptor.get.call(RegExpCtor)
              : descriptor.value;
          },
          set(value: unknown) {
            const message = `${path} modification is blocked in worker context`;
            const violation = self.recordViolation(
              "regexp_static",
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            if (descriptor.set) {
              descriptor.set.call(RegExpCtor, value);
            }
          },
        });
      } catch {
        // Best-effort
      }
    }
  }

  /**
   * Protect against .constructor.constructor escape vector.
   * @param excludeTypes - Set of violation types to skip
   */
  private protectConstructorChain(
    excludeTypes: Set<SecurityViolationType>,
  ): void {
    // Capture all constructors BEFORE patching to avoid triggering our own patches
    let AsyncFunction: (new (...args: unknown[]) => unknown) | null = null;
    let GeneratorFunction: (new (...args: unknown[]) => unknown) | null = null;
    let AsyncGeneratorFunction: (new (...args: unknown[]) => unknown) | null =
      null;

    try {
      AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    } catch {
      // Not available
    }

    try {
      GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
    } catch {
      // Not available
    }

    try {
      AsyncGeneratorFunction = Object.getPrototypeOf(
        async function* () {},
      ).constructor;
    } catch {
      // Not available
    }

    // Now apply patches (order doesn't matter since we already captured constructors)
    // Always patch Function.prototype.constructor (base case)
    this.patchPrototypeConstructor(
      Function.prototype,
      "Function.prototype.constructor",
      "function_constructor",
    );

    // AsyncFunction (skip if async_function_constructor is excluded)
    if (
      !excludeTypes.has("async_function_constructor") &&
      AsyncFunction &&
      AsyncFunction !== Function
    ) {
      this.patchPrototypeConstructor(
        (AsyncFunction as { prototype: object }).prototype,
        "AsyncFunction.prototype.constructor",
        "async_function_constructor",
      );
    }

    // GeneratorFunction (skip if generator_function_constructor is excluded)
    if (
      !excludeTypes.has("generator_function_constructor") &&
      GeneratorFunction &&
      GeneratorFunction !== Function
    ) {
      this.patchPrototypeConstructor(
        (GeneratorFunction as { prototype: object }).prototype,
        "GeneratorFunction.prototype.constructor",
        "generator_function_constructor",
      );
    }

    // AsyncGeneratorFunction (skip if async_generator_function_constructor is excluded)
    if (
      !excludeTypes.has("async_generator_function_constructor") &&
      AsyncGeneratorFunction &&
      AsyncGeneratorFunction !== Function &&
      AsyncGeneratorFunction !== AsyncFunction
    ) {
      this.patchPrototypeConstructor(
        (AsyncGeneratorFunction as { prototype: object }).prototype,
        "AsyncGeneratorFunction.prototype.constructor",
        "async_generator_function_constructor",
      );
    }
  }

  /**
   * Protect Error.prepareStackTrace from being set.
   */
  private protectErrorPrepareStackTrace(): void {
    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        Error,
        "prepareStackTrace",
      );
      this.originalDescriptors.push({
        target: Error,
        prop: "prepareStackTrace",
        descriptor: originalDescriptor,
      });

      let currentValue = originalDescriptor?.value;

      Object.defineProperty(Error, "prepareStackTrace", {
        get() {
          return currentValue;
        },
        set(value) {
          const message =
            "Error.prepareStackTrace modification is blocked in worker context";
          const violation = self.recordViolation(
            "error_prepare_stack_trace",
            "Error.prepareStackTrace",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          currentValue = value;
        },
        configurable: true,
      });

      const errorGlobalDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        "Error",
      );
      if (
        errorGlobalDescriptor?.configurable &&
        typeof errorGlobalDescriptor.value === "function"
      ) {
        const OriginalError = errorGlobalDescriptor.value as ErrorConstructor;
        this.originalDescriptors.push({
          target: globalThis,
          prop: "Error",
          descriptor: errorGlobalDescriptor,
        });
        // @banned-pattern-ignore: intentional Proxy usage for reversible security blocking
        const errorProxy = new this.originalProxy(OriginalError, {
          deleteProperty(target, prop) {
            if (prop === "prepareStackTrace") {
              const message =
                "Error.prepareStackTrace deletion is blocked in worker context";
              const violation = self.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                message,
              );
              if (!auditMode) {
                throw new WorkerSecurityViolationError(message, violation);
              }
            }
            return Reflect.deleteProperty(target, prop);
          },
          defineProperty(target, prop, descriptor) {
            if (prop === "prepareStackTrace") {
              const message =
                "Error.prepareStackTrace modification is blocked in worker context";
              const violation = self.recordViolation(
                "error_prepare_stack_trace",
                "Error.prepareStackTrace",
                message,
              );
              if (!auditMode) {
                throw new WorkerSecurityViolationError(message, violation);
              }
            }
            return Reflect.defineProperty(target, prop, descriptor);
          },
          setPrototypeOf(target, proto) {
            const message = "Error setPrototypeOf is blocked in worker context";
            const violation = self.recordViolation(
              "prototype_mutation",
              "Error",
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return Reflect.setPrototypeOf(target, proto);
          },
        });
        Object.defineProperty(globalThis, "Error", {
          ...errorGlobalDescriptor,
          value: errorProxy,
        });
      }
    } catch {
      // Could not protect Error.prepareStackTrace
    }
  }

  /**
   * Patch a prototype's constructor property.
   *
   * Returns a proxy that allows reading properties (like .name) but blocks
   * calling the constructor as a function (which would allow code execution).
   */
  private patchPrototypeConstructor(
    prototype: object,
    path: string,
    violationType: SecurityViolationType,
  ): void {
    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        prototype,
        "constructor",
      );
      this.originalDescriptors.push({
        target: prototype,
        prop: "constructor",
        descriptor: originalDescriptor,
      });

      const originalValue = originalDescriptor?.value;

      // Create a proxy that allows property reads but blocks invocation
      // This allows obj.constructor.name (needed by Pyodide) but blocks
      // obj.constructor("malicious code") which would create new functions
      // @banned-pattern-ignore: intentional Proxy usage for security blocking
      const constructorProxy =
        originalValue && typeof originalValue === "function"
          ? new this.originalProxy(originalValue, {
              apply(_target, _thisArg, _args) {
                const message = `${path} invocation is blocked in worker context`;
                const violation = self.recordViolation(
                  violationType,
                  path,
                  message,
                );

                if (!auditMode) {
                  throw new WorkerSecurityViolationError(message, violation);
                }
                // In audit mode, still block execution but log
                return undefined;
              },
              construct(_target, _args, _newTarget) {
                const message = `${path} construction is blocked in worker context`;
                const violation = self.recordViolation(
                  violationType,
                  path,
                  message,
                );

                if (!auditMode) {
                  throw new WorkerSecurityViolationError(message, violation);
                }
                // In audit mode, still block but log
                return {};
              },
              // Allow all property access (like .name, .prototype, etc.)
              get(target, prop, receiver) {
                return Reflect.get(target, prop, receiver);
              },
              getPrototypeOf(target) {
                return Reflect.getPrototypeOf(target);
              },
              has(target, prop) {
                return Reflect.has(target, prop);
              },
              ownKeys(target) {
                return Reflect.ownKeys(target);
              },
              getOwnPropertyDescriptor(target, prop) {
                return Reflect.getOwnPropertyDescriptor(target, prop);
              },
            })
          : originalValue;

      Object.defineProperty(prototype, "constructor", {
        get() {
          // Return the proxy that allows reads but blocks invocation
          return constructorProxy;
        },
        set(value) {
          const message = `${path} modification is blocked in worker context`;
          const violation = self.recordViolation(violationType, path, message);

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          Object.defineProperty(this, "constructor", {
            value,
            writable: true,
            configurable: true,
          });
        },
        configurable: true,
      });
    } catch {
      this.patchFailures.push(path);
    }
  }

  /**
   * Protect process.mainModule from being accessed or set.
   *
   * The attack vector is:
   * ```
   * process.mainModule.require('child_process').execSync('whoami')
   * process.mainModule.constructor._load('vm')
   * ```
   *
   * process.mainModule may be undefined in ESM contexts but could exist in
   * CommonJS workers. We block both reading and setting.
   */
  private protectProcessMainModule(): void {
    if (typeof process === "undefined") return;

    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process,
        "mainModule",
      );
      this.originalDescriptors.push({
        target: process,
        prop: "mainModule",
        descriptor: originalDescriptor,
      });

      // Only protect if mainModule exists (CJS contexts).
      // In ESM/workers, mainModule is undefined and Node.js internals
      // (createRequire) access this property during module loading -
      // blocking it would crash the worker silently.
      const currentValue = originalDescriptor?.value;
      if (currentValue !== undefined) {
        Object.defineProperty(process, "mainModule", {
          get() {
            const message =
              "process.mainModule access is blocked in worker context";
            const violation = self.recordViolation(
              "process_main_module",
              "process.mainModule",
              message,
            );

            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return currentValue;
          },
          set(value) {
            const message =
              "process.mainModule modification is blocked in worker context";
            const violation = self.recordViolation(
              "process_main_module",
              "process.mainModule",
              message,
            );

            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            Object.defineProperty(process, "mainModule", {
              value,
              writable: true,
              configurable: true,
            });
          },
          configurable: true,
        });
      }
    } catch {
      // Could not protect process.mainModule
    }
  }

  /**
   * Protect process.execPath from being read or set in worker context.
   *
   * process.execPath is a string primitive (not an object), so it cannot be
   * proxied via the normal blocked globals mechanism. We use Object.defineProperty
   * with getter/setter (same pattern as protectProcessMainModule).
   */
  private protectProcessExecPath(): void {
    if (typeof process === "undefined") return;

    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process,
        "execPath",
      );
      this.originalDescriptors.push({
        target: process,
        prop: "execPath",
        descriptor: originalDescriptor,
      });

      const currentValue = originalDescriptor?.value ?? process.execPath;

      Object.defineProperty(process, "execPath", {
        get() {
          const message =
            "process.execPath access is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.execPath",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return currentValue;
        },
        set(value) {
          const message =
            "process.execPath modification is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.execPath",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          Object.defineProperty(process, "execPath", {
            value,
            writable: true,
            configurable: true,
          });
        },
        configurable: true,
      });
    } catch {
      // Could not protect process.execPath
    }
  }

  /**
   * Protect process.argv0 from being read or set in worker context when configurable.
   */
  private protectProcessArgv0(): void {
    if (typeof process === "undefined") return;

    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        process,
        "argv0",
      );
      if (!originalDescriptor?.configurable) return;
      this.originalDescriptors.push({
        target: process,
        prop: "argv0",
        descriptor: originalDescriptor,
      });

      const currentValue = originalDescriptor.value ?? process.argv0;

      nativeDefineProperty(process, "argv0", {
        get() {
          const message = "process.argv0 access is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.argv0",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return currentValue;
        },
        set(value) {
          const message =
            "process.argv0 modification is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.argv0",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          nativeDefineProperty(process, "argv0", {
            value,
            writable: true,
            configurable: true,
          });
        },
        configurable: true,
      });
    } catch {
      // Could not protect process.argv0
    }
  }

  /**
   * Protect process.title from being read or modified in worker context.
   */
  private protectProcessTitle(): void {
    if (typeof process === "undefined") return;

    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = nativeGetOwnPropertyDescriptor(
        process,
        "title",
      );
      if (!originalDescriptor?.configurable) return;
      this.originalDescriptors.push({
        target: process,
        prop: "title",
        descriptor: originalDescriptor,
      });

      let currentValue = originalDescriptor.value ?? process.title;

      nativeDefineProperty(process, "title", {
        get() {
          const message = "process.title access is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.title",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return currentValue;
        },
        set(value) {
          const message =
            "process.title modification is blocked in worker context";
          const violation = self.recordViolation(
            "process_exec_path",
            "process.title",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          currentValue = value;
        },
        configurable: true,
      });
    } catch {
      // Could not protect process.title
    }
  }

  /**
   * Protect process.connected from being read or set in worker context.
   *
   * process.connected is a boolean primitive (not an object), so it cannot be
   * proxied via the normal blocked globals mechanism. We use Object.defineProperty
   * with getter/setter (same pattern as protectProcessExecPath).
   *
   * Only protects if process.connected exists (IPC contexts).
   */
  private protectProcessConnected(): void {
    if (typeof process === "undefined") return;
    // Only protect if connected exists (IPC context)
    if (process.connected === undefined) return;

    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process,
        "connected",
      );
      this.originalDescriptors.push({
        target: process,
        prop: "connected",
        descriptor: originalDescriptor,
      });

      const currentValue = originalDescriptor?.value ?? process.connected;

      Object.defineProperty(process, "connected", {
        get() {
          const message =
            "process.connected access is blocked in worker context";
          const violation = self.recordViolation(
            "process_connected",
            "process.connected",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          return currentValue;
        },
        set(value) {
          const message =
            "process.connected modification is blocked in worker context";
          const violation = self.recordViolation(
            "process_connected",
            "process.connected",
            message,
          );

          if (!auditMode) {
            throw new WorkerSecurityViolationError(message, violation);
          }
          Object.defineProperty(process, "connected", {
            value,
            writable: true,
            configurable: true,
          });
        },
        configurable: true,
      });
    } catch {
      // Could not protect process.connected
    }
  }

  /**
   * Protect Module._load from being called.
   *
   * The attack vector is:
   * ```
   * module.constructor._load('child_process')
   * require.main.constructor._load('vm')
   * ```
   *
   * We access the Module class and replace _load with a blocking proxy.
   */
  private protectModuleLoad(): void {
    this.protectModuleMethod("_load", "module_load");
  }

  /**
   * Protect Module._resolveFilename from being called in worker context.
   *
   * Module._resolveFilename is called for both require() and import() resolution.
   * Blocking it catches file-based import() specifiers.
   *
   * data: and blob: URLs are handled by ESM loader hooks registered
   * in the main thread (DefenseInDepthBox.protectDynamicImport).
   */
  private protectModuleResolveFilename(): void {
    this.protectModuleMethod("_resolveFilename", "module_resolve_filename");
  }

  /**
   * Protect additional Module loader/cache/hook APIs on node:module's Module class.
   */
  private protectAdditionalModuleSurface(): void {
    if (!nodeModuleClass) return;
    const ModuleClass = nodeModuleClass;

    const isBunRuntime =
      typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

    for (const prop of ADDITIONAL_MODULE_SURFACE_PROPS) {
      try {
        // Bun's internal CJS loader reads Module._cache directly from native
        // code; wrapping it in a throwing Proxy causes a JSC SIGTRAP.
        if (isBunRuntime && prop === "_cache") continue;
        const descriptor = nativeGetOwnPropertyDescriptor(ModuleClass, prop);
        if (!descriptor?.configurable || !("value" in descriptor)) continue;
        const original = ModuleClass[prop];
        if (original === undefined || original === null) continue;
        if (typeof original !== "function" && typeof original !== "object") {
          continue;
        }
        const path = `Module.${prop}`;
        const proxy =
          typeof original === "function"
            ? this.createBlockingProxy(
                original as (...args: unknown[]) => unknown,
                path,
                "module_load",
              )
            : this.createBlockingObjectProxy(
                original as object,
                path,
                "module_load",
              );
        this.originalDescriptors.push({
          target: ModuleClass,
          prop,
          descriptor,
        });
        nativeDefineProperty(ModuleClass, prop, {
          value: proxy,
          writable: true,
          enumerable: descriptor.enumerable ?? true,
          configurable: true,
        });
      } catch {
        // Best-effort for optional/runtime-specific Module properties
      }
    }
  }

  private protectModuleMethod(
    prop: "_load" | "_resolveFilename",
    violationType: "module_load" | "module_resolve_filename",
  ): void {
    const path = `Module.${prop}`;
    const self = this;
    const auditMode = this.config.auditMode;

    try {
      const ModuleClass = nodeModuleClass;
      const original = ModuleClass?.[prop];
      if (!ModuleClass || typeof original !== "function") {
        throw new Error("node:module Module class or method is unavailable");
      }
      const descriptor = Object.getOwnPropertyDescriptor(ModuleClass, prop);
      if (!descriptor) throw new Error("method descriptor is unavailable");
      if (descriptor.configurable === false && descriptor.writable === false) {
        throw new Error("method is non-configurable and non-writable");
      }

      const wrap = (fn: (...args: unknown[]) => unknown) =>
        // @banned-pattern-ignore: intentional Proxy usage for security blocking
        new self.originalProxy(fn, {
          apply(target, thisArg, args) {
            // All worker runtime dependencies must be loaded before activation.
            // There is intentionally no stack/source/function-name allowlist:
            // those diagnostics are guest-influenceable and ordinary require()
            // reaches this method through the same loader frames as bootstrap.
            const message = `${path} is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
      const proxy = wrap(original as (...args: unknown[]) => unknown);

      this.originalDescriptors.push({
        target: ModuleClass,
        prop,
        descriptor,
      });

      if ("value" in descriptor) {
        Object.defineProperty(ModuleClass, prop, {
          ...descriptor,
          value: proxy,
        });

        const installed = Object.getOwnPropertyDescriptor(ModuleClass, prop);
        if (ModuleClass[prop] !== proxy || installed?.value !== proxy) {
          throw new Error("installed patch failed verification");
        }
      } else {
        // Bun's loader reads a native override slot. Install through the
        // original setter so both native dispatch and JS reads are protected.
        const originalGet = descriptor.get;
        const originalSet = descriptor.set;
        if (typeof originalSet !== "function") {
          throw new Error(
            "accessor has no setter to install protection through",
          );
        }

        // Register rollback before calling host code, which may mutate then throw.
        this.moduleAccessorResets.push(() => {
          originalSet.call(ModuleClass, original);
        });

        const guardedDescriptor: PropertyDescriptor = {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          get: originalGet,
          set: (next: unknown) => {
            // Setting must be gated exactly like calling the method is:
            // otherwise worker code could swap out the protected
            // function via the host's setter instead of calling it.
            const message = `${path} modification is blocked in worker context`;
            const violation = self.recordViolation(
              violationType,
              path,
              message,
            );
            if (!auditMode) {
              throw new WorkerSecurityViolationError(message, violation);
            }
            const wrapped =
              typeof next === "function"
                ? wrap(next as (...args: unknown[]) => unknown)
                : next;
            const previous = originalGet?.call(ModuleClass);
            try {
              install(wrapped);
            } catch (error) {
              // A failed write must not leave a partially changed native slot.
              install(previous);
              throw error;
            }
          },
        };
        const install = (value: unknown) => {
          try {
            originalSet.call(ModuleClass, value);
          } finally {
            // Host setters may redefine the property, even before throwing.
            // Reinstate the write gate before returning control to the caller.
            Object.defineProperty(ModuleClass, prop, guardedDescriptor);
          }
          const installed = Object.getOwnPropertyDescriptor(ModuleClass, prop);
          if (
            installed?.get !== guardedDescriptor.get ||
            installed?.set !== guardedDescriptor.set ||
            originalGet?.call(ModuleClass) !== value ||
            ModuleClass[prop] !== value
          ) {
            throw new Error("installed patch failed accessor verification");
          }
        };
        install(proxy);
      }
    } catch {
      this.patchFailures.push(path);
    }
  }

  /**
   * Apply a single patch to a blocked global.
   */
  private applyPatch(blocked: BlockedGlobal): void {
    const { target, prop, violationType, strategy } = blocked;

    try {
      const original = (target as Record<string, unknown>)[prop];
      if (original === undefined) {
        return;
      }

      const descriptor = Object.getOwnPropertyDescriptor(target, prop);
      this.originalDescriptors.push({ target, prop, descriptor });

      if (strategy === "freeze") {
        if (typeof original === "object" && original !== null) {
          Object.freeze(original);
          const path = this.getPathForTarget(target, prop);
          const proxy = this.createReadonlyObjectProxy(
            original,
            path,
            violationType,
          );
          Object.defineProperty(target, prop, {
            ...descriptor,
            value: proxy,
          });
        }
      } else {
        const path = this.getPathForTarget(target, prop);
        // @banned-pattern-ignore: intentional check for function type in security code
        const proxy =
          typeof original === "function"
            ? this.createBlockingProxy(
                original as (...args: unknown[]) => unknown,
                path,
                violationType,
              )
            : this.createBlockingObjectProxy(
                original as object,
                path,
                violationType,
                blocked.allowedKeys,
              );

        Object.defineProperty(target, prop, {
          value: proxy,
          writable: true,
          configurable: true,
        });
      }
    } catch {
      // Could not patch
    }
  }

  /**
   * Restore all original values.
   */
  private restorePatches(): void {
    for (let i = this.moduleAccessorResets.length - 1; i >= 0; i--) {
      try {
        this.moduleAccessorResets[i]();
      } catch {
        // Could not reset the module accessor override slot
      }
    }
    this.moduleAccessorResets = [];

    for (let i = this.originalDescriptors.length - 1; i >= 0; i--) {
      const { target, prop, descriptor } = this.originalDescriptors[i];

      try {
        if (descriptor) {
          nativeDefineProperty(target, prop, descriptor);
        } else {
          delete (target as Record<string, unknown>)[prop];
        }
      } catch {
        // Could not restore
      }
    }

    this.originalDescriptors = [];
  }
}
