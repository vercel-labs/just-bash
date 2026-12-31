---
"just-bash": patch
---

awk loops and function calls now count against `maxWorkUnits`, stop at the execution deadline, and let an abort signal fire.
