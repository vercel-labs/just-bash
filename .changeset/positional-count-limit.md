---
"just-bash": patch
---

Throw `ExecutionLimitError` when `$#` is above `maxArrayElements`, so a host seeded `$#` can no longer make `shift`, function calls or positional expansion like `$*` and `"$@"` hang or crash.
