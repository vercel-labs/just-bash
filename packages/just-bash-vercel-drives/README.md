# @just-bash/vercel-drives

Buffered copy-on-write `IFileSystem` adapter for [`just-bash`](../just-bash) and a compatible `DriveFsLike` client.

**Node.js ESM only.** Inject a filesystem client on Node.js 20.19 or later. The adapter uses the Node entry point of `just-bash` for defense in depth. It does not support browser or Edge bundles.

`VercelDriveFs.open({ drive: "name" })` loads `@vercel/drives` and calls `Drive.get`. This requires an SDK that exposes `drive.fs`. The SDK removed that API in 1.2.1. Version 1.2.9 requires Node.js 22.19 or later and **cannot be used with `open()`**. Use the constructor with a compatible client instead. Package managers enforcing strict engine checks may require Node.js 22.19 even for installation.

## Installation

```bash
npm install just-bash @just-bash/vercel-drives
```

## Quick Start

```typescript
import { Bash } from "just-bash";
import { type DriveFsLike, VercelDriveFs } from "@just-bash/vercel-drives";

async function saveNotes(drive: DriveFsLike) {
  const fs = new VercelDriveFs({ drive, root: "/workspace" });
  const bash = new Bash({ fs, cwd: "/" });
  await bash.exec('echo "hello" > notes.txt && cat notes.txt');
  return fs.flush();
}
```

### Mounting with `MountableFs`

```typescript
import { Bash, InMemoryFs, MountableFs } from "just-bash";
import { VercelDriveFs } from "@just-bash/vercel-drives";

const driveFs = new VercelDriveFs({ drive });
const fs = new MountableFs({
  base: new InMemoryFs(),
  mounts: [{ mountPoint: "/mnt/drive", filesystem: driveFs }],
});

const bash = new Bash({ fs, cwd: "/mnt/drive" });
await bash.exec("ls -la && cat README.md");
```

### Read-Only Snapshots & Preloading

```typescript
// Snapshots (ref !== "head") automatically enforce read-only mode (EROFS on writes/flush)
const snapshotFs = new VercelDriveFs({ drive, ref: "snap_abc123" });

// Warm metadata + directory caches in a single paginated recursive listing before globbing
await snapshotFs.preload();
```

## Key Properties

- **Read-after-write consistency**: `flush()` promotes confirmed mutations into the clean cache. Listings merge those changes with remote siblings until `invalidateCache()` or `cacheTtlMs` expiry. File contents can also be evicted under memory pressure.
- **Ordering and retries**: Mutations and flushes run in call order. A failed commit leaves `hasPendingChanges()` true. Retry `flush()` to commit acknowledged operations without replaying them. Moves commit copied data before removing the source, so interruption can leave both copies. Split cyclic moves across flushes.
- **Timestamps**: `utimes()` throws `ENOTSUP` because the filesystem API has no timestamp setter. Commands such as `touch` can create a file and then report this error.
- **Efficient remote I/O**: `readdir()` caches full child `stat` metadata so `ls -la`, `find`, and `stat` avoid N+1 RPCs.
- **Batched flush with large-file tar import**: `flush()` deduplicates deletes, skips default-mode implied directories, chunks `drive.fs.batch()` calls to `<= 50` ops and conservative body ceilings, packs files `> 3.5 MiB` with `modern-tar` for `drive.fs.import()`, and preserves unapplied dirty state on partial failures.
- **Defense-in-depth safe**: Remote `drive.fs` calls run inside `DefenseInDepthBox.runTrustedAsync` so `Bash({ defenseInDepth: true })` works seamlessly while untrusted commands remain blocked.
- **Default-deny symlinks & memory budgets**: `allowSymlinks` defaults to `false` (blocking symlink traversal with `EACCES`), and `maxMemoryBytes` (default 64 MiB) evicts clean cached remote file contents LRU-first while failing dirty overflows with `ENOSPC`.
