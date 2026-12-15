---
"just-bash": patch
---

Fix `js-exec` stopping CPU-heavy scripts early with exit 124. The CPU budget now matches the time left in `maxJsTimeoutMs`, after subtracting time spent in the queue. The outer `maxExecutionTimeMs` can still end the command sooner. The runtime caps a timeout at 2,147,483,647 ms, even for `Infinity`.

Two guests on separate default in-memory filesystems can run at once when worker capacity allows. Guests sharing a filesystem or using custom storage still wait their turn.
