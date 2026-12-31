---
"just-bash": patch
---

Fix `find` failing with `invalid stderr accounting` when the dispatch boundary scrubs a host-like path such as `/workspace` from its stderr. `find` now reports its own error and exit status.
