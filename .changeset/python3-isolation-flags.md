---
"just-bash": patch
---

Accept `python3` isolation flags `-I`, `-E`, `-s` and `-P`, alone or bundled (e.g. `-Ic`, `-IE`). The sandbox already provides the isolation these flags promise, so they run code normally instead of failing with `unrecognized option`.
