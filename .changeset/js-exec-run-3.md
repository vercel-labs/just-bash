---
"just-bash": patch
---

Use `run` 3.0.0 for `js-exec`, preserving guest error locations and exit status 124 for timeouts. Each invocation now starts a native process. Linux hosts need Bubblewrap and user and network namespaces, and bundles must include the platform executable.
