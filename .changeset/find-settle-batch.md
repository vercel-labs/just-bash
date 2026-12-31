---
"just-bash": patch
---

Stop a command over a slow filesystem from leaving unhandled rejections behind, which end a Node process that has no handler. `find`, `grep`, `rg`, `tree`, `ls`, `tar`, and `xargs` run work in parallel batches through `Promise.all`, which fails on the first error and leaves the rest running. On a filesystem whose reads take real time, each of those settled after the command had returned, and the defense-in-depth box blocked the handler `Promise.all` had attached and re-raised its error. A traversal limit during `find` over a large directory tree on disk was enough. The dispatcher left one behind the same way for any command still reading when the cleanup grace after an abort or the execution deadline ran out.
