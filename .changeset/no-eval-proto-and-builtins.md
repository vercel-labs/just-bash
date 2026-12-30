---
"no-eval": major
---

Breaking safe-by-default hardening release (`1.0.0`):

- **Prototype-pollution hardening (`protoPollution`, default `"seal"`)**: seals `Object.prototype` at native V8 speed with zero override mistake by default; adds opt-in `"strict"` mode (guarding `Object.prototype.__proto__` setter and all 11 core/legacy `Object.prototype` methods with override-mistake-safe accessors) and `"allow"` to opt out.
- **ESM `data:` / `blob:` import blocking (`blockDataImports`, default `true`)**: blocks dynamic `import("data:...")` / `import("blob:...")` (including WHATWG URL control-character variants), `module.register("data:...")`, LIFO `module.registerHooks` rewrites and synthetic `load()` source synthesis, and `worker_threads.Worker` `data:` URLs / `execArgv` / `NODE_OPTIONS` on Node.js `>= 22.15` / `24`.
- **Node.js built-in module & native addon gating (`blockBuiltins`, default `true`)**: blocks `DEFAULT_BLOCKED_BUILTINS` (`vm`, `child_process`, `worker_threads`, `inspector`, `inspector/promises`, `repl` and their subpaths) across ESM `import()`, CJS `require()`, `process.getBuiltinModule()`, and `worker_threads.Worker({ eval: true })` / `execArgv` / `NODE_OPTIONS` by default, with authentic V8 `CallSite`-verified per-package `allowPackages`, opt-in `blockNativeAddons` (`process.dlopen`), and policy-downgrade checks. Pass `blockBuiltins: false`, `protoPollution: "allow"`, or `blockDataImports: false` to opt out.
