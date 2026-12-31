---
"just-bash": patch
---

`touch` no longer creates missing parent directories: like bash, it fails with "No such file or directory" when the parent is absent and "Not a directory" when it is a file. The other operands are still created, and `-c` stays silent.
