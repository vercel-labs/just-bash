---
"just-bash": patch
---

Fix `find -path` and `-ipath` not matching when the search root is a bare relative path (for example `find app -path "app/secrets" -prune`).
