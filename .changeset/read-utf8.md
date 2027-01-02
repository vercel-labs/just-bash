---
"just-bash": patch
---

`read` assigns non-ASCII input as text instead of raw bytes, and `-n`/`-N` count characters as bash does.
