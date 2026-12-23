# no-eval

Zero-dependency runtime defense-in-depth for JavaScript apps that blocks dynamic code generation via `eval`, `Function` constructors, `.constructor` escape chains, string-form timers, `ShadowRealm`, `Error.prepareStackTrace`, and optional `WebAssembly`.

Works in **Node.js**, **Bun**, **Deno**, **Edge runtimes**, and **Browsers** with zero false positives for everyday frameworks (Next.js, React, Vue, Express, Fastify, Hono, Zod, Vitest, etc.).

## Installation

```sh
npm install no-eval
```

## Quick Start

### 1. Zero-config permanent lockdown

Import `no-eval/lock` as the **first** import in your application entrypoint, or preload it via Node's `--import` / `--require` flag:

```ts
// ESM — must be the first import in your app entrypoint
import "no-eval/lock";
```

```sh
# Node.js ESM preload (locks the realm before application code loads)
node --import no-eval/lock dist/server.js

# Node.js CommonJS preload
node --require no-eval/lock dist/server.cjs
```

### 2. Next.js (`instrumentation.ts`)

Put `import "no-eval/lock";` on **line 1** of [`instrumentation.ts`](https://nextjs.org/docs/app/guides/instrumentation) — before any other static imports — so the realm is locked before application dependencies initialize (works in both Node.js and Edge runtimes via the `"edge-light"` export condition):

```ts
// instrumentation.ts
import "no-eval/lock";

export async function register() {
  // Other instrumentation setup runs with eval/Function already locked
}
```

Or with programmatic options (such as audit logging, custom telemetry, or capability-scoped `allowEval`):

```ts
// instrumentation.ts
import { installNoEval } from "no-eval";

export const noEvalGuard = installNoEval({
  onViolation(violation) {
    console.error("[security]", violation.type, violation.path);
  },
});

export async function register() {
  // Other instrumentation setup
}
```

> **Why line 1? (Zod v4 & JIT schema compilers)**
>
> Libraries like **Zod v4** (`zod@4.x` / `zod@3.25.x`) probe `new Function("")` **at `z.object({...})` construction time (module top level)** and permanently cache whether JIT compilation is enabled.
> - When `import "no-eval/lock";` runs on **line 1** of `instrumentation.ts` (or via `node --import no-eval/lock`) *before* any module imports Zod, Zod's probe catches `NoEvalViolationError` once, caches `allowsEval = false`, and runs 100% JIT-less with **zero `allowCallers` rules** needed.
> - If a static import above `no-eval` loads Zod and constructs a `z.object(...)` *before* `no-eval` locks down (for example, if you defer `await import("no-eval/lock")` inside `register()` after top-level imports), Zod caches `fastEnabled = true` and later throws when `.parse()` tries to JIT-compile. Always load `no-eval` first!

### 3. Audit mode (observe before enforcing)

Log violations to `console.warn` without throwing so you can verify your dependency tree before turning on strict blocking:

```ts
import "no-eval/audit";
```

```sh
node --import no-eval/audit dist/server.js
```

### 4. Safe-by-default lockdown with capability-scoped opt-out (`installNoEval`)

`installNoEval()` locks down the entire realm globally by default and returns an exclusive capability handle to its caller. Use `guard.allowEval()` / `guard.allowEvalAsync()` to opt out a narrow sync or async scope without relaxing protection for concurrent requests:

```ts
import { installNoEval, createConsoleViolationCallback } from "no-eval";

const guard = installNoEval({
  auditMode: false, // default: false (set true to log without throwing)
  onViolation: createConsoleViolationCallback("[no-eval]"),
  excludeViolationTypes: [], // e.g. ["error_prepare_stack_trace"]
  blockStringTimers: true, // default: true — allows function callbacks, blocks string eval
  blockShadowRealm: true, // default: true
  blockWebAssembly: false, // default: false — opt-in
  blockErrorPrepareStackTrace: true, // default: true
  prepareStackTraceMode: "sanitize", // default: "sanitize" (strips getFunction/getThis; or "block")
  allowOptOut: true, // default: true (`no-eval/lock` sets this to `false`)
});

guard.isLocked(); // true
guard.getPatchFailures(); // []
guard.getViolations(); // readonly NoEvalViolation[]

// Temporarily allow code generation for one narrow sync call (isolated via AsyncLocalStorage):
const validator = guard.allowEval(() => compileSchema(schema), {
  types: ["function_constructor"], // optional — eval() stays blocked
});

// Async opt-out — concurrent requests running in parallel remain 100% blocked:
const result = await guard.allowEvalAsync(async () => {
  return await loadAndCompileTrustedTemplate();
});
```

Security invariants of capability-scoped opt-out:
- **No global `allowEval()` export**: only code that receives `guard` can opt out. Calling `installNoEval()` a second time returns a **read-only handle** whose `allowEval()` / `allowEvalAsync()` throw `NoEvalViolationError` (`"tamper_attempt"`), preventing untrusted dependencies from minting an opt-out handle.
- **`no-eval/lock` sets `allowOptOut: false`**: permanent hard lock with zero `AsyncLocalStorage` allocation and opt-out permanently disabled.
- **Tamper-resistant inside `allowEval`**: by default, `"tamper_attempt"` remains blocked even inside `guard.allowEval(...)` so opted-out code cannot redefine or unpatch global lockdown.
- **Browsers**: `guard.allowEval(fn)` works synchronously via a `try/finally` stack guard; `guard.allowEvalAsync(fn)` throws when `AsyncLocalStorage` is unavailable so opt-out can never leak across concurrent browser tasks.

### 5. Minimal stack-trace allow-listing (`allowCallers`)

For unavoidable third-party dependencies that compile functions internally (such as `ajv` or `protobufjs`), pass `allowCallers` to `installNoEval()` or `withNoEval()`:

```ts
import { installNoEval } from "no-eval";

installNoEval({
  allowCallers: [
    {
      pattern: "node_modules/ajv/", // string (substring, `/` normalized) or RegExp
      types: ["function_constructor"], // defaults to code-gen types (never tamper_attempt)
      match: "caller", // default (safest): checks ONLY the immediate caller frame
    },
  ],
});
```

- **Zero overhead on normal code**: stack traces are only inspected when a blocked API is actually called and at least one rule covers that violation type.
- **Callback-trampoline safe by default**: `match: "caller"` (default) matches **only** the immediate non-`no-eval` caller frame, so an attacker cannot bypass lockdown by passing a malicious callback to an allowlisted library. Set `match: "stack"` only when you intentionally need to match any ancestor frame.
- **`tamper_attempt` stays blocked** unless explicitly listed in `rule.types`.

### 6. Scoped & reversible protection (`withNoEval` / `NoEvalBox`)

When you only want to harden a specific request, plugin, or untrusted operation (for example, template evaluation or user-supplied data processing), use `withNoEval()` / `withNoEvalSync()` or `NoEvalBox`.

Backed by `AsyncLocalStorage`, concurrent unrelated tasks in the same process remain unaffected, and all global descriptors are restored cleanly when the final active scope finishes:

```ts
import {
  withNoEval,
  withNoEvalSync,
  runTrusted,
  runTrustedAsync,
  NoEvalBox,
  NoEvalViolationError,
} from "no-eval";

await withNoEval(async () => {
  // Blocked inside this async context (including awaits and microtasks):
  // (0, eval)("1+1")
  // new Function("return 1")()
  // ({}).constructor.constructor("return 1")()
  // setTimeout("alert(1)", 0)

  // Temporarily allow trusted host infrastructure code inside the scope:
  const compiled = runTrusted(() => compileTrustedTemplate());

  // Or async trusted operations:
  const result = await runTrustedAsync(async () => loadTrustedPlugin());
});

// Synchronous helper:
const output = withNoEvalSync(() => processUntrustedInput(input));

// Manual lifecycle control with reference-counted handles:
const box = NoEvalBox.getInstance();
const handle = box.activate();
try {
  await handle.run(async () => {
    // Protected execution
  });
} finally {
  handle.deactivate();
}
```

### 7. Browser & Edge usage

The browser entrypoints (`no-eval/browser`, `no-eval/lock`, `no-eval/audit`) contain **zero `node:*` imports** and work natively in browsers, Cloudflare Workers, and Vercel Edge Runtime:

```ts
// Permanent lockdown in browsers / Edge (zero Node.js dependencies)
import "no-eval/lock";

// Or programmatic:
import { installNoEval } from "no-eval/browser";
installNoEval();
```

In environments without `AsyncLocalStorage`, `NoEvalBox.getInstance().getStatus()` reports `{ supported: false }` and recommends `installNoEval()`.

## What `no-eval` Blocks

| Vector | Violation type | Default |
| --- | --- | --- |
| Indirect `eval` (`(0, eval)`, `globalThis.eval`, `Reflect.apply(eval, ...)`, `eval.call`) | `"eval"` | Blocked |
| `Function(...)`, `new Function(...)`, `Reflect.construct(Function, ...)`, `class E extends Function` | `"function_constructor"` | Blocked |
| `Function.prototype.constructor` & all `.constructor.constructor` chains (`{}`, `""`, `1`, `[]`, `Object.keys`, `JSON.parse`, descriptors, `__lookupGetter__`) | `"function_constructor"` | Blocked |
| `AsyncFunction.prototype.constructor` & `Object.getPrototypeOf(AsyncFunction)` | `"async_function_constructor"` | Blocked |
| `GeneratorFunction.prototype.constructor` & `Object.getPrototypeOf(GeneratorFunction)` | `"generator_function_constructor"` | Blocked |
| `AsyncGeneratorFunction.prototype.constructor` & `Object.getPrototypeOf(AsyncGeneratorFunction)` | `"async_generator_function_constructor"` | Blocked |
| Non-function first argument to `setTimeout` / `setInterval` (strings, `new String()`, `{ toString() {} }`) | `"timer_string_eval"` | Blocked (`blockStringTimers: true`) |
| `ShadowRealm` construction/invocation (when present in runtime) | `"shadow_realm"` | Blocked (`blockShadowRealm: true`) |
| `Error.prepareStackTrace` V8 `CallSite.getFunction()` / `getThis()` escapes (`depd`/`source-map-support`/`callsites` stay compatible in default `"sanitize"` mode; set `prepareStackTraceMode: "block"` to throw on writes) | `"error_prepare_stack_trace"` / `"tamper_attempt"` | Sanitized (`prepareStackTraceMode: "sanitize"`) |
| `WebAssembly.compile` / `compileStreaming` / `instantiate` / `instantiateStreaming` / `Module` | `"webassembly"` | Opt-in (`blockWebAssembly: true`) |
| Tampering with protected globals/descriptors (`Object.defineProperty`, `Reflect.defineProperty`, `Reflect.deleteProperty`, `Object.setPrototypeOf`, `Object.freeze`/`seal`/`preventExtensions`, `Object.assign`, `Object.prototype.__proto__`) | `"tamper_attempt"` | Blocked |

### Zero false positives for normal apps

`no-eval` leaves normal application and framework APIs untouched:

- `setTimeout(() => ..., ms)` and `setInterval(() => ..., ms)` work normally (including `.unref()`, `.ref()`, and `util.promisify(setTimeout)`).
- `new Proxy(obj, handler)` and `Proxy.revocable(obj, handler)` work normally.
- `Object.defineProperty`, `Object.freeze`, `Object.setPrototypeOf`, and `Reflect.*` work normally on your own objects and non-protected properties on `globalThis`.
- `fn instanceof Function`, `fn.constructor === Function`, `fn.constructor.name`, `Function.prototype.call`/`apply`/`bind`, `new Error().stack`, `Error.captureStackTrace`, `class Sub extends Error {}`, `async/await`, and generators all work normally.

## Security Model & Limitations

`no-eval` is a **defense-in-depth** runtime hardening layer—not a standalone sandbox for executing arbitrary hostile JavaScript. Understand these JavaScript specification boundaries:

1. **Direct `eval("...")` syntax cannot be intercepted in userland JS.**
   Per the ECMAScript specification, a *direct eval* call (`eval("code")` where `eval` is an unaliased lexical identifier in call position) is handled directly by the JS engine's bytecode/parser without looking up `globalThis.eval`.
   - `no-eval` **does** block all *indirect* `eval` forms (`(0, eval)("...")`, `globalThis.eval("...")`, `window.eval("...")`, `Reflect.apply(eval, ...)`, `eval.call(...)`), `Function`, `AsyncFunction`, `GeneratorFunction`, `AsyncGeneratorFunction`, `.constructor` gadget chains, string timers, `ShadowRealm`, and `Error.prepareStackTrace`.
   - To also block **direct `eval(...)` syntax** at the engine level, pair `no-eval` with:
     - **Node.js**: `--disallow-code-generation-from-strings` (`node --disallow-code-generation-from-strings --import no-eval/lock app.js`)
     - **Browsers**: a `Content-Security-Policy` header without `'unsafe-eval'` (e.g. `Content-Security-Policy: script-src 'self'`)
2. **Load `no-eval/lock` before untrusted code.**
   Any code that executes *before* `installNoEval()` can cache raw references to `Function` or `Object.defineProperty` in a private closure. Always load `no-eval/lock` first (via `--import no-eval/lock`, `--require no-eval/lock`, or `instrumentation.ts`).
3. **Dynamic `import()` and host I/O are out of scope.**
   `no-eval` focuses strictly on dynamic code generation from strings/constructors so it can be dropped into any application safely. If you need full OS/filesystem/module/network isolation for executing untrusted code, use an isolated runtime (such as OS containers, V8 isolates, QuickJS, or [`just-bash`](https://github.com/vercel-labs/just-bash)).

## License

Apache-2.0
