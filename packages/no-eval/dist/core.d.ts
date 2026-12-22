/**
 * Core runtime hardening engine for `no-eval`.
 *
 * Zero Node-only imports: works natively in Node.js, Bun, Deno, Edge runtimes,
 * and Browsers.
 */
import { type InstallNoEvalOptions, type NoEvalLockHandle, type NoEvalViolation, type NoEvalViolationType } from "./types.js";
export declare function getSafeTimestamp(): number;
export declare function generateExecutionId(): string;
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
export declare function resolveNoEvalConfig(options?: InstallNoEvalOptions & {
    enabled?: boolean;
}): ResolvedNoEvalConfig;
export declare function configsEqual(left: ResolvedNoEvalConfig, right: ResolvedNoEvalConfig): boolean;
export type FeatureFlag = "blockStringTimers" | "blockShadowRealm" | "blockWebAssembly" | "blockErrorPrepareStackTrace";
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
    recordViolation(type: NoEvalViolationType, path: string, message: string): NoEvalViolation;
}
export interface AppliedPatchSession {
    readonly patchFailures: readonly string[];
    ensureWebAssemblyPatched(): void;
    ensureShadowRealmPatched(): void;
    ensureStringTimersPatched(): void;
    ensureErrorPrepareStackTracePatched(): void;
    restore(): void;
}
/**
 * Apply all `no-eval` runtime patches.
 *
 * When `permanent` is `true`, descriptors are made non-configurable where
 * supported and no restoration state is retained.
 * When `permanent` is `false`, all descriptors stay `configurable: true` and
 * `session.restore()` cleanly restores every original descriptor.
 */
export declare function applyNoEvalPatches(controller: PatchController, initialFeatures: PatchFeatureSet, permanent: boolean): AppliedPatchSession;
/**
 * Create a violation callback that logs detected violations to `console.warn`.
 */
export declare function createConsoleViolationCallback(prefix?: string): (violation: NoEvalViolation) => void;
/**
 * Internal hook so `NoEvalBox` can cleanly release reversible patches before
 * permanent lockdown captures true originals.
 */
export declare function registerBeforePermanentLockHook(hook: () => void): void;
/**
 * Returns `true` if permanent lockdown via `installNoEval()` is active
 * (including across separate bundled copies in the same JS realm).
 */
export declare function isNoEvalLocked(): boolean;
/**
 * Permanently lock down the current JavaScript realm against dynamic code
 * generation (`eval`, `Function` constructors, `.constructor` escape chains,
 * string-form timers, `ShadowRealm`, `Error.prepareStackTrace`, and optional
 * `WebAssembly`).
 *
 * Idempotent: calling `installNoEval()` more than once returns the existing
 * handle without re-patching or corrupting `getPatchFailures()`.
 */
export declare function installNoEval(options?: InstallNoEvalOptions): NoEvalLockHandle;
