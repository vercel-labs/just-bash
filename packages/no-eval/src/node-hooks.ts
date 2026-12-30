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
  EMPTY_IMPORTER_INFO,
  extractImporterInfo,
  type ImporterInfo,
  isAllowedByBuiltinPackage,
  isBuiltinMatched,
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
  NativeURL,
  nativeArrayIsArray,
  nativeDefineProperty,
  nativeObjectCreate,
  nativeObjectFreeze,
  nativeProxy,
  nativeReflectApply,
  nativeReflectConstruct,
  nativeReflectGet,
  nativeString,
  nativeStringIndexOf,
  nativeStringSlice,
  nativeStringStartsWith,
  nativeStringToLowerCase,
  nativeStringTrim,
  nativeUrlHrefGet,
  readOwnValue,
  type StackBoundaryFn,
  safeSetHas,
} from "./primordials.js";
import {
  type NoEvalViolation,
  NoEvalViolationError,
  type NoEvalViolationType,
} from "./types.js";

export interface InstalledNodeHooksState {
  readonly dataImportsActive: boolean;
  readonly builtinsActive: boolean;
  readonly nativeAddonsActive: boolean;
  readonly workerEvalActive: boolean;
}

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

type RegisterHooksLoadFn = (
  url: string,
  context: unknown,
  nextLoad: (url: string, context?: unknown) => unknown,
) => unknown;

type RegisterHooksFn = (hooks: {
  resolve?: RegisterHooksResolveFn;
  load?: RegisterHooksLoadFn;
}) => unknown;

type RegisterFn = (...args: unknown[]) => unknown;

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
  readonly register?: RegisterFn;
  readonly registerHooks?: RegisterHooksFn;
  readonly syncBuiltinESMExports?: () => void;
  readonly Module?: { _load?: ModuleLoadFn } & RawNodeModuleShape;
  readonly _load?: ModuleLoadFn;
}

const rawModuleNs = nodeModule as unknown as RawNodeModuleShape;

// Under webpack ESM->CJS interop (`__webpack_require__.t(require("node:module"), 2)`),
// `require("node:module")` is a function (`Module`), so static properties like
// `registerHooks` live on `.default` rather than the fake namespace object.
const resolvedModuleNs: RawNodeModuleShape = (() => {
  if (
    typeof rawModuleNs.registerHooks === "function" ||
    typeof rawModuleNs.register === "function" ||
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

const nativeRegister: RegisterFn | undefined =
  typeof resolvedModuleNs.register === "function"
    ? resolvedModuleNs.register
    : undefined;

const nativeRegisterHooks: RegisterHooksFn | undefined =
  typeof resolvedModuleNs.registerHooks === "function"
    ? resolvedModuleNs.registerHooks
    : undefined;

const nativeSyncBuiltinESMExports: (() => void) | undefined =
  typeof resolvedModuleNs.syncBuiltinESMExports === "function"
    ? resolvedModuleNs.syncBuiltinESMExports
    : undefined;

const nativeModuleClass:
  | ({
      _load?: ModuleLoadFn;
      register?: RegisterFn;
      registerHooks?: RegisterHooksFn;
    } & object)
  | undefined = isObjectLike(resolvedModuleNs.Module)
  ? resolvedModuleNs.Module
  : typeof resolvedModuleNs._load === "function"
    ? (resolvedModuleNs as unknown as {
        _load?: ModuleLoadFn;
        register?: RegisterFn;
        registerHooks?: RegisterHooksFn;
      } & object)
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

export function canEnforceNodeDataImports(): boolean {
  return nativeRegisterHooks !== undefined;
}

function createHooksState(
  dataImportsActive: boolean,
  builtinsActive: boolean,
  nativeAddonsActive: boolean,
  workerEvalActive: boolean,
): InstalledNodeHooksState {
  const obj = nativeObjectCreate(null) as Record<string, unknown>;
  nativeDefineProperty(
    obj,
    "dataImportsActive",
    createNullProtoDataDescriptor(dataImportsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "builtinsActive",
    createNullProtoDataDescriptor(builtinsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "nativeAddonsActive",
    createNullProtoDataDescriptor(nativeAddonsActive, false, true, false),
  );
  nativeDefineProperty(
    obj,
    "workerEvalActive",
    createNullProtoDataDescriptor(workerEvalActive, false, true, false),
  );
  return nativeObjectFreeze(obj) as unknown as InstalledNodeHooksState;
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

function snapshotSpecifierArg(raw: unknown): {
  readonly text: string | undefined;
  readonly forwardArg: unknown;
} {
  if (typeof raw === "string") {
    return { text: raw, forwardArg: raw };
  }
  if (isObjectLike(raw)) {
    if (nativeUrlHrefGet !== undefined) {
      try {
        const href = nativeReflectApply(nativeUrlHrefGet, raw, EMPTY_ARGS);
        if (typeof href === "string") {
          return {
            text: href,
            forwardArg: NativeURL !== undefined ? new NativeURL(href) : href,
          };
        }
      } catch {
        // Not a native URL instance; fall through
      }
    }
    try {
      const rawHref = nativeReflectGet(raw, "href");
      if (typeof rawHref === "string") {
        return { text: rawHref, forwardArg: rawHref };
      }
    } catch {
      // Fall through to string coercion
    }
    const coerced = nativeString(raw);
    return { text: coerced, forwardArg: coerced };
  }
  return { text: undefined, forwardArg: raw };
}

function resolveAuthenticImporter(
  boundaryFn: StackBoundaryFn,
  fallbackParent: string | undefined,
  allowStaticFallback: boolean,
): ImporterInfo {
  const locations = captureAuthenticCallerLocations(boundaryFn);
  if (locations.length === 0) {
    return EMPTY_IMPORTER_INFO;
  }
  let sawCjsLoader = false;
  for (let i = 0; i < locations.length; i++) {
    const loc = locations[i];
    if (
      loc !== undefined &&
      nativeReflectApply(nativeStringStartsWith, loc, ["node:"])
    ) {
      if (
        nativeReflectApply(nativeStringStartsWith, loc, [
          "node:internal/modules/cjs/loader",
        ])
      ) {
        sawCjsLoader = true;
      } else if (
        allowStaticFallback &&
        !sawCjsLoader &&
        typeof fallbackParent === "string" &&
        nativeReflectApply(nativeStringStartsWith, loc, [
          "node:internal/modules/esm/module_job",
        ])
      ) {
        // Node's ESM static module-graph linker (`ModuleJob.syncLink` on Node 24
        // or `ModuleJob._link` on Node 22): `context.parentURL` is Node's authentic
        // static importer URL (never user-spoofable via CJS or createRequire).
        return extractImporterInfo(fallbackParent);
      }
      continue;
    }
    if (loc === undefined) {
      return EMPTY_IMPORTER_INFO;
    }
    return extractImporterInfo(loc);
  }
  if (
    allowStaticFallback &&
    !sawCjsLoader &&
    typeof fallbackParent === "string"
  ) {
    return extractImporterInfo(fallbackParent);
  }
  return EMPTY_IMPORTER_INFO;
}

function snapshotExecArgv(raw: unknown): {
  readonly values: readonly string[] | undefined;
  readonly forwardValue: unknown;
} {
  if (raw === undefined) {
    return { values: undefined, forwardValue: undefined };
  }
  if (nativeArrayIsArray(raw)) {
    const out = new NativeArray<string>(raw.length);
    for (let i = 0; i < raw.length; i++) {
      defineIndexProperty(out, i, nativeString(raw[i]));
    }
    const frozen = nativeObjectFreeze(out);
    return { values: frozen, forwardValue: frozen };
  }
  if (isObjectLike(raw)) {
    const iterFn = nativeReflectGet(raw, Symbol.iterator);
    if (typeof iterFn === "function") {
      const iter = nativeReflectApply(
        iterFn as (this: unknown) => unknown,
        raw,
        EMPTY_ARGS,
      );
      if (isObjectLike(iter)) {
        const nextFn = nativeReflectGet(iter, "next");
        if (typeof nextFn === "function") {
          const out = new NativeArray<string>();
          let idx = 0;
          while (true) {
            const step: unknown = nativeReflectApply(
              nextFn as (this: unknown) => unknown,
              iter,
              EMPTY_ARGS,
            );
            if (!isObjectLike(step) || nativeReflectGet(step, "done")) {
              break;
            }
            defineIndexProperty(
              out,
              idx++,
              nativeString(nativeReflectGet(step, "value")),
            );
          }
          const frozen = nativeObjectFreeze(out);
          return { values: frozen, forwardValue: frozen };
        }
      }
    }
  }
  return { values: undefined, forwardValue: raw };
}

function extractLoaderFlagTarget(
  args: readonly string[],
  index: number,
): string | undefined {
  const arg = args[index];
  const eqIdx = nativeReflectApply(nativeStringIndexOf, arg, ["="]);
  if (eqIdx !== -1) {
    const flag = nativeReflectApply(nativeStringSlice, arg, [0, eqIdx]);
    if (
      flag === "--import" ||
      flag === "--loader" ||
      flag === "--experimental-loader" ||
      flag === "--require" ||
      flag === "-r"
    ) {
      return nativeReflectApply(nativeStringSlice, arg, [eqIdx + 1]);
    }
    return undefined;
  }
  if (
    (arg === "--import" ||
      arg === "--loader" ||
      arg === "--experimental-loader" ||
      arg === "--require" ||
      arg === "-r") &&
    index + 1 < args.length
  ) {
    return args[index + 1];
  }
  return undefined;
}

function isEvalExecArgvFlag(arg: string): boolean {
  if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
    return true;
  }
  const eqIdx = nativeReflectApply(nativeStringIndexOf, arg, ["="]);
  if (eqIdx === -1) {
    return false;
  }
  const flag = nativeReflectApply(nativeStringSlice, arg, [0, eqIdx]);
  return (
    flag === "-e" || flag === "--eval" || flag === "-p" || flag === "--print"
  );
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

export function installNodeHooks(
  ctx: InstallNodeHooksContext,
): InstalledNodeHooksState {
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

  let dataImportsActive = false;
  let builtinsActive = false;
  let nativeAddonsActive = false;
  let workerEvalActive = false;

  const enforceDataImport = (
    scheme: "data:" | "blob:",
    importerCaller: string | undefined,
    customPath?: string,
    boundaryFn?: StackBoundaryFn,
  ): void => {
    const path = customPath ?? `import(${scheme})`;
    if (ctx.shouldBlock("data_import", boundaryFn, importerCaller)) {
      const message = `${path} is blocked by no-eval`;
      const violation = ctx.recordViolation("data_import", path, message, {
        boundaryFn,
        callerOverride: importerCaller,
        mode: "block",
      });
      throw new NoEvalViolationError(message, violation);
    }
    if (ctx.shouldAudit("data_import", boundaryFn, importerCaller)) {
      ctx.recordViolation("data_import", path, `${path} called (audit mode)`, {
        boundaryFn,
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

  const checkSpecifierAndResolvedUrl = (
    specifier: unknown,
    context: RegisterHooksResolveContext,
    boundaryFn: StackBoundaryFn,
    invokeResolve: () => RegisterHooksResolveResult,
  ): RegisterHooksResolveResult => {
    let importerResolved = false;
    let cachedInfo: ImporterInfo = EMPTY_IMPORTER_INFO;
    const getImporter = (): ImporterInfo => {
      if (!importerResolved) {
        importerResolved = true;
        const rawParentUrl = isObjectLike(context)
          ? readOwnValue(context, "parentURL")
          : undefined;
        cachedInfo = resolveAuthenticImporter(
          boundaryFn,
          typeof rawParentUrl === "string" ? rawParentUrl : undefined,
          true,
        );
      }
      return cachedInfo;
    };

    let checkedData = false;
    let checkedBuiltin: string | undefined;

    if (checkDataImports && typeof specifier === "string") {
      const scheme = detectDataOrBlobScheme(specifier);
      if (scheme !== undefined) {
        checkedData = true;
        const info = getImporter();
        enforceDataImport(scheme, info.importerPath, undefined, boundaryFn);
      }
    }

    if (checkBuiltins && typeof specifier === "string") {
      const normalized = normalizeRuntimeBuiltinSpecifier(specifier);
      if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
        checkedBuiltin = normalized;
        const info = getImporter();
        enforceBuiltinModule(
          normalized,
          info.importerPath,
          info.packageName,
          `node:${normalized}`,
          boundaryFn,
        );
      }
    }

    const res = invokeResolve();

    if (isObjectLike(res)) {
      const resolvedUrl = nativeReflectGet(res, "url");
      if (typeof resolvedUrl === "string") {
        if (checkDataImports && !checkedData) {
          const scheme = detectDataOrBlobScheme(resolvedUrl);
          if (scheme !== undefined) {
            const info = getImporter();
            enforceDataImport(scheme, info.importerPath, undefined, boundaryFn);
          }
        }
        if (
          checkBuiltins &&
          nativeReflectApply(nativeStringStartsWith, resolvedUrl, ["node:"])
        ) {
          const normalized = normalizeRuntimeBuiltinSpecifier(resolvedUrl);
          if (
            normalized !== checkedBuiltin &&
            isBuiltinMatched(ctx.builtins.modules, normalized)
          ) {
            const info = getImporter();
            enforceBuiltinModule(
              normalized,
              info.importerPath,
              info.packageName,
              `node:${normalized}`,
              boundaryFn,
            );
          }
        }
        return new nativeProxy(
          res,
          createNullProtoProxyHandler({
            get(t, prop, _receiver) {
              if (prop === "url") return resolvedUrl;
              return nativeReflectGet(t, prop, t);
            },
          }),
        );
      }
    }

    return res;
  };

  // 1. Synchronous module.registerHooks({ resolve }) (Node >= 22.15 / 24)
  if (checkDataImports || checkBuiltins) {
    if (nativeRegisterHooks !== undefined) {
      const resolveHook: RegisterHooksResolveFn = function noEvalResolveHook(
        specifier,
        context,
        nextResolve,
      ) {
        return checkSpecifierAndResolvedUrl(
          specifier,
          context,
          resolveHook as StackBoundaryFn,
          () => nextResolve(specifier, context),
        );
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
        if (checkDataImports) dataImportsActive = true;
        if (checkBuiltins) builtinsActive = true;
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
              if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
                const parentFilename = isObjectLike(parent)
                  ? readOwnValue(parent, "filename")
                  : undefined;
                const info = resolveAuthenticImporter(
                  moduleLoadGuard as StackBoundaryFn,
                  typeof parentFilename === "string"
                    ? parentFilename
                    : undefined,
                  true,
                );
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
          if (
            ctx.installGuardedAccessor(
              nativeModuleClass,
              "_load",
              moduleLoadGuard,
              "Module._load",
            )
          ) {
            builtinsActive = true;
          }
        }
      }
    }

    // 1b. Guard module.register() and module.registerHooks()
    let patchedModuleExports = false;
    if (nativeModuleClass && nativeRegister) {
      const origRegister = nativeRegister;
      const registerGuard: RegisterFn = function noEvalModuleRegisterGuard(
        this: unknown,
        specifier: unknown,
      ): unknown {
        const snap = snapshotSpecifierArg(specifier);
        const info = resolveAuthenticImporter(
          registerGuard as StackBoundaryFn,
          undefined,
          false,
        );
        if (checkBuiltins && isBuiltinMatched(ctx.builtins.modules, "module")) {
          enforceBuiltinModule(
            "module",
            info.importerPath,
            info.packageName,
            "module.register",
            registerGuard as StackBoundaryFn,
          );
        }
        if (checkDataImports && snap.text !== undefined) {
          const scheme = detectDataOrBlobScheme(snap.text);
          if (scheme !== undefined) {
            enforceDataImport(
              scheme,
              info.importerPath,
              `module.register(${scheme})`,
              registerGuard as StackBoundaryFn,
            );
          }
        }
        // biome-ignore lint/complexity/noArguments: preserve exact arity forwarded to node:module register()
        const len = arguments.length;
        const fwd = new NativeArray<unknown>(len);
        for (let i = 0; i < len; i++) {
          defineIndexProperty(
            fwd,
            i,
            // biome-ignore lint/complexity/noArguments: forward remaining arguments without rest-array mutation
            i === 0 ? snap.forwardArg : arguments[i],
          );
        }
        return nativeReflectApply(origRegister, this ?? nativeModuleClass, fwd);
      };
      if (
        ctx.installGuardedAccessor(
          nativeModuleClass,
          "register",
          registerGuard,
          "module.register",
        )
      ) {
        patchedModuleExports = true;
      }
    }

    if (nativeModuleClass && nativeRegisterHooks) {
      const origRegisterHooks = nativeRegisterHooks;
      const registerHooksGuard: RegisterHooksFn =
        function noEvalRegisterHooksGuard(
          this: unknown,
          userHooks: {
            resolve?: RegisterHooksResolveFn;
            load?: RegisterHooksLoadFn;
          },
        ): unknown {
          const info = resolveAuthenticImporter(
            registerHooksGuard as StackBoundaryFn,
            undefined,
            false,
          );
          if (
            checkBuiltins &&
            isBuiltinMatched(ctx.builtins.modules, "module")
          ) {
            enforceBuiltinModule(
              "module",
              info.importerPath,
              info.packageName,
              "module.registerHooks",
              registerHooksGuard as StackBoundaryFn,
            );
          }

          if (!isObjectLike(userHooks)) {
            return nativeReflectApply(
              origRegisterHooks,
              this ?? nativeModuleClass,
              [userHooks],
            );
          }

          const rawUserResolve = nativeReflectGet(userHooks, "resolve");
          const rawUserLoad = nativeReflectGet(userHooks, "load");
          const safeHooks = nativeObjectCreate(null) as {
            resolve?: RegisterHooksResolveFn;
            load?: RegisterHooksLoadFn;
          };

          if (typeof rawUserResolve === "function") {
            const userResolveFn = rawUserResolve as RegisterHooksResolveFn;
            const wrappedResolve: RegisterHooksResolveFn =
              function noEvalWrappedUserResolve(
                specifier,
                context,
                nextResolve,
              ) {
                return checkSpecifierAndResolvedUrl(
                  specifier,
                  context,
                  wrappedResolve as StackBoundaryFn,
                  () =>
                    nativeReflectApply(userResolveFn, userHooks, [
                      specifier,
                      context,
                      nextResolve,
                    ]),
                );
              };
            nativeDefineProperty(
              safeHooks,
              "resolve",
              createNullProtoDataDescriptor(wrappedResolve, false, true, false),
            );
          } else if (rawUserResolve !== undefined) {
            nativeDefineProperty(
              safeHooks,
              "resolve",
              createNullProtoDataDescriptor(rawUserResolve, false, true, false),
            );
          }

          if (typeof rawUserLoad === "function") {
            const userLoadFn = rawUserLoad as RegisterHooksLoadFn;
            const wrappedLoad: RegisterHooksLoadFn =
              function noEvalWrappedUserLoad(url, context, nextLoad) {
                if (typeof url === "string") {
                  if (checkDataImports) {
                    const scheme = detectDataOrBlobScheme(url);
                    if (scheme !== undefined) {
                      const loadCaller = resolveAuthenticImporter(
                        wrappedLoad as StackBoundaryFn,
                        undefined,
                        false,
                      );
                      enforceDataImport(
                        scheme,
                        loadCaller.importerPath,
                        undefined,
                        wrappedLoad as StackBoundaryFn,
                      );
                    }
                  }
                  if (
                    checkBuiltins &&
                    nativeReflectApply(nativeStringStartsWith, url, ["node:"])
                  ) {
                    const normalized = normalizeRuntimeBuiltinSpecifier(url);
                    if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
                      const loadCaller = resolveAuthenticImporter(
                        wrappedLoad as StackBoundaryFn,
                        undefined,
                        false,
                      );
                      enforceBuiltinModule(
                        normalized,
                        loadCaller.importerPath,
                        loadCaller.packageName,
                        `node:${normalized}`,
                        wrappedLoad as StackBoundaryFn,
                      );
                    }
                  }
                }
                return nativeReflectApply(userLoadFn, userHooks, [
                  url,
                  context,
                  nextLoad,
                ]);
              };
            nativeDefineProperty(
              safeHooks,
              "load",
              createNullProtoDataDescriptor(wrappedLoad, false, true, false),
            );
          } else if (rawUserLoad !== undefined) {
            nativeDefineProperty(
              safeHooks,
              "load",
              createNullProtoDataDescriptor(rawUserLoad, false, true, false),
            );
          }

          return nativeReflectApply(
            origRegisterHooks,
            this ?? nativeModuleClass,
            [safeHooks],
          );
        };
      if (
        ctx.installGuardedAccessor(
          nativeModuleClass,
          "registerHooks",
          registerHooksGuard,
          "module.registerHooks",
        )
      ) {
        patchedModuleExports = true;
      }
    }

    if (patchedModuleExports && nativeSyncBuiltinESMExports) {
      try {
        nativeSyncBuiltinESMExports();
      } catch {
        // Best-effort sync for pre-imported ESM node:module bindings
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
          if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
            const info = resolveAuthenticImporter(
              getBuiltinGuard as StackBoundaryFn,
              undefined,
              false,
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

  // 3. worker_threads.Worker guard (active whenever blockDataImports OR blockWorkerEval)
  if (checkDataImports || checkWorkerEval) {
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
        const pinnedArgs = new NativeArray<unknown>(args.length);
        for (let i = 0; i < args.length; i++) {
          defineIndexProperty(pinnedArgs, i, args[i]);
        }

        // 3a. Snapshot and inspect args[0] (`filename` string / URL / object)
        if (args.length > 0) {
          const fileSnap = snapshotSpecifierArg(args[0]);
          defineIndexProperty(pinnedArgs, 0, fileSnap.forwardArg);
          if (checkDataImports && fileSnap.text !== undefined) {
            const scheme = detectDataOrBlobScheme(fileSnap.text);
            if (scheme !== undefined) {
              enforceDataImport(
                scheme,
                undefined,
                `worker_threads.Worker(${scheme})`,
                workerConstructTrap as StackBoundaryFn,
              );
            }
          }
        }

        // 3b. Inspect and ALWAYS pin `options` (`eval` & `execArgv`) to defeat
        // Proxy TOCTOU and sibling-getter mutations (`get name() { this.eval = true }`).
        const options = args.length > 1 ? args[1] : undefined;
        if (isObjectLike(options)) {
          const wantsEval = Boolean(nativeReflectGet(options, "eval"));
          if (wantsEval && checkWorkerEval) {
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

          const rawExecArgv = nativeReflectGet(options, "execArgv");
          const execArgvSnap = snapshotExecArgv(rawExecArgv);
          if (execArgvSnap.values !== undefined) {
            const argv = execArgvSnap.values;
            for (let i = 0; i < argv.length; i++) {
              const arg = argv[i];
              if (checkWorkerEval && isEvalExecArgvFlag(arg)) {
                const path = "worker_threads.Worker(execArgv)";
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

              const targetSpec = extractLoaderFlagTarget(argv, i);
              if (targetSpec !== undefined) {
                if (checkDataImports) {
                  const scheme = detectDataOrBlobScheme(targetSpec);
                  if (scheme !== undefined) {
                    enforceDataImport(
                      scheme,
                      undefined,
                      `worker_threads.Worker(execArgv:${scheme})`,
                      workerConstructTrap as StackBoundaryFn,
                    );
                  }
                }
                if (checkBuiltins) {
                  const normalized =
                    normalizeRuntimeBuiltinSpecifier(targetSpec);
                  if (isBuiltinMatched(ctx.builtins.modules, normalized)) {
                    const info = resolveAuthenticImporter(
                      workerConstructTrap as StackBoundaryFn,
                      undefined,
                      false,
                    );
                    enforceBuiltinModule(
                      normalized,
                      info.importerPath,
                      info.packageName,
                      `worker_threads.Worker(execArgv:node:${normalized})`,
                      workerConstructTrap as StackBoundaryFn,
                    );
                  }
                }
              }
            }
          }

          const pinnedOptions = new nativeProxy(
            options,
            createNullProtoProxyHandler({
              get(t, prop, _receiver) {
                if (prop === "eval") return wantsEval;
                if (prop === "execArgv") return execArgvSnap.forwardValue;
                return nativeReflectGet(t, prop, t);
              },
            }),
          );
          defineIndexProperty(pinnedArgs, 1, pinnedOptions);
        }

        return nativeReflectConstruct(target, pinnedArgs, newTarget);
      };

      const workerProxy = new nativeProxy(
        origWorker,
        createNullProtoProxyHandler({
          construct: workerConstructTrap,
        }),
      );
      if (
        ctx.installGuardedAccessor(
          workerThreads,
          "Worker",
          workerProxy,
          "worker_threads.Worker",
        )
      ) {
        if (checkWorkerEval) {
          workerEvalActive = true;
        }
      }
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
    if (
      ctx.installGuardedAccessor(
        nativeProcess,
        "dlopen",
        dlopenProxy,
        "process.dlopen",
      )
    ) {
      nativeAddonsActive = true;
    }
  }

  return createHooksState(
    dataImportsActive,
    builtinsActive,
    nativeAddonsActive,
    workerEvalActive,
  );
}
