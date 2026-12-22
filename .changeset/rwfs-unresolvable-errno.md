---
"just-bash": patch
---

`ReadWriteFs` now reports `ENOTDIR`, `EACCES` or `ELOOP` for a path inside the root that the OS refuses to resolve, instead of saying it resolves outside the sandbox.
