---
"just-bash": patch
---

Export `DirentEntry`, `ReadFileOptions`, and `WriteFileOptions` from the root and browser entrypoints so external filesystem adapters can implement `IFileSystem` cleanly, and tighten `DefenseInDepthBox` trusted-scope isolation so `runTrusted` / `runTrustedAsync` trust is scoped strictly to the active `AsyncLocalStorage` store while untrusted custom commands execute inside `runUntrustedAsync`.
