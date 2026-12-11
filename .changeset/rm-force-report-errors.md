---
"just-bash": patch
---

`rm -f` now hides only "no such file" (`ENOENT`) and "not a directory" (`ENOTDIR`) failures, as GNU rm does. Other filesystem errors, such as `EACCES` or `EIO`, are reported as `rm: cannot remove '<path>': <reason>` with exit code 1. Known errno values are reported with their standard reason text.
