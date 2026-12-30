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

1. **Not a sandbox once an attacker already has arbitrary JS execution**: Inside Node.js, arbitrary JS may still have ambient access to other Node built-ins and OS-level process APIs (such as `node:fs`, `process.execve`, or silencing stderr via `process.stderr.write = () => true` / `fs.closeSync(2)`), or to built-ins when `blockBuiltins` is not enabled. Use OS/container/microVM isolation for untrusted code execution.
2. **Language syntax & Node.js version coverage**: Lexical direct `eval("...")` (unaliased identifier in call position) is handled by the JS engine without reading `globalThis.eval`. Full ESM `data:`/`blob:` and built-in gating requires Node.js `>= 22.15` / `24` (synchronous `module.registerHooks`); on Node.js `< 22.15` (including `20.x`), `no-eval` provides CJS `Module._load`, `process.getBuiltinModule`, `worker_threads.Worker`, and `process.dlopen` coverage only — inspect `handle.getPatchFailures()` at startup if you need to assert that loader hooks installed on the current runtime. Note that `module.registerHooks({ load })` transform hooks delegating to `nextLoad()` and file-based `module.register("./loader.mjs")` async loader threads remain available for telemetry/transpilers unless `"module"` is blocked via `blockBuiltins`. Always pair `no-eval` with `--disallow-code-generation-from-strings` and strict CSP without `'unsafe-eval'`.
3. **Code running before `no-eval` installs**: Any module evaluated before `no-eval` can cache raw intrinsics or pre-load Node built-in modules. Always load `no-eval` first (line 1 of `instrumentation.ts` or `node --import no-eval/lock`).
4. **Dynamic-scope `allowEval` / `allowEvalAsync`**: Opt-outs grant ambient permission for the dynamic extent of the callback; if attacker JS has already mutated built-in prototypes invoked inside that callback (such as `Promise.prototype.then` or `Array.prototype.join`), those hooks execute with the callback's opt-out. Keep opt-outs narrow and prefer `no-eval/lock` (`allowOptOut: false`) whenever possible.
5. **Prototype-pollution sealing scope**: Default `protoPollution: "seal"` calls `Object.seal(Object.prototype)`, blocking all new properties and deletions on `Object.prototype` (native V8 speed, zero override mistake), while leaving existing `Object.prototype` methods writable for compatibility (`req.__proto__ = ...`, `o.toString = fn`). Enable `protoPollution: "strict"` if you also want to block `Object.prototype.__proto__` setter mutations and overwrites of core `Object.prototype` methods.
6. **`allowPackages` package identity**: `allowPackages` derives package identity from the normalized filesystem path after the last `/node_modules/` segment using authentic V8 `CallSite` frames — it resists JS caller spoofing (`module.filename`, `createRequire`, `module.require.call`, `Module._load`, `..` traversal, `//# sourceURL=`), but is forgeable by an attacker who already has arbitrary `node:fs` write access (which is already outside `no-eval`'s single-realm defense-in-depth model).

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
| `Object.prototype` new properties / deletions (`({}).__proto__.x = ...`, `Object.defineProperty(Object.prototype, ...)`) | Yes (`protoPollution: "seal"`) | Native `TypeError` (or `"proto_pollution"` in `"strict"` mode) |
| `obj.__proto__ = ...` & overwriting core `Object.prototype` methods (`toString`, `constructor`, ...) | Opt-in (`protoPollution: "strict"`) | `"proto_pollution"` |
| Dynamic `import("data:...")` / `import("blob:...")`, `module.register("data:...")`, synthetic `registerHooks` `load()`, & `Worker` `data:`/`execArgv`/`NODE_OPTIONS` (Node.js `>= 22.15` / `24`) | Yes (`blockDataImports`) | `"data_import"` |
| `worker_threads.Worker(code, { eval: true })` & eval flags (`-e`/`--eval`/`-p`/`--print`) in `Worker` `execArgv`/`NODE_OPTIONS` | Yes (`blockWorkerEval`) | `"builtin_module"` |
| Node.js built-ins (`vm`, `child_process`, `worker_threads`, `inspector`, `inspector/promises`, `repl` + subpaths) via ESM `import()`, CJS `require()`, & `process.getBuiltinModule()` | Opt-in (`blockBuiltins`) | `"builtin_module"` |
| Native `.node` addons via `process.dlopen` | Opt-in (`blockBuiltins: { blockNativeAddons: true }`) | `"native_addon"` |
| V8 `Error.prepareStackTrace` `CallSite.getFunction()` / `getThis()` | Opt-in (`prepareStackTrace: "sanitize"` or `"block"`) | `"error_prepare_stack_trace"` |
| `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` | Opt-in (`blockWebAssembly: true`) | `"webassembly"` |
| Overwriting or deleting locked globals/accessors (`configurable: false`) | Yes | `"tamper_attempt"` (or native `TypeError`) |

Legitimate `setTimeout(() => ..., ms)`, `new Proxy(...)`, `Object.defineProperty(myObj, ...)`, `Object.freeze(myObj)`, `o.toString = fn`, `Foo.prototype.constructor = Foo`, `new Error().stack`, `async/await`, generators, and classes continue working with zero hot-path overhead on ordinary objects.

### Prototype-Pollution Hardening (`protoPollution`)

- **`"seal"` (default)**: Calls captured `Object.seal(Object.prototype)` in enforcing mode. Blocks all new properties (`({}).__proto__.shell = ...`, `({}).constructor.prototype.env = ...`, `Object.defineProperty(Object.prototype, ...)`) and deletions in V8 C++ at `1.00x` native speed with zero override mistake (`const o = {}; o.toString = fn`, `Foo.prototype.constructor = Foo`, and `req.__proto__ = proto` keep working natively). Note that `"seal"` is skipped in `auditMode: true` (staying observational without sealing `Object.prototype`), so audit runs will not log `Object.prototype` extension attempts prior to enabling enforcing `"seal"` mode.
- **`"strict"` (opt-in)**: Wraps `Object.prototype.__proto__` setter and installs override-mistake-safe accessors on core `Object.prototype` methods (`constructor`, `toString`, `valueOf`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__`) before sealing `Object.prototype`. Emits `[NO_EVAL_VIOLATION]` with `type: "proto_pollution"`. Because JS setters on `Object.prototype` add overhead when assigning properties like `o.toString = fn`, `"strict"` is opt-in.
- **`"allow"`**: Leaves `Object.prototype` untouched.

### Node.js Built-in Module & Native Addon Gating (`blockBuiltins`)

`blockWorkerEval` is enabled **by default** (`blockWorkerEval: true` in `1.0.0`), blocking `new Worker(code, { eval: true })` and eval flags (`-e`/`--eval`/`-p`/`--print`) in `Worker` `execArgv`/`NODE_OPTIONS` while leaving legitimate file-based `worker_threads` (Next.js Turbopack, `undici`, `pino`, `dd-trace`, `import-in-the-middle`) working out of the box.

For stricter environments, opt into `blockBuiltins` to gate high-risk Node.js built-ins (`DEFAULT_BLOCKED_BUILTINS` and their subpaths, such as `node:inspector/promises`) across ESM `import()`, CJS `require()`, `process.getBuiltinModule()`, and opt-in `process.dlopen`:

```ts
import { installNoEval } from "no-eval";

installNoEval({
  blockBuiltins: {
    // Defaults to DEFAULT_BLOCKED_BUILTINS:
    // ["vm", "child_process", "worker_threads", "inspector", "inspector/promises", "repl"]
    allowPackages: [
      { package: "pino", builtins: ["worker_threads"] },
      { package: "thread-stream", builtins: ["worker_threads"] },
      { package: /^@my-org\//, builtins: ["child_process"] },
    ],
    blockNativeAddons: true,
    blockWorkerEval: true,
  },
});
```

> **Upgrading from `0.1.0` to `1.0.0` (breaking safe-by-default changes)**:
> `installNoEval()` and `no-eval/lock` now enable `protoPollution: "seal"`, `blockDataImports: true`, and `blockWorkerEval: true` by default, while `blockBuiltins` remains opt-in (`false` by default) for drop-in compatibility with frameworks and telemetry SDKs. Pass `protoPollution: "allow"`, `blockDataImports: false`, or `blockWorkerEval: false` to opt out.

- Uses synchronous `module.registerHooks({ resolve })` on Node.js `>= 22.15` / `24` (intercepting both ESM and CJS) with a CJS `Module._load` fallback on Node.js `< 22.15` (check `handle.getPatchFailures()` to detect missing ESM loader coverage on older runtimes).
- `allowPackages` attributes each import to the **direct importing package** extracted from the last `/node_modules/` segment (supporting standard, scoped `@scope/pkg`, and pnpm `.pnpm/.../node_modules/<pkg>/` layouts). Because this is often a transitive dependency (for example `thread-stream` for `pino`, or `detect-libc` for `sharp`), run with `auditMode: true` first to observe exact package names before enforcing. Prefer exact package strings or anchored `RegExp` patterns.
- `blockWorkerEval` (top-level option, default `true`) blocks `new Worker(code, { eval: true })` and eval flags in `Worker` `execArgv` / `NODE_OPTIONS` while letting ordinary file-path `new Worker("./worker.js")` pass through.
- `proto_pollution`, `data_import`, `builtin_module`, and `native_addon` are excluded from default `allowEval()` / `allowCallers` permissions unless explicitly listed in `{ types: [...] }`.

---

## API Reference

### Exports

- `installNoEval(options?: InstallNoEvalOptions): NoEvalLockHandle`
- `isNoEvalLocked(): boolean`
- `NoEvalViolationError` (`error.violation: NoEvalViolation`)
- `DEFAULT_BLOCKED_BUILTINS` (`readonly ["vm", "child_process", "worker_threads", "inspector", "inspector/promises", "repl"]`)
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
| `prepareStackTrace` | `"allow" \| "sanitize" \| "block"` | `"allow"` | How to handle V8 `Error.prepareStackTrace` (`"allow"` keeps `new Error().stack` at 1.00x native speed; opt into `"sanitize"` or `"block"` for strict CallSite hardening) |
| `blockStringTimers` | `boolean` | `true` | Block non-function `setTimeout` / `setInterval` callbacks |
| `blockShadowRealm` | `boolean` | `true` | Block `ShadowRealm` and `ShadowRealm.prototype.{evaluate,importValue}` |
| `blockWebAssembly` | `boolean` | `false` | Block `WebAssembly.compile*` / `instantiate*` / `Module` / `Instance` |
| `protoPollution` | `"allow" \| "seal" \| "strict"` | `"seal"` | `Object.prototype` hardening (`"seal"` calls `Object.seal(Object.prototype)` at `1.00x` native V8 speed; `"strict"` adds `__proto__` setter and core method guards; `"allow"` disables) |
| `blockDataImports` | `boolean` | `true` | Block dynamic `import("data:...")` / `import("blob:...")`, `module.register("data:...")`, synthetic `registerHooks` `load()`, and `Worker` `data:`/`NODE_OPTIONS` on Node.js `>= 22.15` / `24` |
| `blockWorkerEval` | `boolean` | `true` | Block `new worker_threads.Worker(code, { eval: true })` and eval flags (`-e`/`--eval`/`-p`/`--print`) in `Worker` `execArgv` / `NODE_OPTIONS` without blocking file-based `worker_threads` |
| `blockBuiltins` | `boolean \| NoEvalBuiltinName[] \| NoEvalBuiltinsOptions` | `false` | Opt-in Node.js built-in module gating (`true` for `DEFAULT_BLOCKED_BUILTINS` + subpaths, an array to narrow, or `{ modules, allowPackages, blockNativeAddons, blockWorkerEval }`) |
| `excludeViolationTypes` | `NoEvalViolationType[]` | `[]` | Violation types to skip |
| `allowCallers` | `NoEvalCallerAllowRule[]` | `[]` | Stack-trace allow-list (`match: "caller"` default prevents callback-trampoline bypasses; prefer anchored `RegExp` patterns like `/\/node_modules\/ajv\/dist\/compile\/index\.js(?::\d+:\d+)?$/`) |

---

## Runtime Compatibility

| Runtime | `no-eval/lock` / `installNoEval()` | `allowEvalAsync()` isolation |
| --- | :---: | :---: |
| Node.js 20 / 22 / 24 (ESM & CJS) | Full | Full (`AsyncLocalStorage`) |
| Bun | Full | Full (`AsyncLocalStorage`) |
| Deno | Full | Full (`AsyncLocalStorage`) |
| Browsers (`no-eval/browser`, zero `node:*`) | Full | Sync `allowEval()` only (`allowEvalAsync()` throws) |

## License

Apache-2.0
