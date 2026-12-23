# no-eval

Zero-dependency runtime defense-in-depth for JavaScript applications that blocks dynamic code generation (`eval`, `Function` constructors, `.constructor` escape chains, string-form timers, `ShadowRealm`, V8 `CallSite.getFunction()` escapes, and optional `WebAssembly`) and emits tamper-resistant, alert-ready `[NO_EVAL_VIOLATION]` JSON logs.

Works across **Node.js**, **Next.js (Node.js & Edge Runtime)**, **Bun**, **Deno**, **Cloudflare Workers**, and **Browsers**.

> [!CAUTION]
> ## Defense-in-Depth Only — Do Not Rely on This Alone
>
> **Nobody should ever rely on `no-eval` as a security boundary or sandbox.**
> `no-eval` is strictly a **defense-in-depth** layer designed to shrink blast radius, disrupt common prototype-pollution / SSTI / gadget-chain exploits, and generate high-signal runtime security alerts.
>
> **What `no-eval` does NOT protect against:**
> - **Lexical direct `eval("...")` syntax**: Per the ECMAScript spec, direct `eval("...")` (unaliased identifier in call position) is handled directly by the JS engine without reading `globalThis.eval`. Pair `no-eval` with Node's `--disallow-code-generation-from-strings` or browser CSP without `'unsafe-eval'`.
> - **Already-loaded native / host APIs**: Code that already holds references to `fs`, `child_process`, `fetch`, `process.env`, or cached `Function` references before `no-eval` loads is unaffected.
> - **Hostile code running before `no-eval` installs**: Any module evaluated before `no-eval` can cache raw intrinsics. Always load `no-eval` first.
>
> **Always pair `no-eval` with primary security controls:** input validation, least-privilege IAM/OS/container isolation, strict Content Security Policy (browsers), and `--disallow-code-generation-from-strings` (Node.js).

## Installation

```sh
npm install no-eval
```

## Quick Start

### 1. Next.js (`instrumentation.ts` — put on line 1!)

Put `import "no-eval/lock";` on **line 1** of [`instrumentation.ts`](https://nextjs.org/docs/app/guides/instrumentation) — before any other static imports — so the realm locks before application dependencies initialize (works in both Node.js and Edge Runtime via the `"edge-light"` export condition):

```ts
// instrumentation.ts
import "no-eval/lock";

export async function register() {
  // Other instrumentation setup runs with eval/Function already locked
}
```

### 2. Node.js CLI preload (zero code changes)

```sh
# ESM preload (locks the realm before application code loads)
node --import no-eval/lock dist/server.js

# CommonJS preload
node --require no-eval/lock dist/server.cjs

# Strongest Node.js combo (also blocks lexical direct eval at the V8 engine level):
node --disallow-code-generation-from-strings --import no-eval/lock dist/server.js
```

### 3. Audit rollout (`no-eval/audit`)

Observe violations in production before enforcing strict blocking. Emits `[NO_EVAL_VIOLATION]` JSON lines with `"mode":"audit"` without throwing:

```ts
import "no-eval/audit";
```

```sh
node --import no-eval/audit dist/server.js
```

### 4. Safe-by-default lockdown with capability-scoped opt-out (`installNoEval`)

When your app has a narrow, unavoidable legitimate caller (for example, compiling an Ajv schema at startup or inside one bundled module), call `installNoEval()` at startup and hold onto the exclusive capability handle:

```ts
// instrumentation.ts (or top of server entrypoint)
import { installNoEval } from "no-eval";

export const noEvalGuard = installNoEval({
  onViolation(violation) {
    // Optional telemetry hook (structured [NO_EVAL_VIOLATION] logging is already ON by default)
  },
});

// Narrow sync opt-out — only code holding `noEvalGuard` can opt out:
const validate = noEvalGuard.allowEval(() => ajv.compile(schema), {
  types: ["function_constructor"], // eval() and tamper_attempt stay blocked
});

// Narrow async opt-out — isolated via AsyncLocalStorage; concurrent requests stay 100% blocked:
const result = await noEvalGuard.allowEvalAsync(async () => {
  return await compileTrustedTemplateAsync();
});
```

Security invariants of capability-scoped opt-out:
- **No global `allowEval()` export**: only code passed `noEvalGuard` can opt out. Calling `installNoEval()` a second time returns a **read-only handle** whose `allowEval()` / `allowEvalAsync()` throw `NoEvalViolationError` (`"tamper_attempt"`).
- **`no-eval/lock` sets `allowOptOut: false`**: permanent hard lock with zero `AsyncLocalStorage` allocation and opt-out disabled.
- **Tamper-resistant inside `allowEval`**: `"tamper_attempt"` remains blocked inside `allowEval()` by default so opted-out code cannot unpatch global lockdown.
- **Browsers / Edge**: `allowEval(fn)` uses a synchronous `try/finally` stack guard; `allowEvalAsync(fn)` throws when `AsyncLocalStorage` is unavailable so opt-out can never leak across concurrent tasks.

### 5. Scoped & reversible protection (`withNoEval` / `NoEvalBox`)

For request-scoped hardening or test harnesses where you want clean descriptor restoration after execution:

```ts
import {
  withNoEval,
  withNoEvalSync,
  runTrusted,
  runTrustedAsync,
  NoEvalBox,
} from "no-eval";

await withNoEval(async () => {
  // Blocked inside this async context; concurrent unrelated tasks are unaffected
  const compiled = runTrusted(() => compileTrustedHelper());
  await runTrustedAsync(async () => loadTrustedPlugin());
});

const out = withNoEvalSync(() => evaluateUntrustedInput(input));
```

## Alerting & Observability (`[NO_EVAL_VIOLATION]`)

Alert logging is **enabled by default everywhere** (`installNoEval`, `no-eval/lock`, `no-eval/audit`, `withNoEval`, `NoEvalBox`). Every violation emits a single grep-friendly, JSON-parseable line via **captured native `console.error`** — even if an attacker later monkey-patches `console.error`, `JSON.stringify`, `Object.prototype.toJSON`, or `Date.prototype.toJSON`:

```text
[NO_EVAL_VIOLATION] {"event":"no_eval_violation","mode":"block","type":"function_constructor","path":"globalThis.Function","caller":"at handler (/app/route.js:42:15)","message":"globalThis.Function constructor is blocked by no-eval","timestamp":"2026-12-23T00:55:00.123Z","stack":"Error\n    at ..."}
```

| Field | Description |
| --- | --- |
| `event` | Always `"no_eval_violation"` |
| `mode` | `"block"` (strict enforcement) or `"audit"` (`auditMode: true`) |
| `type` | One of `NoEvalViolationType` (`eval`, `function_constructor`, `timer_string_eval`, `tamper_attempt`, etc.) |
| `path` | Intercepted runtime target (e.g. `globalThis.Function`, `globalThis.eval`, `globalThis.setTimeout`) |
| `caller` | Immediate external (non-`no-eval`) stack frame that triggered the violation |
| `message` | Human-readable violation summary |
| `timestamp` | ISO-8601 UTC timestamp |
| `executionId` | Scoped execution UUID (when triggered inside `NoEvalBox` / `withNoEval`) |
| `emptyProbe` | `true` only for empty-body Function probes (`Function()`, `new Function("")`) when `logEmptyProbes: true` |
| `stack` | Captured stack trace string |

### Example Alert Queries

- **Datadog Logs**: `"[NO_EVAL_VIOLATION]" @event:no_eval_violation` (or substring monitor on `[NO_EVAL_VIOLATION]`)
- **Vercel Log Drains / Runtime Logs**: search for `[NO_EVAL_VIOLATION]` on `stderr` / `error` level logs
- **Sentry / custom sink**: pass `logger(line, violation)` or `onViolation(violation)` to forward directly to your telemetry pipeline

### Empty Capability Probes (`logEmptyProbes`)

Libraries like Zod v4 probe `new Function("")` at startup to check whether JIT compilation is permitted. Empty-body probes (`Function()` / `new Function("")`) are **still blocked**, recorded in `getViolations()` with `emptyProbe: true`, and passed to `onViolation`, but do **not** emit `[NO_EVAL_VIOLATION]` alert logs unless `logEmptyProbes: true` is configured. Any non-empty code (`new Function("return this")`, `new Function("return 1")`, `eval("")`) **always** emits `[NO_EVAL_VIOLATION]`.

## Production Rollout Lessons

Insights from deploying `no-eval` across dozens of Next.js apps and hundreds of Node.js microservices:

1. **Load order & Zod v4 JIT (`zod@4.x` / `zod@3.25.x`)**
   Zod v4 evaluates `new Function("")` at `z.object({...})` construction time (module top level) and caches whether JIT is available. Putting `import "no-eval/lock";` on **line 1** of `instrumentation.ts` (or preloading via `node --import no-eval/lock`) ensures Zod sees the blocked probe once, caches `allowsEval = false`, and runs 100% JIT-less with **zero `allowCallers` rules** and **zero alert noise**. Deferring `import("no-eval/lock")` inside `register()` after static imports can let Zod cache `fastEnabled = true` and fail later on `.parse()`.

2. **`Error.prepareStackTrace` (`prepareStackTrace: "sanitize"`, default)**
   Ecosystem packages like `depd` (used by `express`, `http-errors`, `body-parser`, `cookies`, `send`), Next.js React `componentStack`, `source-map-support`, `vitest`, and `dd-trace` assign `Error.prepareStackTrace` to inspect file/line metadata. In the default `"sanitize"` mode, `no-eval` wraps every V8 `CallSite` in a frozen prototype-preserving facade whose `getFunction()` and `getThis()` always return `undefined` — keeping all those libraries working while neutralizing V8 `CallSite.getFunction()` escapes and resisting `Array.prototype`/`WeakMap.prototype`/`Object.prototype[0]` primordial tampering. Set `prepareStackTrace: "block"` if you want writes to throw, or `"allow"` to opt out.

3. **Schema compilers (`Ajv`, `@sinclair/typebox`, `Fastify`, `Elysia`) & bundled apps**
   Path-based `allowCallers` rules (`{ pattern: "node_modules/ajv/", types: ["function_constructor"] }`) work great for unbundled Node.js services, because V8 stack frames preserve `node_modules/<pkg>/` paths. In flattened single-file bundles (esbuild, Turbopack, Webpack), module paths are merged into one bundle file — use **bundle-proof capability opt-out** (`guard.allowEval(() => ajv.compile(schema), { types: ["function_constructor"] })`) or compile schemas before lockdown instead.

4. **Test runners (`Vitest` / `Jest`)**
   Avoid permanently locking shared test-worker globals with `no-eval/lock` unless running in an isolated subprocess; use scoped `withNoEval()` / `withNoEvalSync()` in unit tests so globals restore cleanly between test cases.

## API Reference

### Exports (`"no-eval"` / `"no-eval/browser"`)

- `installNoEval(options?: InstallNoEvalOptions): NoEvalLockHandle`
- `isNoEvalLocked(): boolean`
- `withNoEval<T>(fn: () => Promise<T> | T, options?: NoEvalConfig): Promise<T>`
- `withNoEvalSync<T>(fn: () => T, options?: NoEvalConfig): T`
- `runTrusted<T>(fn: () => T): T` / `runTrustedAsync<T>(fn: () => Promise<T>): Promise<T>`
- `NoEvalBox` (`getInstance`, `resetInstance`, `isInProtectedContext`, `runTrusted`, `runTrustedAsync`, `activate`, `isActive`, `getStatus`, `getViolations`, `clearViolations`, `getPatchFailures`)
- `NoEvalViolationError` (with `.violation: NoEvalViolation` and cross-chunk `Symbol.hasInstance`)
- `NO_EVAL_LOG_PREFIX` (`"[NO_EVAL_VIOLATION]"`)
- `formatNoEvalViolationLog(violation: NoEvalViolation, mode: "block" | "audit"): string`

### Side-Effect Entrypoints

- `no-eval/lock` — calls `installNoEval({ allowOptOut: false, logViolations: true })`
- `no-eval/audit` — calls `installNoEval({ auditMode: true, allowOptOut: false, logViolations: true })`

### `InstallNoEvalOptions` / `NoEvalConfig`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `auditMode` | `boolean` | `false` | Record & log violations without throwing |
| `logViolations` | `boolean` | `true` | Emit `[NO_EVAL_VIOLATION] {...}` JSON alerts via native `console.error` (or `logger`) |
| `logEmptyProbes` | `boolean` | `false` | Also log empty-body `Function()` / `new Function("")` capability probes |
| `logger` | `(line, violation) => void` | native `console.error` | Custom alert log sink |
| `onViolation` | `(violation) => void` | `undefined` | Custom callback invoked for every violation (including empty probes) |
| `prepareStackTrace` | `"sanitize" \| "block" \| "allow"` | `"sanitize"` | How `Error.prepareStackTrace` is hardened |
| `blockStringTimers` | `boolean` | `true` | Block non-function first argument to `setTimeout` / `setInterval` |
| `blockShadowRealm` | `boolean` | `true` | Block `ShadowRealm` when present |
| `blockWebAssembly` | `boolean` | `false` | Opt-in blocking of `WebAssembly.compile*` / `instantiate*` / `Module` |
| `allowOptOut` | `boolean` | `true` (`false` in `no-eval/lock`) | Allow the returned capability handle to use `allowEval` / `allowEvalAsync` |
| `allowCallers` | `NoEvalCallerAllowRule[]` | `[]` | Stack-trace allow-list (`match: "caller"` default prevents callback-trampoline bypasses) |
| `excludeViolationTypes` | `NoEvalViolationType[]` | `[]` | Violation types to skip |

## Runtime Compatibility

| Runtime | Permanent Lock (`installNoEval` / `no-eval/lock`) | Capability `allowEval` / `allowEvalAsync` | Scoped `withNoEval` / `NoEvalBox` |
| --- | --- | --- | --- |
| Node.js 20 / 22 / 24 | Full (ESM & CJS) | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Bun | Full | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Next.js Node.js Runtime | Full (`instrumentation.ts` line 1) | Full | Full |
| Next.js Edge Runtime (`edge-light`) | Full (zero `node:*` imports) | Sync `allowEval` | Use `installNoEval()` |
| Browsers / Cloudflare Workers | Full (zero `node:*` imports) | Sync `allowEval` | Use `installNoEval()` |

## License

Apache-2.0
