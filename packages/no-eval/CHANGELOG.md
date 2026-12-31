# no-eval

## 1.0.0

### Major Changes

- [#849](https://github.com/vercel-labs/just-bash/pull/849) [`884ae98`](https://github.com/vercel-labs/just-bash/commit/884ae9874129867111a95c4787b3f6425f2a78aa) Thanks [@cramforce](https://github.com/cramforce)! - Breaking safe-by-default hardening release (`1.0.0`):

  - **Prototype-pollution hardening (`protoPollution`, default `"seal"`)**: seals `Object.prototype` at `1.00x` native V8 speed with zero override mistake by default; adds opt-in `"strict"` mode (guarding `Object.prototype.__proto__` setter and all 11 core/legacy `Object.prototype` methods with override-mistake-safe accessors) and `"allow"` to opt out.
  - **ESM `data:` / `blob:` import blocking (`blockDataImports`, default `true`)**: blocks dynamic `import("data:...")` / `import("blob:...")` (including WHATWG URL control-character variants), `module.register("data:...")` / `module.register("blob:...")`, LIFO `module.registerHooks` rewrites and synthetic `load()` source synthesis, and `worker_threads.Worker` `data:` URLs / `execArgv` / `NODE_OPTIONS` on Node.js `>= 22.15` / `24`.
  - **Worker eval blocking (`blockWorkerEval`, default `true`)**: blocks `new worker_threads.Worker(code, { eval: true })` and eval flags (`-e`/`--eval`/`-p`/`--print`) in `Worker` `execArgv` / inherited `process.execArgv` / `NODE_OPTIONS` by default without blocking legitimate file-based `worker_threads` usage. Note: libraries that spawn inline eval workers (such as `fflate`'s async API) require `blockWorkerEval: false` or an `allowEval({ types: ["builtin_module"] })` / `allowCallers` opt-out.
  - **Opt-in Node.js built-in module & native addon gating (`blockBuiltins`, default `false`)**: pass `blockBuiltins: true`, a module list, or `{ modules, allowPackages, blockNativeAddons, blockWorkerEval }` to gate `DEFAULT_BLOCKED_BUILTINS` (`vm`, `child_process`, `worker_threads`, `inspector`, `inspector/promises`, `repl` and their subpaths) across ESM `import()`, CJS `require()`, `process.getBuiltinModule()`, and opt-in `process.dlopen`, with authentic V8 `CallSite`-verified per-package `allowPackages` and policy-downgrade checks. Pass `protoPollution: "allow"`, `blockDataImports: false`, or `blockWorkerEval: false` to opt out of the new defaults.

## 0.1.0

### Minor Changes

- [#831](https://github.com/vercel-labs/just-bash/pull/831) [`966635b`](https://github.com/vercel-labs/just-bash/commit/966635b44d1e937c946053723ef880697740e034) Thanks [@cramforce](https://github.com/cramforce)! - Initial release of `no-eval`: zero-dependency runtime defense-in-depth blocking `eval`, `Function` constructors, `.constructor` gadget chains, string timers, and `ShadowRealm` (plus opt-in V8 `Error.prepareStackTrace` `CallSite` sanitization and `WebAssembly` blocking), with alertable `[NO_EVAL_VIOLATION]` JSON logging, capability-scoped `allowEval` opt-out, minimal `allowCallers` rules, and Node/Browser ESM & CJS builds.
