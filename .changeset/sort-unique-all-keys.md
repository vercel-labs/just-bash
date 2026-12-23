---
"just-bash": patch
---

Compare every `-k` key in `sort -u`, so lines that differ only in a later key are no longer dropped. Without `-k`, `-u` now follows the sort options, so `sort -nu` treats `1` and `01` as equal.
