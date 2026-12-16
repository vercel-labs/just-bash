---
"just-bash": patch
---

Make `read` and `mapfile`/`readarray` treat an empty stdin from their own redirect or a pipe as EOF instead of reading the enclosing loop or group stdin, and decode their input as UTF-8 so multibyte text is stored as characters. `read -d` and `mapfile -d` now split on the first byte of a multibyte delimiter, as in bash.
