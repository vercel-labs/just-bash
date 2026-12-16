---
"just-bash": patch
---

Fix `jq` assignment through parenthesized path expressions writing to the document root instead of the selected element (e.g. `(.rows[] | select(.id == "a")).s = "y"` silently added a top-level `"s"` key). Updates through parenthesized pipes of static paths now apply at the selected location, and assignment through filters that cannot be resolved to static paths yet (`select()`, `map()`, `first()`, `getpath()`, …) fails with an error (exit code 5) instead of corrupting the document.
