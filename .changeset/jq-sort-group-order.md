---
"just-bash": patch
---

Fix jq `group_by` and `unique` to return their results in key order, and make `sort_by`, `group_by`, `unique_by`, `min_by` and `max_by` use every output of the key expression, so `sort_by(.a, .b)` orders by `.a` and then `.b`. Also order `nan` before other numbers, as jq does, and compare strings with unpaired surrogates consistently.
