import type { Drive } from "@vercel/drives";

/**
 * Structural interfaces matching `@vercel/drives`'s `drive.fs` API.
 *
 * Allows passing either a `Drive` instance from `@vercel/drives`, a `{ fs }`
 * wrapper, or a `DriveFs` / custom `DriveFsLike` object directly.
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
  linkTarget?: string;
}

export interface DriveFsFlushResultLike {
  revision: string | null;
}

export interface DriveFsCapabilitiesLike {
  writable: boolean;
  maxFileSize: number;
}

export type DriveFsBatchOpLike =
  | { op: "writeFile"; path: string; data: string | Uint8Array; mode?: number }
  | { op: "mkdir"; path: string; recursive?: boolean; mode?: number }
  | { op: "rm"; path: string; recursive?: boolean }
  | { op: "rename"; oldPath: string; newPath: string };

export interface DriveFsReaddirResultLike
  extends AsyncIterable<DriveFsStatLike> {
  entries?: readonly DriveFsStatLike[];
  toArray?: () => Promise<DriveFsStatLike[]>;
}

export interface DriveFsLike {
  stat(
    path: string,
    options?: { ref?: string; signal?: AbortSignal },
  ): Promise<DriveFsStatLike>;
  readdir(
    path?: string,
    options?: {
      ref?: string;
      recursive?: boolean;
      limit?: number;
      cursor?: string;
      signal?: AbortSignal;
    },
  ): Promise<DriveFsReaddirResultLike>;
  readFile(
    path: string,
    options?: {
      ref?: string;
      encoding?: "utf8" | "utf-8" | null;
      signal?: AbortSignal;
    },
  ): Promise<string | Uint8Array>;
  writeFile?(
    path: string,
    data: string | Uint8Array,
    options?: { mode?: number; ifRevision?: string; signal?: AbortSignal },
  ): Promise<void>;
  mkdir?(
    path: string,
    options?: {
      recursive?: boolean;
      mode?: number;
      ifRevision?: string;
      signal?: AbortSignal;
    },
  ): Promise<void>;
  rm?(
    path: string,
    options?: {
      recursive?: boolean;
      ifRevision?: string;
      signal?: AbortSignal;
    },
  ): Promise<void>;
  rename?(
    oldPath: string,
    newPath: string,
    options?: { ifRevision?: string; signal?: AbortSignal },
  ): Promise<void>;
  batch?(
    ops: DriveFsBatchOpLike[],
    options?: { ifRevision?: string; flush?: boolean; signal?: AbortSignal },
    // biome-ignore lint/suspicious/noConfusingVoidType: structural interface accepts batch() implementations returning Promise<void>
  ): Promise<DriveFsFlushResultLike | void>;
  flush?(options?: { signal?: AbortSignal }): Promise<DriveFsFlushResultLike>;
  capabilities?(options?: {
    ref?: string;
    signal?: AbortSignal;
  }): Promise<DriveFsCapabilitiesLike>;
  import?(
    archive: Uint8Array | Blob | ReadableStream<Uint8Array>,
    options?: { path?: string; ifRevision?: string; signal?: AbortSignal },
  ): Promise<DriveFsFlushResultLike>;
}

/**
 * Structural shape of a `@vercel/drives` `Drive` instance exposing `.fs`.
 */
export interface DriveLike {
  fs: DriveFsLike;
}

export interface VercelDriveFsOptions {
  /**
   * Either a `Drive` instance from `@vercel/drives`, an object `{ fs: DriveFsLike }`,
   * or `drive.fs` directly.
   */
  drive: Drive | DriveLike | DriveFsLike;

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
   * Whether to allow following and creating symlinks.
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
   * Defaults to `Infinity` (session-scoped until `invalidateCache()` or `flush()`).
   */
  cacheTtlMs?: number;

  /**
   * Optional default AbortSignal forwarded to underlying `drive.fs` calls.
   */
  signal?: AbortSignal;
}

/**
 * Lookup parameters forwarded to `Drive.get(...)` by {@link VercelDriveFs.open}.
 */
export interface VercelDriveFsDriveParams {
  /** Drive name. */
  name: string;
  /** Optional explicit Vercel API token (requires `projectId` and `teamId`). */
  token?: string;
  /** Optional Vercel project ID (requires `token` and `teamId`). */
  projectId?: string;
  /** Optional Vercel team ID (requires `token` and `projectId`). */
  teamId?: string;
  /** Optional custom `fetch` implementation passed to `@vercel/drives`. */
  fetch?: typeof globalThis.fetch;
  /** Optional AbortSignal for the `Drive.get()` lookup. */
  signal?: AbortSignal;
}

export interface VercelDriveFsOpenOptions
  extends Omit<VercelDriveFsOptions, "drive"> {
  /**
   * Drive name or lookup parameters passed to `Drive.get(...)`.
   */
  drive: string | VercelDriveFsDriveParams;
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
