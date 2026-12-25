---
"just-bash": patch
---

Treat `grep` file operands as literal names. The shell has already expanded globs, so `grep` no longer expands `*`, `?` and `[` a second time, which made it skip a file such as `a [x].txt` or search a different one. A quoted or unmatched pattern is now a missing file, as in GNU grep.
