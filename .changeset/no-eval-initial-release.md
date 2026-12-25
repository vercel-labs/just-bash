---
"no-eval": minor
---

Initial release of `no-eval`: zero-dependency runtime defense-in-depth blocking `eval`, `Function` constructors, `.constructor` gadget chains, string timers, and `ShadowRealm` (plus opt-in V8 `Error.prepareStackTrace` `CallSite` sanitization and `WebAssembly` blocking), with alertable `[NO_EVAL_VIOLATION]` JSON logging, capability-scoped `allowEval` opt-out, minimal `allowCallers` rules, and Node/Browser ESM & CJS builds.
