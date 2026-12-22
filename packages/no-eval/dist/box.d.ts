/**
 * Scoped / reversible `AsyncLocalStorage`-based protection (`NoEvalBox` and
 * ergonomic helpers `withNoEval`, `withNoEvalSync`, `runTrusted`, `runTrustedAsync`).
 */
import type { NoEvalConfig, NoEvalHandle, NoEvalStatus, NoEvalViolation } from "./types.js";
/**
 * Managed, reference-counted reversible protection box backed by
 * `AsyncLocalStorage`.
 *
 * Only code executing inside `handle.run(...)` (and async continuations spawned
 * within it) is blocked; unrelated concurrent work in the same process remains
 * unaffected, and all global descriptors are restored cleanly when the final
 * handle deactivates (unless permanent `installNoEval()` is active).
 */
export declare class NoEvalBox {
    private static instance;
    private config;
    private refCount;
    private session;
    private patchFailures;
    private violations;
    private constructor();
    /**
     * Get or create the singleton `NoEvalBox` instance.
     *
     * Throws if called with a conflicting config while protection is actively
     * running (`refCount > 0`) to prevent silent security downgrades.
     */
    static getInstance(config?: NoEvalConfig): NoEvalBox;
    /**
     * Force-deactivate and reset the singleton instance (primarily for tests).
     */
    static resetInstance(): void;
    /**
     * Returns `true` when the current async context is inside an active
     * protected scope (and not inside `runTrusted`) or when permanent
     * `installNoEval()` lockdown is active.
     */
    static isInProtectedContext(): boolean;
    /**
     * Temporarily suspend scoped blocking for trusted infrastructure code inside
     * the current async context. Does NOT bypass permanent `installNoEval()`.
     */
    static runTrusted<T>(fn: () => T): T;
    /**
     * Async version of `NoEvalBox.runTrusted`.
     */
    static runTrustedAsync<T>(fn: () => Promise<T>): Promise<T>;
    isSupported(): boolean;
    isActive(): boolean;
    getStatus(): NoEvalStatus;
    getViolations(): readonly NoEvalViolation[];
    clearViolations(): void;
    getPatchFailures(): readonly string[];
    /**
     * Activate scoped protection (reference-counted) and return a handle whose
     * `run()` executes callbacks inside an isolated `AsyncLocalStorage` context.
     */
    activate(scopeOptions?: NoEvalConfig): NoEvalHandle;
    /**
     * Force-restore reversible patches regardless of reference count.
     * Never affects permanent `installNoEval()` lockdown.
     */
    forceDeactivate(): void;
    private createController;
}
/**
 * Execute an async or sync function inside a scoped, reversible `no-eval`
 * protection context. Automatically restores patches when finished.
 */
export declare function withNoEval<T>(fn: () => Promise<T> | T, options?: NoEvalConfig): Promise<T>;
/**
 * Execute a synchronous function inside a scoped, reversible `no-eval`
 * protection context. Automatically restores patches when finished.
 */
export declare function withNoEvalSync<T>(fn: () => T, options?: NoEvalConfig): T;
/**
 * Suspend scoped `no-eval` blocking for trusted synchronous infrastructure code.
 */
export declare function runTrusted<T>(fn: () => T): T;
/**
 * Suspend scoped `no-eval` blocking for trusted asynchronous infrastructure code.
 */
export declare function runTrustedAsync<T>(fn: () => Promise<T>): Promise<T>;
