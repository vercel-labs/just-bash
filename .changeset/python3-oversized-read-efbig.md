---
"just-bash": patch
---

Fix `python3` reporting `FileNotFoundError` when reading a host file larger than the 8 MiB worker-bridge result limit. Oversized reads now fail with `[Errno 22] File too large` instead of being indistinguishable from a missing file.
