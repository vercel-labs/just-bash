/**
 * Browser shim for Node.js module/builtin hooks (zero Node imports).
 */

import type { ResolvedBuiltinsConfig } from "./builtins-config.js";
import type { StackBoundaryFn } from "./primordials.js";
import type { NoEvalViolation, NoEvalViolationType } from "./types.js";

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

export function installNodeHooks(_ctx: InstallNodeHooksContext): void {
  // No-op in browsers
}
