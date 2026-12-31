---
"just-bash": patch
---

Let `maxExecutionTimeMs` and an `AbortSignal` stop a single command that reads many files from an in-memory filesystem. Such a command never gave the host event loop a turn, so no timer could fire until it was done. Filesystem calls now give it one after 50 ms without a turn.
