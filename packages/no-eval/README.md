# no-eval

Zero-dependency runtime defense-in-depth for JavaScript applications that breaks the classic `fn.constructor('console.log("pwned")')()` / `eval` / `new Function` gadget-escalation pattern and emits tamper-resistant, alert-ready `[NO_EVAL_VIOLATION]` JSON logs.

Most real-world JavaScript RCEs — deserialization and React Server Components Flight gadgets, prototype pollution reaching template engines, SSTI, expression evaluators, and unsafe property-traversal chains — do **not** start with arbitrary JS execution. They start with a property-access or string-injection primitive and escalate to code execution via `obj.constructor.constructor("...")()`, indirect `eval(...)`, `new Function(...)`, or string-form timers. `no-eval` blocks that escalation step and alerts immediately when a gadget attempts it.

Works across **Node.js**, **Next.js**, **Bun**, **Deno**, and **Browsers**.

> [!CAUTION]
> ## Defense-in-Depth Only — Do Not Rely on This Alone
>
> **Nobody should ever rely on `no-eval` as a security boundary or sandbox.**
> `no-eval` is strictly a **defense-in-depth** layer designed to break common `fn.constructor(...)` / `eval` / `Function` gadget chains, shrink blast radius, and emit high-signal runtime security alerts.
>
> **Always pair `no-eval` with primary security controls:** input validation, least-privilege IAM/OS/container isolation, strict Content Security Policy without `'unsafe-eval'` (browsers), and `--disallow-code-generation-from-strings` (Node.js).

## Installation

```sh
npm install no-eval
```

## Quick Start

### 1. Next.js (`instrumentation.ts` — put on line 1!)

Put `import "no-eval/lock";` on **line 1** of [`instrumentation.ts`](https://nextjs.org/docs/app/guides/instrumentation) — before any other static imports — so the realm locks before application dependencies initialize (including Zod v4's `allowsEval` check, which automatically falls back to JIT-less mode cleanly with zero `allowCallers` rules):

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

Observe violations in production before enforcing strict blocking. Emits `[NO_EVAL_VIOLATION]` JSON lines with `"mode":"audit"` without throwing and without silently dropping global timer/polyfill assignments (note: when `globalThis.eval` is proxied in audit mode, indirect/proxied `eval()` runs in global scope rather than capturing enclosing local variables):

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
  types: ["function_constructor"], // eval(), CallSite sanitization, and tamper_attempt stay protected
});

// Narrow async opt-out — isolated via AsyncLocalStorage; concurrent requests stay 100% blocked:
const result = await noEvalGuard.allowEvalAsync(async () => {
  return await compileTrustedTemplateAsync();
});
```

Security invariants of capability-scoped opt-out:
- **No global `allowEval()` export**: only code passed `noEvalGuard` can opt out. Calling `installNoEval()` a second time returns a **read-only handle** whose `allowEval()` / `allowEvalAsync()` emit `[NO_EVAL_VIOLATION]` and throw `NoEvalViolationError` (`"tamper_attempt"`).
- **`no-eval/lock` sets `allowOptOut: false`**: permanent hard lock with zero `AsyncLocalStorage` allocation and opt-out disabled.
- **Tamper-resistant & CallSite-sanitized inside `allowEval`**: `"tamper_attempt"` and `"error_prepare_stack_trace"` remain protected inside `allowEval()` by default unless explicitly listed in `types`.
- **Browsers**: `allowEval(fn)` uses a synchronous `try/finally` stack guard; `allowEvalAsync(fn)` throws when `AsyncLocalStorage` is unavailable so opt-out can never leak across concurrent tasks.

### 5. Scoped & reversible protection (`withNoEval` / `NoEvalBox`)

For unit tests, test harnesses, and trusted-host scoping where you want clean descriptor restoration after execution (for production apps, prefer permanent `no-eval/lock` or `installNoEval()`; requires `AsyncLocalStorage` and fails closed by throwing in runtimes without it):

```ts
import { withNoEval, withNoEvalSync, NoEvalBox } from "no-eval";

await withNoEval(async () => {
  // Blocked inside this async context; concurrent unrelated tasks are unaffected
});

// Capability-scoped trusted escape hatch on `NoEvalHandle` (no global `runTrusted` export):
const handle = NoEvalBox.getInstance().activate();
try {
  await handle.run(async () => {
    const compiled = handle.runTrusted(() => compileTrustedHelper());
    await handle.runTrustedAsync(async () => loadTrustedPlugin());
    return compiled;
  });
} finally {
  handle.deactivate();
}

const out = withNoEvalSync(() => runScopedTestSubject(input));
```

## Alerting & Observability (`[NO_EVAL_VIOLATION]`)

Alert logging is **enabled by default everywhere** (`installNoEval`, `no-eval/lock`, `no-eval/audit`, `withNoEval`, `NoEvalBox`). Every violation emits a single grep-friendly, JSON-parseable line via **captured native `console.error`**:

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

## Known Limitations

Because `no-eval` runs in userland JavaScript inside the same realm as your application, it has explicit structural boundaries you should understand before deploying:

1. **Not a sandbox against an attacker who already has arbitrary JS execution**: Once hostile code is already executing arbitrary JavaScript inside Node.js, it has ambient access to host APIs such as `globalThis.process.getBuiltinModule("node:vm")` (`runInThisContext`, `compileFunction`, `runInNewContext`), `Module._compile`, `worker_threads` (`{ eval: true }`), `child_process`, and `node:fs` (including silencing stderr via `process.stderr.write = () => true` or `fs.closeSync(2)`). Use OS, container, or microVM isolation when executing untrusted code.
2. **Language syntax outside userland JS**: Lexical direct `eval("...")` (unaliased `eval` in call position) and dynamic `import("data:...")` are handled directly by the JS engine without reading `globalThis.eval`. Pair `no-eval` with `--disallow-code-generation-from-strings` (Node.js) and strict CSP without `'unsafe-eval'` (browsers).
3. **Code running before `no-eval` installs**: Any module evaluated before `no-eval` can cache raw intrinsics (`Function`, `eval`, `Error`). Always load `no-eval` first (line 1 of `instrumentation.ts` or `node --import no-eval/lock`).
4. **Dynamic-scope `allowEval` / `allowEvalAsync`**: Opt-outs grant ambient permission for the dynamic extent of the callback. If attacker JS has already mutated built-in prototypes invoked inside that callback (such as `Promise.prototype.then` or `Array.prototype.join`), those hooks execute with the callback's opt-out. Keep opt-outs as narrow as possible and prefer `no-eval/lock` (`allowOptOut: false`) whenever feasible.
5. **Reversible scoped mode (`withNoEval` / `NoEvalBox`)**: Keeps descriptors `configurable: true` so patches can be cleanly restored on exit. That means language-level `delete` syntax (`delete Function.prototype.constructor`, `delete globalThis.eval`) and pre-existing user `class CustomError extends Error {}` subclasses can bypass reversible guards. Use permanent `no-eval/lock` or `installNoEval()` in production; reserve `withNoEval` for unit tests and isolated harnesses.

## API Reference

### Exports (`"no-eval"` / `"no-eval/browser"`)

- `installNoEval(options?: InstallNoEvalOptions): NoEvalLockHandle`
- `isNoEvalLocked(): boolean`
- `withNoEval<T>(fn: () => Promise<T> | T, options?: NoEvalConfig): Promise<T>`
- `withNoEvalSync<T>(fn: () => T, options?: NoEvalConfig): T`
- `NoEvalBox` (`getInstance`, `resetInstance`, `isInProtectedContext`, `activate`, `isActive`, `getStatus`, `getViolations`, `clearViolations`, `getPatchFailures`) — returned `NoEvalHandle` exposes capability-scoped `run`, `runTrusted`, `runTrustedAsync`, `deactivate`, `executionId`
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
| `blockWebAssembly` | `boolean` | `false` | Opt-in blocking of `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` |
| `allowOptOut` | `boolean` | `true` (`false` in `no-eval/lock`) | Allow the returned capability handle to use `allowEval` / `allowEvalAsync` |
| `allowCallers` | `NoEvalCallerAllowRule[]` | `[]` | Stack-trace allow-list (`match: "caller"` default prevents callback-trampoline bypasses; prefer anchored `RegExp` patterns like `/\/node_modules\/ajv\/dist\/compile\/index\.js$/` over loose substrings) |
| `excludeViolationTypes` | `NoEvalViolationType[]` | `[]` | Violation types to skip |

## Runtime Compatibility

| Runtime | Permanent Lock (`installNoEval` / `no-eval/lock`) | Capability `allowEval` / `allowEvalAsync` | Scoped `withNoEval` / `NoEvalBox` |
| --- | --- | --- | --- |
| Node.js 20 / 22 / 24 | Full (ESM & CJS) | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Next.js | Full (`instrumentation.ts` line 1) | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Bun | Full | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Deno | Full | Full (`AsyncLocalStorage`) | Full (`AsyncLocalStorage`) |
| Browsers | Full (zero `node:*` imports) | Sync `allowEval` | Throws (use `installNoEval()`) |

## License

Apache-2.0
