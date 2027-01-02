---
"just-bash": patch
---

Keep the leading slash in `ReadWriteFs.realpath()` when the root is `/`. The same canonical-to-virtual conversion now covers `cp` and readlink targets, so paths under a filesystem root stay absolute. With symlinks disallowed, a root that is a symlink to `/` now accepts its children instead of rejecting them. `/` itself is now readable when the root is a symlink.
