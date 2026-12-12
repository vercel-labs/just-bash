---
"just-bash": patch
---

Optimize word and lexer scanning for character classes, extglobs, and braces to run in linear time using per-word memoization and per-span delimiter caches, avoiding quadratic/cubic rescans and repeated string flattening on long words with unterminated delimiters.
