---
"just-bash": patch
---

Accept `python3` isolation flags `-I`, `-E`, `-s` and `-P`, alone or bundled (e.g. `-Ic`, `-IE`). These are compatibility no-ops: they do not enable CPython's isolated mode or change `sys.flags`, `PYTHONBREAKPOINT` handling, or `sys.path`. Python code can still modify `sys.path` at runtime.
