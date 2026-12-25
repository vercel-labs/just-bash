# no-eval

## 0.1.0

### Minor Changes

- [#831](https://github.com/vercel-labs/just-bash/pull/831) [`966635b`](https://github.com/vercel-labs/just-bash/commit/966635b44d1e937c946053723ef880697740e034) Thanks [@cramforce](https://github.com/cramforce)! - Initial release of `no-eval`: zero-dependency runtime defense-in-depth blocking `eval`, `Function` constructors, `.constructor` gadget chains, string timers, and `ShadowRealm` (plus opt-in V8 `Error.prepareStackTrace` `CallSite` sanitization and `WebAssembly` blocking), with alertable `[NO_EVAL_VIOLATION]` JSON logging, capability-scoped `allowEval` opt-out, minimal `allowCallers` rules, and Node/Browser ESM & CJS builds.
