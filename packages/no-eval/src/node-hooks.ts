/**
 * Node.js-only runtime hooks for:
 * - Blocking dynamic ESM `import("data:...")` and `import("blob:...")` (`blockDataImports`)
 * - Gating dangerous Node.js built-in modules (`blockBuiltins`) across ESM,
 *   CJS, `process.getBuiltinModule`, `worker_threads.Worker({ eval: true })`,
 *   and native addons (`process.dlopen`).
 *
 * Replaced with `node-hooks.browser.ts` in browser builds via esbuild alias.
 */

import * as nodeModule from "node:module";
import {
  extractImporterInfo,
  isAllowedByBuiltinPackage,
  normalizeRuntimeBuiltinSpecifier,
  type ResolvedBuiltinsConfig,
} from "./builtins-config.js";
import { captureAuthenticCallerLocations } from "./callers.js";
import {
  createNullProtoDataDescriptor,
  createNullProtoProxyHandler,
  defineIndexProperty,
  EMPTY_ARGS,
  isObjectLike,
  NativeArray,
  nativeDefineProperty,
  nativeGetOwnPropertyDescriptor,
  nativeGetPrototypeOf,
  nativeObjectCreate,
  nativeProxy,
  nativeReflectApply,
  nativeReflectConstruct,
  nativeReflectGet,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeStringToLowerCase,
  nativeStringTrim,
  readOwnValue,
  type StackBoundaryFn,
  safeSetHas,
} from "./primordials.js";
import {
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";

interface RegisterHooksResolveContext {
  readonly parentURL?: string;
}

interface RegisterHooksResolveResult {
  readonly url?: string;
}

type RegisterHooksResolveFn = (
  specifier: string,
  context: RegisterHooksResolveContext,
  nextResolve: (
    specifier: string,
    context?: RegisterHooksResolveContext,
  ) => RegisterHooksResolveResult,
) => RegisterHooksResolveResult;

type RegisterHooksFn = (hooks: { resolve?: RegisterHooksResolveFn }) => unknown;

type ModuleLoadFn = (
  request: unknown,
  parent: unknown,
  isMain: unknown,
) => unknown;

type GetBuiltinModuleFn = (id: unknown) => unknown;
type DlopenFn = (...args: unknown[]) => unknown;

// Capture Node process & module intrinsics ONCE at module load.
const nativeProcess:
  | (object & {
      getBuiltinModule?: GetBuiltinModuleFn;
      dlopen?: DlopenFn;
    })
  | undefined =
  typeof process !== "undefined" && isObjectLike(process)
    ? (process as unknown as object & {
        getBuiltinModule?: GetBuiltinModuleFn;
        dlopen?: DlopenFn;
      })
    : undefined;

const nativeGetBuiltinModule: GetBuiltinModuleFn | undefined =
  nativeProcess && typeof nativeProcess.getBuiltinModule === "function"
    ? nativeProcess.getBuiltinModule
    : undefined;

const nativeDlopen: DlopenFn | undefined =
  nativeProcess && typeof nativeProcess.dlopen === "function"
    ? nativeProcess.dlopen
    : undefined;

interface RawNodeModuleShape {
  readonly default?: RawNodeModuleShape;
  readonly registerHooks?: RegisterHooksFn;
  readonly syncBuiltinESMExports?: () => void;
  readonly Module?: { _load?: ModuleLoadFn };
  readonly _load?: ModuleLoadFn;
}

const rawModuleNs = nodeModule as unknown as RawNodeModuleShape;

// Under webpack ESM->CJS interop (`__webpack_require__.t(require("node:module"), 2)`),
// `require("node:module")` is a function (`Module`), so static properties like
// `registerHooks` live on `.default` rather than the fake namespace object.
const resolvedModuleNs: RawNodeModuleShape = (() => {
  if (
    typeof rawModuleNs.registerHooks === "function" ||
    isObjectLike(rawModuleNs.Module)
  ) {
    return rawModuleNs;
  }
  if (isObjectLike(rawModuleNs.default)) {
    return rawModuleNs.default;
  }
  if (nativeGetBuiltinModule && nativeProcess) {
    try {
      const viaBuiltin = nativeReflectApply(
        nativeGetBuiltinModule,
        nativeProcess,
        ["node:module"],
      );
      if (isObjectLike(viaBuiltin)) {
        return viaBuiltin as RawNodeModuleShape;
      }
    } catch {
      // Fall back to rawModuleNs
    }
  }
  return rawModuleNs;
})();

const nativeRegisterHooks: RegisterHooksFn | undefined =
  typeof resolvedModuleNs.registerHooks === "function"
    ? resolvedModuleNs.registerHooks
    : undefined;

const nativeSyncBuiltinESMExports: (() => void) | undefined =
  typeof resolvedModuleNs.syncBuiltinESMExports === "function"
    ? resolvedModuleNs.syncBuiltinESMExports
    : undefined;

const nativeModuleClass: ({ _load?: ModuleLoadFn } & object) | undefined =
  isObjectLike(resolvedModuleNs.Module)
    ? resolvedModuleNs.Module
    : typeof resolvedModuleNs._load === "function"
      ? (resolvedModuleNs as unknown as { _load?: ModuleLoadFn } & object)
      : undefined;

const nativeModuleLoad: ModuleLoadFn | undefined =
  nativeModuleClass && typeof nativeModuleClass._load === "function"
    ? nativeModuleClass._load
    : undefined;

export interface InstallNodeHooksContext {
  readonly blockDataImports: boolean;
  readonly builtins: ResolvedBuiltinsConfig;
  readonly excludeViolationTypes: ReadonlySet<NoEvalViolationType>;
  readonly shouldBlock: (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ) => boolean;
  readonly shouldAudit: (
    type: NoEvalViolationType,
    boundaryFn?: StackBoundaryFn,
    explicitCallerLocation?: string,
  ) => boolean;
  readonly recordViolation: (
    type: NoEvalViolationType,
    path: string,
    message: string,
    meta?: {
      readonly boundaryFn?: StackBoundaryFn;
      readonly callerOverride?: string;
      readonly mode?: "block" | "audit";
    },
  ) => NoEvalViolation;
  readonly recordFailure: (path: string) => void;
  readonly createBlockingFunctionProxy: <
    T extends (...args: unknown[]) => unknown,
  >(
    targetFn: T,
    path: string,
    type: NoEvalViolationType,
    prototypeOverride?: object,
  ) => T;
  readonly installGuardedAccessor: (
    target: object,
    prop: PropertyKey,
    proxyValue: unknown,
    path: string,
    allowSubclassReceiver?: boolean,
  ) => boolean;
  readonly patchPrototypeConstructor: (
    prototype: object,
    proxyValue: unknown,
    path: string,
  ) => boolean;
}

function detectDataOrBlobScheme(raw: string): "data:" | "blob:" | undefined {
  const trimmed = nativeReflectApply(nativeStringTrim, raw, EMPTY_ARGS);
  if (trimmed.length < 5) {
    return undefined;
  }
  const prefix = nativeReflectApply(
    nativeStringToLowerCase,
    nativeReflectApply(nativeStringSlice, trimmed, [0, 5]),
    EMPTY_ARGS,
  );
  if (prefix === "data:") return "data:";
  if (prefix === "blob:") return "blob:";
  return undefined;
}

function findPropertyDescriptor(
  obj: object,
  prop: PropertyKey,
): PropertyDescriptor | undefined {
  let cursor: object | null = obj;
  while (cursor !== null) {
    const desc = nativeGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return desc;
    }
    cursor = nativeGetPrototypeOf(cursor);
  }
  return undefined;
}

function loadWorkerThreadsBypassingHooks(): object | undefined {
  if (nativeGetBuiltinModule && nativeProcess) {
    try {
      const mod = nativeReflectApply(nativeGetBuiltinModule, nativeProcess, [
        "node:worker_threads",
      ]);
      if (isObjectLike(mod)) {
        return mod;
      }
    } catch {
      // Fall through to Module._load
    }
  }
  if (nativeModuleLoad && nativeModuleClass) {
    try {
      const mod = nativeReflectApply(nativeModuleLoad, nativeModuleClass, [
        "worker_threads",
        null,
        false,
      ]);
      if (isObjectLike(mod)) {
        return mod;
      }
    } catch {
      // Best-effort lookup
    }
  }
  return undefined;
}

export function installNodeHooks(ctx: InstallNodeHooksContext): void {
  const checkDataImports =
    ctx.blockDataImports &&
    !safeSetHas(ctx.excludeViolationTypes, "data_import");
  const checkBuiltins =
    ctx.builtins.enabled &&
    ctx.builtins.moduleList.length > 0 &&
    !safeSetHas(ctx.excludeViolationTypes, "builtin_module");
  const checkWorkerEval =
    ctx.builtins.enabled &&
    ctx.builtins.blockWorkerEval &&
    !safeSetHas(ctx.excludeViolationTypes, "builtin_module");
  const checkNativeAddons =
    ctx.builtins.enabled &&
    ctx.builtins.blockNativeAddons &&
    !safeSetHas(ctx.excludeViolationTypes, "native_addon");

  const enforceDataImport = (
    scheme: "data:" | "blob:",
    importerCaller: string | undefined,
  ): void => {
    const path = `import(${scheme})`;
    if (ctx.shouldBlock("data_import", undefined, importerCaller)) {
      const message = `${path} is blocked by no-eval`;
      const violation = ctx.recordViolation("data_import", path, message, {
        callerOverride: importerCaller,
        mode: "block",
      });
      throw new NoEvalViolationError(message, violation);
    }
    if (ctx.shouldAudit("data_import", undefined, importerCaller)) {
      ctx.recordViolation("data_import", path, `${path} called (audit mode)`, {
        callerOverride: importerCaller,
        mode: "audit",
      });
    }
  };

  const enforceBuiltinModule = (
    normalizedBuiltin: string,
    importerPath: string | undefined,
    packageName: string | undefined,
    path: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    if (
      isAllowedByBuiltinPackage(
        ctx.builtins.allowPackages,
        importerPath,
        packageName,
        normalizedBuiltin,
      )
    ) {
      return;
    }
    if (ctx.shouldBlock("builtin_module", boundaryFn, importerPath)) {
      const message = `${path} is blocked by no-eval`;
      const violation = ctx.recordViolation("builtin_module", path, message, {
        boundaryFn,
        callerOverride: importerPath,
        mode: "block",
      });
      throw new NoEvalViolationError(message, violation);
    }
    if (ctx.shouldAudit("builtin_module", boundaryFn, importerPath)) {
      ctx.recordViolation(
        "builtin_module",
        path,
        `${path} called (audit mode)`,
        {
          boundaryFn,
          callerOverride: importerPath,
          mode: "audit",
        },
      );
    }
  };

  // 1. Synchronous module.registerHooks({ resolve }) (Node >= 22.15 / 24)
  if (checkDataImports || checkBuiltins) {
    if (nativeRegisterHooks !== undefined) {
      const resolveHook: RegisterHooksResolveFn = function noEvalResolveHook(
        specifier,
        context,
        nextResolve,
      ) {
        let importerResolved = false;
        let importerPath: string | undefined;
        let packageName: string | undefined;
        const getImporter = (): {
          readonly importerPath: string | undefined;
          readonly packageName: string | undefined;
        } => {
          if (!importerResolved) {
            importerResolved = true;
            const rawParentUrl = isObjectLike(context)
              ? readOwnValue(context, "parentURL")
              : undefined;
            const info = extractImporterInfo(
              typeof rawParentUrl === "string" ? rawParentUrl : undefined,
            );
            importerPath = info.importerPath;
            packageName = info.packageName;
          }
          return { importerPath, packageName };
        };

        let checkedData = false;
        let checkedBuiltin: string | undefined;

        if (checkDataImports && typeof specifier === "string") {
          const scheme = detectDataOrBlobScheme(specifier);
          if (scheme !== undefined) {
            checkedData = true;
            const info = getImporter();
            enforceDataImport(scheme, info.importerPath);
          }
        }

        if (checkBuiltins && typeof specifier === "string") {
          const normalized = normalizeRuntimeBuiltinSpecifier(specifier);
          if (safeSetHas(ctx.builtins.modules, normalized)) {
            checkedBuiltin = normalized;
            const info = getImporter();
            enforceBuiltinModule(
              normalized,
              info.importerPath,
              info.packageName,
              `node:${normalized}`,
            );
          }
        }

        const res = nextResolve(specifier, context);

        if (isObjectLike(res)) {
          const resolvedUrl = readOwnValue(res, "url");
          if (typeof resolvedUrl === "string") {
            if (checkDataImports && !checkedData) {
              const scheme = detectDataOrBlobScheme(resolvedUrl);
              if (scheme !== undefined) {
                const info = getImporter();
                enforceDataImport(scheme, info.importerPath);
              }
            }
            if (
              checkBuiltins &&
              nativeReflectApply(nativeStringStartsWith, resolvedUrl, ["node:"])
            ) {
              const normalized = normalizeRuntimeBuiltinSpecifier(resolvedUrl);
              if (
                normalized !== checkedBuiltin &&
                safeSetHas(ctx.builtins.modules, normalized)
              ) {
                const info = getImporter();
                enforceBuiltinModule(
                  normalized,
                  info.importerPath,
                  info.packageName,
                  `node:${normalized}`,
                );
              }
            }
          }
        }

        return res;
      };

      const hooksObj = nativeObjectCreate(null) as {
        resolve?: RegisterHooksResolveFn;
      };
      nativeDefineProperty(
        hooksObj,
        "resolve",
        createNullProtoDataDescriptor(resolveHook, false, true, false),
      );
      try {
        nativeRegisterHooks(hooksObj);
      } catch {
        if (checkDataImports) {
          ctx.recordFailure("module.registerHooks(data_import)");
        }
        if (checkBuiltins) {
          ctx.recordFailure("module.registerHooks(builtin_module)");
        }
      }
    } else {
      // Node < 22.15 (e.g. Node 20) or runtimes without module.registerHooks:
      if (checkDataImports) {
        ctx.recordFailure("module.registerHooks(data_import)");
      }
      if (checkBuiltins) {
        ctx.recordFailure("module.registerHooks(builtin_module)");
        if (nativeModuleClass && nativeModuleLoad) {
          const origLoad = nativeModuleLoad;
          const moduleLoadGuard: ModuleLoadFn = function noEvalModuleLoadGuard(
            this: unknown,
            request: unknown,
            parent: unknown,
            isMain: unknown,
          ): unknown {
            if (typeof request === "string") {
              const normalized = normalizeRuntimeBuiltinSpecifier(request);
              if (safeSetHas(ctx.builtins.modules, normalized)) {
                const parentFilename = isObjectLike(parent)
                  ? readOwnValue(parent, "filename")
                  : undefined;
                let info = extractImporterInfo(
                  typeof parentFilename === "string"
                    ? parentFilename
                    : undefined,
                );
                if (info.importerPath === undefined) {
                  const locs = captureAuthenticCallerLocations(
                    moduleLoadGuard as StackBoundaryFn,
                  );
                  info = extractImporterInfo(
                    locs.length > 0 ? locs[0] : undefined,
                  );
                }
                enforceBuiltinModule(
                  normalized,
                  info.importerPath,
                  info.packageName,
                  `node:${normalized}`,
                  moduleLoadGuard as StackBoundaryFn,
                );
              }
            }
            return nativeReflectApply(origLoad, this, [
              request,
              parent,
              isMain,
            ]);
          };
          ctx.installGuardedAccessor(
            nativeModuleClass,
            "_load",
            moduleLoadGuard,
            "Module._load",
          );
        }
      }
    }
  }

  // 2. process.getBuiltinModule guard
  if (checkBuiltins && nativeProcess && nativeGetBuiltinModule) {
    const origGetBuiltin = nativeGetBuiltinModule;
    const getBuiltinGuard: GetBuiltinModuleFn =
      function noEvalGetBuiltinModuleGuard(
        this: unknown,
        id: unknown,
      ): unknown {
        if (typeof id === "string") {
          const normalized = normalizeRuntimeBuiltinSpecifier(id);
          if (safeSetHas(ctx.builtins.modules, normalized)) {
            const locations = captureAuthenticCallerLocations(
              getBuiltinGuard as StackBoundaryFn,
            );
            const info = extractImporterInfo(
              locations.length > 0 ? locations[0] : undefined,
            );
            enforceBuiltinModule(
              normalized,
              info.importerPath,
              info.packageName,
              `process.getBuiltinModule(${normalized})`,
              getBuiltinGuard as StackBoundaryFn,
            );
          }
        }
        return nativeReflectApply(origGetBuiltin, this ?? nativeProcess, [id]);
      };
    ctx.installGuardedAccessor(
      nativeProcess,
      "getBuiltinModule",
      getBuiltinGuard,
      "process.getBuiltinModule",
    );
  }

  // 3. worker_threads.Worker({ eval: true }) guard
  if (checkWorkerEval) {
    const workerThreads = loadWorkerThreadsBypassingHooks();
    const rawWorker = workerThreads
      ? readOwnValue(workerThreads, "Worker")
      : undefined;
    if (workerThreads && typeof rawWorker === "function") {
      const origWorker = rawWorker as (...args: unknown[]) => unknown;
      const workerConstructTrap = function noEvalWorkerConstructTrap(
        target: (...args: unknown[]) => unknown,
        args: unknown[],
        newTarget: (...ctorArgs: unknown[]) => unknown,
      ): object {
        const options = args.length > 1 ? args[1] : undefined;
        let wantsEval = false;
        let pinnedArgs: unknown[] = args;
        if (isObjectLike(options)) {
          const evalDesc = findPropertyDescriptor(options, "eval");
          if (evalDesc !== undefined && typeof evalDesc.get === "function") {
            wantsEval = Boolean(
              nativeReflectApply(evalDesc.get, options, EMPTY_ARGS),
            );
            if (!wantsEval) {
              // Pin `eval: false` via null-proto Proxy so a stateful getter
              // cannot flip to `true` inside Node's Worker constructor (TOCTOU).
              const pinnedOptions = new nativeProxy(
                options,
                createNullProtoProxyHandler({
                  get(t, prop, _receiver) {
                    if (prop === "eval") return false;
                    return nativeReflectGet(t, prop, t);
                  },
                }),
              );
              pinnedArgs = new NativeArray<unknown>(args.length);
              for (let i = 0; i < args.length; i++) {
                defineIndexProperty(
                  pinnedArgs,
                  i,
                  i === 1 ? pinnedOptions : args[i],
                );
              }
            }
          } else {
            wantsEval = Boolean(nativeReflectGet(options, "eval"));
          }
        }
        if (wantsEval) {
          const path = "worker_threads.Worker(eval)";
          if (
            ctx.shouldBlock(
              "builtin_module",
              workerConstructTrap as StackBoundaryFn,
            )
          ) {
            const message = `${path} is blocked by no-eval`;
            const violation = ctx.recordViolation(
              "builtin_module",
              path,
              message,
              {
                boundaryFn: workerConstructTrap as StackBoundaryFn,
                mode: "block",
              },
            );
            throw new NoEvalViolationError(message, violation);
          }
          if (
            ctx.shouldAudit(
              "builtin_module",
              workerConstructTrap as StackBoundaryFn,
            )
          ) {
            ctx.recordViolation(
              "builtin_module",
              path,
              `${path} called (audit mode)`,
              {
                boundaryFn: workerConstructTrap as StackBoundaryFn,
                mode: "audit",
              },
            );
          }
        }
        return nativeReflectConstruct(target, pinnedArgs, newTarget);
      };

      const workerProxy = new nativeProxy(
        origWorker,
        createNullProtoProxyHandler({
          construct: workerConstructTrap,
        }),
      );
      ctx.installGuardedAccessor(
        workerThreads,
        "Worker",
        workerProxy,
        "worker_threads.Worker",
      );
      const workerProto = readOwnValue(origWorker as object, "prototype");
      if (isObjectLike(workerProto)) {
        ctx.patchPrototypeConstructor(
          workerProto,
          workerProxy,
          "worker_threads.Worker.prototype.constructor",
        );
      }
      if (nativeSyncBuiltinESMExports) {
        try {
          nativeSyncBuiltinESMExports();
        } catch {
          // Best-effort sync for pre-imported ESM worker_threads bindings
        }
      }
    }
  }

  // 4. process.dlopen native addon guard
  if (checkNativeAddons && nativeProcess && nativeDlopen) {
    const dlopenProxy = ctx.createBlockingFunctionProxy(
      nativeDlopen,
      "process.dlopen",
      "native_addon",
    );
    ctx.installGuardedAccessor(
      nativeProcess,
      "dlopen",
      dlopenProxy,
      "process.dlopen",
    );
  }
}
