# @just-bash/vercel-drives

Buffered copy-on-write `IFileSystem` adapter for [`just-bash`](../just-bash) backed by [`@vercel/drives`](https://www.npmjs.com/package/@vercel/drives).

## Installation

```bash
npm install just-bash @just-bash/vercel-drives
```

## Quick Start

```typescript
import { Drive } from "@vercel/drives";
import { Bash } from "just-bash";
import { VercelDriveFs } from "@just-bash/vercel-drives";

// Pass an existing Drive (or drive.fs)
const drive = await Drive.get({ name: "my-drive" });
const fs = new VercelDriveFs({ drive, root: "/workspace" });

// Or open directly via Drive.get(...)
// const fs = await VercelDriveFs.open({ drive: "my-drive", root: "/workspace" });

const bash = new Bash({ fs, cwd: "/" });

await bash.exec('echo "hello" > notes.txt && cat notes.txt');

// Commit buffered writes/deletes to the drive in chunked batches
const { revision, opsApplied } = await fs.flush();
```

### Mounting with `MountableFs`

```typescript
import { Bash, InMemoryFs, MountableFs } from "just-bash";
import { VercelDriveFs } from "@just-bash/vercel-drives";

const driveFs = await VercelDriveFs.open({ drive: "shared-assets" });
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

- **Instant read-after-write consistency**: Local writes, directory mutations, and deletes land in an in-memory overlay and are promoted to the clean read cache on `flush()`, avoiding live `head` read lag.
- **Efficient remote I/O**: `readdir()` caches full child `stat` metadata so `ls -la`, `find`, and `stat` avoid N+1 RPCs.
- **Batched flush with large-file tar import**: `flush()` deduplicates deletes, skips default-mode implied directories, chunks `drive.fs.batch()` calls to `<= 50` ops and conservative body ceilings, packs files `> 3.5 MiB` with `modern-tar` for `drive.fs.import()`, and preserves unapplied dirty state on partial failures.
- **Defense-in-depth safe**: Remote `drive.fs` calls run inside `DefenseInDepthBox.runTrustedAsync` so `Bash({ defenseInDepth: true })` works seamlessly while untrusted commands remain blocked.
- **Default-deny symlinks & memory budgets**: `allowSymlinks` defaults to `false` (blocking symlink traversal with `EACCES`), and `maxMemoryBytes` (default 64 MiB) evicts clean cached remote file contents LRU-first while failing dirty overflows with `ENOSPC`.
