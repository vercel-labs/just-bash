/**
 * Browser shim for Node.js module/builtin hooks (zero Node imports).
 */

import type { ResolvedBuiltinsConfig } from "./builtins-config.js";
import {
  createNullProtoDataDescriptor,
  nativeDefineProperty,
  nativeObjectCreate,
  nativeObjectFreeze,
  type StackBoundaryFn,
} from "./primordials.js";
import type { NoEvalViolation, NoEvalViolationType } from "./types.js";

export interface InstalledNodeHooksState {
  readonly dataImportsActive: boolean;
  readonly builtinsActive: boolean;
  readonly nativeAddonsActive: boolean;
  readonly workerEvalActive: boolean;
}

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

const INACTIVE_NODE_HOOKS_STATE: InstalledNodeHooksState = nativeObjectFreeze(
  ((): InstalledNodeHooksState => {
    const obj = nativeObjectCreate(null) as Record<string, unknown>;
    nativeDefineProperty(
      obj,
      "dataImportsActive",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    nativeDefineProperty(
      obj,
      "builtinsActive",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    nativeDefineProperty(
      obj,
      "nativeAddonsActive",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    nativeDefineProperty(
      obj,
      "workerEvalActive",
      createNullProtoDataDescriptor(false, false, true, false),
    );
    return obj as unknown as InstalledNodeHooksState;
  })(),
);

export function canEnforceNodeDataImports(): boolean {
  return false;
}

export function canEnforceNodeBuiltins(): boolean {
  return false;
}

export function canEnforceNodeWorkerGuard(): boolean {
  return false;
}

export function installNodeHooks(
  _ctx: InstallNodeHooksContext,
): InstalledNodeHooksState {
  // No-op in browsers
  return INACTIVE_NODE_HOOKS_STATE;
}
