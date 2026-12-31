---
"just-bash": patch
---

jq: read `"\\("` in a string literal as a backslash followed by a parenthesis instead of the start of an interpolation. Regular expressions such as `sub("\\(b\\)"; "X")` no longer fail with a parse error, and `"a\\(.x)"` is no longer silently evaluated.
