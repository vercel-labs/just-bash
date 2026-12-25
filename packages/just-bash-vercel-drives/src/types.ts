/**
 * Structural interfaces for clients supplied to the adapter.
 */

export interface DriveFsStatLike {
  /** Absolute path on the drive, e.g. `"/notes/todo.txt"`. */
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  /** Permission bits, e.g. `0o644` or `0o755`. */
  mode: number;
  /** Modification time in milliseconds since Unix epoch. */
  mtime: number;
  /** Present when `type === "symlink"`. */
  linkTarget?: string | undefined;
}

export interface DriveFsFlushResultLike {
  revision: string | null;
}

export interface DriveFsCapabilitiesLike {
  writable: boolean;
  maxFileSize: number;
}

export type DriveFsBatchOpLike =
  | {
      op: "writeFile";
      path: string;
      data: string | Uint8Array;
      mode?: number | undefined;
    }
  | {
      op: "mkdir";
      path: string;
      recursive?: boolean | undefined;
      mode?: number | undefined;
    }
  | { op: "rm"; path: string; recursive?: boolean | undefined }
  | { op: "rename"; oldPath: string; newPath: string };

export type DriveFsReaddirResultLike =
  | (AsyncIterable<DriveFsStatLike> & {
      entries?: readonly DriveFsStatLike[] | undefined;
      toArray?: (() => Promise<DriveFsStatLike[]>) | undefined;
    })
  | {
      entries: readonly DriveFsStatLike[];
      toArray?: (() => Promise<DriveFsStatLike[]>) | undefined;
    }
  | {
      toArray: () => Promise<DriveFsStatLike[]>;
      entries?: readonly DriveFsStatLike[] | undefined;
    };

export interface DriveFsLike {
  stat(
    path: string,
    options?: { ref?: string | undefined; signal?: AbortSignal | undefined },
  ): Promise<DriveFsStatLike>;
  readdir(
    path?: string,
    options?: {
      ref?: string | undefined;
      recursive?: boolean | undefined;
      limit?: number | undefined;
      cursor?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<DriveFsReaddirResultLike>;
  readFile(
    path: string,
    options?: {
      ref?: string | undefined;
      encoding?: "utf8" | "utf-8" | null | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<string | Uint8Array>;
  writeFile?(
    path: string,
    data: string | Uint8Array,
    options?: {
      mode?: number | undefined;
      ifRevision?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<void>;
  mkdir?(
    path: string,
    options?: {
      recursive?: boolean | undefined;
      mode?: number | undefined;
      ifRevision?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<void>;
  rm?(
    path: string,
    options?: {
      recursive?: boolean | undefined;
      ifRevision?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<void>;
  rename?(
    oldPath: string,
    newPath: string,
    options?: {
      ifRevision?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<void>;
  /** Batched mutations require standalone `flush()` to recover partial batches. */
  batch?(
    ops: DriveFsBatchOpLike[],
    options?: {
      ifRevision?: string | undefined;
      flush?: boolean | undefined;
      signal?: AbortSignal | undefined;
    },
    // biome-ignore lint/suspicious/noConfusingVoidType: structural interface accepts batch() implementations returning Promise<void>
  ): Promise<DriveFsFlushResultLike | void>;
  flush?(options?: {
    signal?: AbortSignal | undefined;
  }): Promise<DriveFsFlushResultLike>;
  capabilities?(options?: {
    ref?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<DriveFsCapabilitiesLike>;
  import?(
    archive: Uint8Array | Blob | ReadableStream<Uint8Array>,
    options?: {
      path?: string | undefined;
      ifRevision?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<DriveFsFlushResultLike>;
}

/**
 * Optional wrapper for supplying a filesystem client.
 */
export interface DriveLike {
  fs: DriveFsLike;
}

export interface VercelDriveFsOptions {
  /**
   * A `DriveFsLike` client, directly or wrapped as `{ fs: client }`.
   */
  drive: DriveLike | DriveFsLike;

  /**
   * Optional prefix path inside the drive to scope access.
   * All virtual paths map strictly inside `root` and cannot escape it.
   * Defaults to `"/"`.
   */
  root?: string;

  /**
   * Virtual mount point exposed to bash.
   * Defaults to `"/"` so `VercelDriveFs` works both standalone and inside `MountableFs`.
   */
  mountPoint?: string;

  /**
   * Optional drive snapshot ID or `"head"`.
   * When set to a snapshot ID (`ref !== "head"`), read-only mode is automatically enforced.
   */
  ref?: string;

  /**
   * If true, all write operations and `flush()` throw `EROFS`.
   * Defaults to `false` (always `true` when `ref` is an immutable snapshot).
   */
  readOnly?: boolean;

  /**
   * Whether to allow following remote symlinks. Creating them is unsupported.
   * Defaults to `false` (matching `OverlayFs` and `ReadWriteFs` security posture).
   * When `false`, remote symlinks fail with `EACCES` on follow/read/write while
   * `lstat()` and `readdirWithFileTypes()` still report them cleanly.
   */
  allowSymlinks?: boolean;

  /**
   * Memory budget in bytes for the local copy-on-write overlay and clean remote
   * file content cache. Clean cached remote files are evicted LRU-first under
   * memory pressure; dirty writes fail with `ENOSPC` if they exceed this budget.
   * Defaults to 64 MiB (`67_108_864`).
   */
  maxMemoryBytes?: number;

  /**
   * Optional TTL in milliseconds for remote metadata and content cache entries.
   * Defaults to `Infinity` (session-scoped until `invalidateCache()`).
   */
  cacheTtlMs?: number;

  /**
   * Optional default AbortSignal forwarded to underlying `drive.fs` calls.
   */
  signal?: AbortSignal;
}

export interface VercelDriveFsFlushOptions {
  /** Optimistic concurrency guard forwarded as `ifRevision` to `drive.fs`. */
  ifRevision?: string;
  /** Call `drive.fs.flush()` even when there are no local dirty changes. */
  force?: boolean;
  /** Optional AbortSignal for this flush operation. */
  signal?: AbortSignal;
}

export interface VercelDriveFsFlushResult {
  /** Committed drive revision, or `null` when no remote flush occurred. */
  revision: string | null;
  /** Number of remote operations applied (rm, mkdir, writeFile, and imported large files). */
  opsApplied: number;
  /** Number of large files (> 3.5 MiB) uploaded via `drive.fs.import()`. */
  importedFiles: number;
}

export interface VercelDriveFsPendingSummary {
  hasPendingChanges: boolean;
  writes: string[];
  mkdirs: string[];
  deletes: string[];
  symlinks: string[];
}

export interface VercelDriveFsPreloadOptions {
  signal?: AbortSignal;
}
