---
"no-eval": minor
---

Add prototype-pollution hardening (`protoPollution`, default `"seal"` with opt-in `"strict"` and `"allow"`), default ESM `data:`/`blob:` dynamic import blocking (`blockDataImports`, default `true` via synchronous `module.registerHooks` on Node.js >= 22.15/24), and opt-in Node.js built-in module and native addon gating (`blockBuiltins`, supporting `DEFAULT_BLOCKED_BUILTINS`, per-package `allowPackages`, `process.getBuiltinModule`, `worker_threads.Worker({ eval: true })`, `process.dlopen`, and policy-downgrade checks).
