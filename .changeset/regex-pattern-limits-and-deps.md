---
"just-bash": patch
---

Upgrade `re2js` to `^2.10.0` and `fast-xml-parser` to `^5.12.1`, cap compiled regex pattern length at 16 KiB by default, switch `UserRegex` to the public `resetMatcherInput` API and targeted escape translation, make glob-to-regex bracket/extglob scanning linear, and propagate `ExecutionLimitError` across regex callers.
