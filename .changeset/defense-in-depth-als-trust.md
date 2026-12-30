---
"just-bash": patch
---

Scope `DefenseInDepthBox` trusted execution strictly to the active `AsyncLocalStorage` store (`store.trusted === true && !store.forceUntrusted`), execute untrusted custom commands inside `runUntrustedAsync`, and cache forced-untrusted contexts per execution.
