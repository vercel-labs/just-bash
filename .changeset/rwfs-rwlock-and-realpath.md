---
"just-bash": patch
---

Synchronize `ReadWriteFs` reads with overlapping-root mutations via a fair readers-writer lock, validate `mv` symlink targets before renaming, reject non-regular special-file reads without blocking, and use native `realpathSync` with component-by-component path resolution in `ReadWriteFs` and `OverlayFs`.
