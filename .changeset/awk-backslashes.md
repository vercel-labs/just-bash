---
"just-bash": patch
---

Keep the backslash when an `awk` `sub` or `gsub` replacement escapes a character other than `&` or `\`, and read `\\n` in a `-v` value as a backslash followed by `n`.
