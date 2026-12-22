/**
 * Node / Bun / Deno / Edge AsyncLocalStorage provider.
 *
 * Replaced with `async-context.browser.ts` in browser builds via esbuild alias.
 */
import type { ResolvedNoEvalConfig } from "./core.js";
export interface AsyncScopeStore {
    readonly protectedActive: true;
    readonly executionId: string;
    readonly config: ResolvedNoEvalConfig;
    readonly trusted?: boolean;
}
export interface AsyncContextStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
}
export declare function getAsyncContextStorage(): AsyncContextStorage<AsyncScopeStore> | null;
export declare function isAsyncContextSupported(): boolean;
