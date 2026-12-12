---
"just-bash": patch
---

Optimize parser, lexer, glob/pattern, regex, and command scanners to run in linear time:
- Share compact typed-array delimiter caches across `parseWordParts` (including recursive brace items) and memoize `findCharacterClassEnd`, `findExtglobClose`, `findSquareBracketClose`, and `tryParseBraceExpansion`.
- Cache span scans for extglobs, braces, and `((` disambiguation in `Lexer`, convert `looksLikeNestedSubshells` to an iterative loop, and avoid repeated string flattening in `Lexer.readWord()`.
- Eliminate quadratic/cubic rescans and enforce upfront pattern-length/edit bounds in `conditionals.ts` (`[[ =~ ]]`), `shell/glob.ts`, `shell/glob-to-regex.ts`, `interpreter/expansion/{pattern,pattern-expansion,prompt}.ts`, `regex/user-regex.ts`, `commands/search-engine/regex.ts`, `commands/sed/{sed-regex,executor}.ts`, `commands/rg/{gitignore,rg-search}.ts`, and `commands/diff/format.ts`.
