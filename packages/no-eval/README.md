# no-eval

Zero-dependency runtime defense-in-depth for JavaScript that breaks the classic **`fn.constructor('console.log("pwned")')()`** / `obj.constructor.constructor('...')()` / indirect `eval(...)` / `new Function(...)` / string-timer escalation pattern behind most real-world JS-layer RCEs, while emitting structured `[NO_EVAL_VIOLATION]` alerts.

> [!CAUTION]
> ## Defense-in-Depth Only — Do Not Rely on This Alone
>
> **Nobody should ever rely on `no-eval` as a security boundary or sandbox.**
>
> Most real-world JavaScript RCEs (deserialization / React Server Components Flight gadgets, prototype pollution -> template engines, SSTI, expression evaluators, unsafe property-traversal chains) do not start with arbitrary JS execution — they escalate from a property-access or string-injection primitive by reaching `Function` (typically via `fn.constructor(...)` or `({}).constructor.constructor(...)`) or `eval(...)`. `no-eval` is designed specifically to **disrupt that escalation step** and **generate high-signal `[NO_EVAL_VIOLATION]` alerts** when an attack or unexpected dynamic code generation occurs.
>
> **It is NOT a sandbox against an attacker who already has arbitrary JavaScript execution.** Always pair `no-eval` with primary controls: input validation, Node.js `--disallow-code-generation-from-strings`, strict Content Security Policy (without `'unsafe-eval'`), and OS/container/microVM isolation for untrusted code.

---

## Known Limitations

1. **Not a sandbox once an attacker already has arbitrary JS execution**: Inside Node.js, arbitrary JS already has ambient access to `process.getBuiltinModule("node:vm")` (`runInThisContext`, `compileFunction`, `runInNewContext`), `Module._compile`, `worker_threads` (`{ eval: true }`), `child_process`, and `node:fs` (including silencing stderr via `process.stderr.write = () => true` or `fs.closeSync(2)`). Use OS/container/microVM isolation for untrusted code execution.
2. **Language syntax outside userland JS**: Lexical direct `eval("...")` (unaliased identifier in call position) and dynamic `import("data:...")` are handled by the JS engine without reading `globalThis.eval`. Pair `no-eval` with Node.js `--disallow-code-generation-from-strings` and strict CSP without `'unsafe-eval'`.
3. **Code running before `no-eval` installs**: Any module evaluated before `no-eval` can cache raw intrinsics. Always load `no-eval` first (line 1 of `instrumentation.ts` or `node --import no-eval/lock`).
4. **Dynamic-scope `allowEval` / `allowEvalAsync`**: Opt-outs grant ambient permission for the dynamic extent of the callback; if attacker JS has already mutated built-in prototypes invoked inside that callback (such as `Promise.prototype.then` or `Array.prototype.join`), those hooks execute with the callback's opt-out. Keep opt-outs narrow and prefer `no-eval/lock` (`allowOptOut: false`) whenever possible.

---

## Install

```bash
npm install no-eval
# or
pnpm add no-eval
```

Zero runtime dependencies. Works in Node.js (`>=20.19`), Bun, Deno, and Browsers.

---

## Quick Start

### 1. Next.js (`instrumentation.ts` — line 1)

Place `import "no-eval/lock";` on **line 1** of `instrumentation.ts` (before any other imports such as `zod`, telemetry SDKs, or route modules):

```ts
import "no-eval/lock";

export async function register() {
  // Your app is permanently hardened against dynamic code generation.
}
```

### 2. Node.js CLI preload (zero code changes)

```bash
# ESM or CJS (Node 20.19+ / 22 / 24)
node --import no-eval/lock server.js

# CommonJS
node --require no-eval/lock server.cjs
```

### 3. Audit rollout (`no-eval/audit`)

Observe violations in production before enforcing strict blocking. Emits `[NO_EVAL_VIOLATION]` JSON lines with `"mode":"audit"` without throwing and without silently dropping global timer/polyfill assignments (note: when `globalThis.eval` is proxied in audit mode, indirect/proxied `eval()` runs in global scope rather than capturing enclosing local variables):

```ts
import "no-eval/audit";
```

```bash
node --import no-eval/audit server.js
```

### 4. Permanent lockdown with capability-scoped opt-out (`installNoEval`)

Only the **first** caller to `installNoEval()` receives a capability handle with working `allowEval()` / `allowEvalAsync()`. Any subsequent `installNoEval()` call returns a frozen read-only handle whose `allowEval()` throws `NoEvalViolationError` (`"tamper_attempt"`) and whose `clearViolations()` is a no-op. Repeat calls that request a stricter policy than the active realm (for example, `import "no-eval/lock"` after `import "no-eval/audit"`) throw loudly instead of silently downgrading enforcement.

```ts
import { installNoEval } from "no-eval";

const guard = installNoEval();

// Opt out ONLY for a specific trusted compilation step (works in esbuild/Turbopack bundles!):
const validate = guard.allowEval(() => ajv.compile(schema), {
  types: ["function_constructor"],
});

// Async variant isolated via AsyncLocalStorage — concurrent requests remain blocked!
const compiled = await guard.allowEvalAsync(
  async () => compileTrustedTemplate(),
  { types: ["function_constructor"] },
);
```

---

## Alerting & Observability (`[NO_EVAL_VIOLATION]`)

Structured alert logging is **ON by default everywhere** (`installNoEval()`, `no-eval/lock`, `no-eval/audit`).

Every violation writes a single grep-friendly, JSON-parseable line to **captured native `console.error`** (immune to post-install `console.error = () => {}`, `JSON.stringify = ...`, or `Object.prototype` tampering):

```text
[NO_EVAL_VIOLATION] {"event":"no_eval_violation","mode":"block","type":"function_constructor","path":"globalThis.Function","caller":"at handler (/app/route.js:42:15)","message":"globalThis.Function constructor is blocked by no-eval","timestamp":"2026-12-23T00:55:00.123Z","stack":"Error\n    at ..."}
```

| Field | Type | Description |
| --- | --- | --- |
| `event` | `"no_eval_violation"` | Constant event discriminator for log pipelines |
| `mode` | `"block" \| "audit"` | Whether execution was blocked or observed |
| `type` | `NoEvalViolationType` | Category (`eval`, `function_constructor`, `timer_string_eval`, `shadow_realm`, `webassembly`, `error_prepare_stack_trace`, `tamper_attempt`, ...) |
| `path` | `string` | Target path (e.g. `globalThis.Function`, `AsyncFunction.prototype.constructor`) |
| `caller` | `string?` | Immediate external (non-`no-eval`) stack frame |
| `message` | `string` | Human-readable violation summary |
| `timestamp` | `string` | ISO 8601 UTC timestamp |
| `emptyProbe` | `true?` | Present when `logEmptyProbes: true` and violation was an empty `Function()` / `new Function("")` probe |
| `stack` | `string?` | Captured native stack trace |

### Log Pipeline Queries

- **Datadog Logs**: `"[NO_EVAL_VIOLATION]"` or `@event:no_eval_violation @mode:block`
- **Vercel Log Drains / grep**: `grep '\[NO_EVAL_VIOLATION\]'`
- **Custom sink**: pass `logger(line, violation)` (if it throws or rejects, `no-eval` automatically falls back to captured native `console.error`) or `onViolation(violation)` to forward structured events to Sentry/OTel.

> **Empty capability probes (`logEmptyProbes`, default `false`)**: Libraries such as Zod v4 probe `new Function("")` at startup to check whether JIT compilation is permitted. Empty-body probes still throw `NoEvalViolationError`, still record `emptyProbe: true` in `getViolations()`, and still fire `onViolation`, but do **not** emit `[NO_EVAL_VIOLATION]` stderr alerts unless `logEmptyProbes: true`. Any non-empty code (`new Function("return this")`, `eval("")`, etc.) **always** emits `[NO_EVAL_VIOLATION]`.

---

## Production Rollout Lessons

### 1. Load order & Zod v4 JIT-less mode

Always load `no-eval/lock` **first** (line 1 of `instrumentation.ts` or via `node --import no-eval/lock`). Zod v4 runs an empty `new Function("")` check on first import; when `no-eval/lock` loads first, Zod automatically falls back to its JIT-less validator with **zero `allowCallers` rules and zero `[NO_EVAL_VIOLATION]` alert noise**.

### 2. `Error.prepareStackTrace` (`"sanitize"` default)

`prepareStackTrace` defaults to `"sanitize"` (not `"block"`). V8 `CallSite.prototype.getFunction()` and `CallSite.prototype.getThis()` return `undefined` (stopping the classic stack-frame `Function` escape for both pre-installed and post-installed formatters), while `getFileName()`, `getLineNumber()`, `getColumnNumber()`, and `toString()` continue working normally for `depd`, Next.js React `componentStack`, `source-map-support`, `vitest`, and `dd-trace`. Set `prepareStackTrace: "block"` if your app never installs stack formatters.

### 3. Schema compilers (`Ajv`, `TypeBox`, `Fastify`) & bundled apps

Path-based `allowCallers` rules match file paths in V8 stack frames. In flattened single-file bundles (esbuild, Turbopack, Webpack), original `node_modules/ajv/...` paths disappear into the bundle filename. Prefer **capability-scoped `guard.allowEval(() => ajv.compile(schema), { types: ["function_constructor"] })`** — or pre-compile schemas at build time — instead of broad `allowCallers` substrings.

---

## What `no-eval` Blocks

| Vector | Blocked by default? | Violation `type` |
| --- | :---: | --- |
| Indirect `eval(...)` / `globalThis.eval` | Yes | `"eval"` |
| `Function(...)` / `new Function(...)` / `Reflect.construct(Function, ...)` | Yes | `"function_constructor"` |
| `fn.constructor(...)` / `({}).toString.constructor(...)` | Yes | `"function_constructor"` |
| `AsyncFunction` (`(async()=>{}).constructor`) | Yes | `"async_function_constructor"` |
| `GeneratorFunction` (`(function*(){}).constructor`) | Yes | `"generator_function_constructor"` |
| `AsyncGeneratorFunction` (`(async function*(){}).constructor`) | Yes | `"async_generator_function_constructor"` |
| `setTimeout("code", ms)` / `setInterval("code", ms)` | Yes (`blockStringTimers`) | `"timer_string_eval"` |
| `ShadowRealm` & `ShadowRealm.prototype.{evaluate,importValue}` | Yes (`blockShadowRealm`) | `"shadow_realm"` |
| V8 `Error.prepareStackTrace` `CallSite.getFunction()` / `getThis()` | Yes (`prepareStackTrace: "sanitize"`) | `"error_prepare_stack_trace"` |
| `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` | Opt-in (`blockWebAssembly: true`) | `"webassembly"` |
| Overwriting or deleting locked globals/accessors (`configurable: false`) | Yes | `"tamper_attempt"` (or native `TypeError`) |

Legitimate `setTimeout(() => ..., ms)`, `new Proxy(...)`, `Object.defineProperty(myObj, ...)`, `Object.freeze(myObj)`, `new Error().stack`, `async/await`, generators, and classes continue working with zero runtime overhead on ordinary objects.

---

## API Reference

### Exports

- `installNoEval(options?: InstallNoEvalOptions): NoEvalLockHandle`
- `isNoEvalLocked(): boolean`
- `NoEvalViolationError` (`error.violation: NoEvalViolation`)
- `NO_EVAL_LOG_PREFIX` (`"[NO_EVAL_VIOLATION]"`)
- `formatNoEvalViolationLog(violation: NoEvalViolation, mode?: "block" | "audit"): string`

### Entrypoints

- `"no-eval"` — full API (Node ESM/CJS & zero-`node:*` Browser ESM/CJS)
- `"no-eval/lock"` — side-effect permanent lock (`{ allowOptOut: false, logViolations: true }`)
- `"no-eval/audit"` — side-effect audit mode (`{ auditMode: true, allowOptOut: false, logViolations: true }`)
- `"no-eval/browser"` — explicit zero-`node:*` browser entrypoint

### Options (`InstallNoEvalOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `auditMode` | `boolean` | `false` | Log and record violations without throwing; keeps descriptors configurable |
| `allowOptOut` | `boolean` | `true` | Enable `handle.allowEval` / `allowEvalAsync` on the primary handle (`no-eval/lock` sets `false`) |
| `logViolations` | `boolean` | `true` | Emit `[NO_EVAL_VIOLATION]` JSON lines to captured native `console.error` |
| `logEmptyProbes` | `boolean` | `false` | Also log empty-body `Function()` / `new Function("")` capability probes |
| `logger` | `(line, violation) => void \| Promise<void>` | `undefined` | Custom log sink (falls back to captured native `console.error` if it throws or rejects) |
| `onViolation` | `(violation) => void \| Promise<void>` | `undefined` | Telemetry hook invoked on every violation (sync/async errors isolated) |
| `prepareStackTrace` | `"sanitize" \| "block" \| "allow"` | `"sanitize"` | How to handle V8 `Error.prepareStackTrace` |
| `blockStringTimers` | `boolean` | `true` | Block non-function `setTimeout` / `setInterval` callbacks |
| `blockShadowRealm` | `boolean` | `true` | Block `ShadowRealm` and `ShadowRealm.prototype.{evaluate,importValue}` |
| `blockWebAssembly` | `boolean` | `false` | Block `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` |
| `excludeViolationTypes` | `NoEvalViolationType[]` | `[]` | Violation types to skip |
| `allowCallers` | `NoEvalCallerAllowRule[]` | `[]` | Stack-trace allow-list (`match: "caller"` default prevents callback-trampoline bypasses; prefer anchored `RegExp` patterns like `/\/node_modules\/ajv\/dist\/compile\/index\.js$/`) |

---

## Runtime Compatibility

| Runtime | `no-eval/lock` / `installNoEval()` | `allowEvalAsync()` isolation |
| --- | :---: | :---: |
| Node.js 20 / 22 / 24 (ESM & CJS) | Full | Full (`AsyncLocalStorage`) |
| Bun | Full | Full (`AsyncLocalStorage`) |
| Deno | Full | Full (`AsyncLocalStorage`) |
| Browsers (`no-eval/browser`, zero `node:*`) | Full | Sync stack fallback |

## License

Apache-2.0
