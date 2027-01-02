---
"just-bash": patch
---

Fix `invalid stdout accounting` (exit 126) when a command writes non-ASCII bytes to stdout and its stderr is redirected, for example `cat file missing 2>/dev/null`. The redirection layer now measures byte-shaped stdout by its byte length, as output accounting does elsewhere.
