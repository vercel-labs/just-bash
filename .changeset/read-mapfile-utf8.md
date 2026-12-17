---
"just-bash": patch
---

Decode UTF-8 in `read` and `mapfile`/`readarray`, as command substitution already does. They stored stdin byte by byte, so `é` came back out as `Ã©`. `read -n` and `read -N` now count a multibyte character once. Fixes #554.
