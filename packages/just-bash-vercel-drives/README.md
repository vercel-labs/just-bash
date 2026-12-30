# @just-bash/vercel-drives

Buffered copy-on-write `IFileSystem` adapter for [`just-bash`](../just-bash) backed by [`@vercel/drives`](https://www.npmjs.com/package/@vercel/drives) (`>= 1.3.3`, which exposes `drive.fs`) or any compatible `DriveFsLike` client.

**Node.js ESM only.** `@just-bash/vercel-drives` itself runs on Node.js 20.19 or later with an injected `DriveFsLike` client; using the public `@vercel/drives` SDK (`>= 1.3.3`) requires **Node.js 22.19 or later**. Pass a `Drive` instance from `@vercel/drives`, `drive.fs`, or any custom `DriveFsLike` client (directly or wrapped as `{ fs: client }`). The adapter uses the Node entry point of `just-bash` for defense in depth.

## Installation

```bash
npm install just-bash @just-bash/vercel-drives @vercel/drives
```

## Quick Start

```typescript
import { Drive } from "@vercel/drives";
import { Bash } from "just-bash";
import { VercelDriveFs } from "@just-bash/vercel-drives";

const drive = await Drive.getOrCreate({ name: "my-drive" });
const fs = new VercelDriveFs({ drive, root: "/workspace" });
const bash = new Bash({ fs, cwd: "/" });

await bash.exec('echo "hello" > notes.txt && cat notes.txt');
await fs.flush();
```

### Mounting with `MountableFs`

```typescript
import { Bash, InMemoryFs, MountableFs } from "just-bash";
import { type DriveFsLike, VercelDriveFs } from "@just-bash/vercel-drives";

async function listNotes(drive: DriveFsLike) {
  const driveFs = new VercelDriveFs({ drive });
  const fs = new MountableFs({
    base: new InMemoryFs(),
    mounts: [{ mountPoint: "/mnt/drive", filesystem: driveFs }],
  });

  const bash = new Bash({ fs, cwd: "/mnt/drive" });
  return bash.exec("ls -la && cat README.md");
}
```

### Read-Only Snapshots & Preloading

```typescript
// Snapshots (ref !== "head") automatically enforce read-only mode (EROFS on writes/flush)
const snapshotFs = new VercelDriveFs({ drive, ref: "snap_abc123" });

// Warm metadata + directory caches in a single paginated recursive listing before globbing
await snapshotFs.preload();
```

## Key Properties

- **Read-after-write consistency**: Until commit, acknowledged writes stay in the local overlay and count toward `maxMemoryBytes`. After commit, `flush()` moves them into the clean cache. Listings merge committed changes with remote siblings until `invalidateCache()` or `cacheTtlMs` expiry. If flushed contents have been evicted and the remote read still returns different bytes, the adapter reports `ESTALE`.
- **Ordering, partial failures, and crash semantics**: Mutations and flushes run in call order. `flush()` is not atomic across chunks or stages: if the process crashes or a request fails mid-flush, earlier batches remain pending on `head`, and the drive or the next `flush()` from any client can commit them—so partial changes can land, and `ifRevision`-guarded writes are rejected by the server until pending writes are flushed. On the same adapter instance, a failed flush leaves `hasPendingChanges()` true; retry `flush()` **without** `ifRevision` to send remaining operations and commit without replaying acknowledged writes (already-deleted `rm` operations returning `ENOENT` are treated as done). Clean moves of unmodified remote entries use server-side `rename()` when the client provides it; moves with local edits copy before deleting the source, so interruption can leave both copies. Split cyclic overlay moves across flushes.
- **Unsupported operations**: The adapter rejects hard links, symbolic link writes, changes to existing directory modes, and timestamp changes. Atomic exclusive creation is unavailable; commands such as `mktemp` fail instead of staging a non-atomic write.
- **Efficient remote I/O**: `readdir()` caches full child `stat` metadata so `ls -la`, `find`, and `stat` avoid N+1 RPCs.
- **Batched flush with per-file large-file tar import**: `flush()` deduplicates deletes, skips default-mode implied directories, and batches up to 50 operations per call. Clients with `batch()` also need `flush()` to recover acknowledged writes after a failed commit. Files over 3.5 MiB require `import()` and are uploaded one tar archive per file to keep peak archive memory bounded.
- **Trusted client required**: Supply a `DriveFsLike` implementation you trust. The adapter invokes client methods and iterates directory listings through `DefenseInDepthBox.runTrustedAsync`.
- **Default-deny symlinks & memory budgets**: `allowSymlinks` defaults to `false` (blocking symlink traversal with `EACCES`), and `maxMemoryBytes` (default 64 MiB) evicts clean cached remote file contents LRU-first while failing dirty overflows with `ENOSPC`.
