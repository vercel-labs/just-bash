---
"just-bash": patch
---

Command substitutions inside `$(( ))` now run in the current shell, so they see its working directory, only its exported environment, and set `$?`.
