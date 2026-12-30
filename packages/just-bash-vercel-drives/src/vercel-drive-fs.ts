/**
 * VercelDriveFs - Buffered copy-on-write IFileSystem for injected drive clients.
 *
 * - Node ESM
 * - Local copy-on-write overlay provides instant read-after-write consistency despite
 *   remote live `head` read lag, plus lazy metadata/directory/content caching
 * - Explicit `flush()` commits batched mutations (chunked to <= 50 ops & conservative body
 *   size, falling back to `modern-tar` + `drive.fs.import()` for files > 3.5 MiB)
 * - Wraps all `drive.fs` calls in `DefenseInDepthBox.runTrustedAsync` so internal
 *   `fetch()` calls succeed when `Bash({ defenseInDepth: true })` is enabled
 */

import { createHash } from "node:crypto";
import {
  type BufferEncoding,
  type ByteString,
  type CpOptions,
  DefenseInDepthBox,
  type DirentEntry,
  type FileContent,
  type FsStat,
  type IFileSystem,
  type MkdirOptions,
  type ReadFileOptions,
  type RmOptions,
  unsafeBytesFromLatin1,
  type WriteFileOptions,
} from "just-bash";
import {
  chunkBatchOps,
  collectReaddirEntries,
  DEFAULT_MAX_MEMORY_BYTES,
  estimateBatchOpEncodedBytes,
  getDriveErrorDetails,
  MAX_DIRECT_WRITE_BYTES,
  normalizeDriveError,
  type PlannedBatchOp,
  type PlannedLargeFile,
  type PlannedMkdirOp,
  type PlannedRenameOp,
  type PlannedRmOp,
  type PlannedWriteOp,
  packLargeFilesTar,
  toRawBatchOps,
  unwrapDriveFs,
} from "./helpers.js";
import type {
  DriveFsLike,
  DriveFsStatLike,
  VercelDriveFsFlushOptions,
  VercelDriveFsFlushResult,
  VercelDriveFsOptions,
  VercelDriveFsPendingSummary,
  VercelDriveFsPreloadOptions,
} from "./types.js";
import {
  basename,
  combineAbortSignals,
  compareCodeUnits,
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  fromBuffer,
  getEncoding,
  isSameOrDescendantPath,
  joinPath,
  MAX_SYMLINK_DEPTH,
  normalizePath,
  normalizePermissionMode,
  relativeVirtualPath,
  resolvePath as resolveVPath,
  rethrowFatalExecutionError,
  splitRawPathSegments,
  toBuffer,
  validatePath,
} from "./utils.js";

const textEncoder = new TextEncoder();

let nextDriveFsInstanceId = 1;

interface OverlayFileEntry {
  type: "file";
  content: Uint8Array;
  appendChunks?: Uint8Array[];
  mode: number;
  mtime: Date;
  identity?: string;
  dirty: boolean;
}

interface OverlayDirEntry {
  type: "directory";
  mode: number;
  mtime: Date;
  identity?: string;
  dirty: boolean;
  /** True for synthetic mountPoint ancestors above `mountPoint`. */
  ephemeral?: boolean;
}

type OverlayEntry = OverlayFileEntry | OverlayDirEntry;

interface PendingRemoteDelete {
  type: DriveFsStatLike["type"];
  recursive: boolean;
}

interface PendingRename {
  oldPath: string;
  newPath: string;
  type: "file" | "dir";
}

interface CachedStatEntry {
  /** A null stat records a confirmed deletion. */
  stat: DriveFsStatLike | null;
  fetchedAt: number;
  /** A confirmed mutation takes precedence over lagging head listings. */
  committed?: boolean;
  /** This directory replaced a deleted tree. Ignore its old descendants. */
  replaced?: boolean;
  /** Confirmed file contents, for verifying remote reads after byte eviction. */
  contentHash?: string;
}

interface CachedDirEntry {
  children: string[];
  fetchedAt: number;
  inferredDirs?: Set<string>;
}

interface CachedContentEntry {
  data: Uint8Array;
  fetchedAt: number;
}

type RawEntry =
  | { source: "overlay"; entry: OverlayEntry }
  | { source: "remote"; stat: DriveFsStatLike }
  | { source: "synthetic-root" };

export class VercelDriveFs implements IFileSystem {
  private readonly fsInstanceId = nextDriveFsInstanceId++;
  private readonly driveFs: DriveFsLike;
  private readonly root: string;
  private readonly mountPoint: string;
  private readonly ref: string | undefined;
  private readonly readOnly: boolean;
  private readonly allowSymlinks: boolean;
  private readonly maxMemoryBytes: number;
  private readonly cacheTtlMs: number;
  private readonly defaultSignal: AbortSignal | undefined;
  private readonly createdAt: Date = new Date();

  /** Copy-on-write local overlay entries (keyed by normalized virtual path). */
  private readonly overlay: Map<string, OverlayEntry> = new Map();
  /** Deleted virtual paths (not currently present in `overlay`). */
  private readonly whiteouts: Set<string> = new Set();
  /**
   * Virtual paths whose remote subtree is completely hidden (e.g., deleted
   * remote directory recreated locally, or remote file replaced by a directory).
   */
  private readonly opaqueDirs: Set<string> = new Set();
  /**
   * Remote virtual paths that require `rm` on `flush()`, mapped to their
   * remote entry type and whether recursive deletion was requested.
   */
  private readonly pendingRemoteDeletes: Map<string, PendingRemoteDelete> =
    new Map();
  /**
   * Staged server-side renames of clean remote files/directories (zero memory
   * copy when `driveFs.rename` is available and no local edits exist under src).
   */
  private readonly pendingRenames: PendingRename[] = [];
  /**
   * Renames acknowledged by the server but not yet committed; kept so
   * `markCommitted()` can promote their cached metadata to the new paths.
   */
  private readonly appliedRenames: PendingRename[] = [];

  /** Clean remote metadata cache (`stat: null` = negative ENOENT cache). */
  private readonly statCache: Map<string, CachedStatEntry> = new Map();
  /** Clean remote directory listing cache (direct child names). */
  private readonly dirCache: Map<string, CachedDirEntry> = new Map();
  /** Clean remote file content cache in LRU order (oldest first). */
  private readonly contentCache: Map<string, CachedContentEntry> = new Map();

  private overlayBytes = 0;
  private cachedContentBytes = 0;
  private nextIdentity = 1;
  private mutationTail: Promise<void> = Promise.resolve();
  // Acknowledged operations need a commit, not a replay. Their bytes stay
  // in the overlay (and count against its budget) until then. Null means rm.
  private readonly applied = new Map<string, "file" | "dir" | null>();
  /** Remote sources and destinations that must survive before their removal. */
  private readonly moves = new Map<string, Set<string>>();

  // A flush owns the overlay until it finishes acknowledging operations.
  // Compound mutations call their unlocked helpers inside the same turn.
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  constructor(options: VercelDriveFsOptions) {
    this.driveFs = unwrapDriveFs(options.drive);

    const rawRoot = options.root ?? "/";
    validatePath(rawRoot, "init");
    this.root = normalizePath(rawRoot);

    const rawMount = options.mountPoint ?? "/";
    validatePath(rawMount, "init");
    if (!rawMount.startsWith("/")) {
      throw new Error(`Mount point must be an absolute path: ${rawMount}`);
    }
    this.mountPoint = normalizePath(rawMount);

    this.ref = options.ref;
    const isImmutableSnapshot = this.ref !== undefined && this.ref !== "head";
    this.readOnly = isImmutableSnapshot ? true : (options.readOnly ?? false);

    this.allowSymlinks = options.allowSymlinks ?? false;

    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
    if (!Number.isSafeInteger(this.maxMemoryBytes) || this.maxMemoryBytes < 0) {
      throw new Error("VercelDriveFs: invalid maxMemoryBytes");
    }

    const ttl = options.cacheTtlMs ?? Number.POSITIVE_INFINITY;
    if (
      ttl !== Number.POSITIVE_INFINITY &&
      (!Number.isFinite(ttl) || ttl < 0)
    ) {
      throw new Error("VercelDriveFs: invalid cacheTtlMs");
    }
    this.cacheTtlMs = ttl;

    this.defaultSignal = options.signal;

    this.createMountPointAncestors();
  }

  // ==================== Public Introspection & Control ====================

  /** Virtual mount point exposed to bash (default `"/"`). */
  getMountPoint(): string {
    return this.mountPoint;
  }

  /** Drive prefix root path configured for this filesystem (default `"/"`). */
  getRoot(): string {
    return this.root;
  }

  /** Whether this filesystem is read-only. */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  /** True when there are unflushed local writes, mkdirs, deletes, or renames. */
  hasPendingChanges(): boolean {
    if (
      this.applied.size > 0 ||
      this.pendingRemoteDeletes.size > 0 ||
      this.pendingRenames.length > 0
    ) {
      return true;
    }
    for (const entry of this.overlay.values()) {
      if (entry.dirty) return true;
    }
    return false;
  }

  /** Inspect pending unflushed changes under the mount point. */
  getPendingChanges(): VercelDriveFsPendingSummary {
    const writes: string[] = [];
    const mkdirs: string[] = [];
    const deleteSet = new Set<string>(this.pendingRemoteDeletes.keys());
    for (const r of this.pendingRenames) {
      deleteSet.add(r.oldPath);
    }
    const deletes: string[] = Array.from(deleteSet).sort(compareCodeUnits);

    for (const [vPath, entry] of this.overlay) {
      if (!entry.dirty) continue;
      if (entry.type === "file") {
        writes.push(vPath);
      } else {
        mkdirs.push(vPath);
      }
    }

    writes.sort(compareCodeUnits);
    mkdirs.sort(compareCodeUnits);

    return {
      hasPendingChanges: this.hasPendingChanges(),
      writes,
      mkdirs,
      deletes,
      symlinks: [],
    };
  }

  /**
   * Invalidate clean remote caches (metadata, directory listings, and file
   * contents). Never discards dirty local overlay mutations.
   */
  invalidateCache(path?: string): void {
    if (path === undefined) {
      this.statCache.clear();
      this.dirCache.clear();
      this.contentCache.clear();
      this.cachedContentBytes = 0;
      return;
    }

    validatePath(path, "invalidateCache");
    const normalized = normalizePath(path);

    for (const key of Array.from(this.statCache.keys())) {
      if (isSameOrDescendantPath(normalized, key)) {
        this.statCache.delete(key);
      }
    }
    for (const key of Array.from(this.dirCache.keys())) {
      if (isSameOrDescendantPath(normalized, key)) {
        this.dirCache.delete(key);
      }
    }
    const parent = dirname(normalized);
    this.dirCache.delete(parent);

    for (const [key, entry] of Array.from(this.contentCache.entries())) {
      if (isSameOrDescendantPath(normalized, key)) {
        this.cachedContentBytes -= entry.data.byteLength;
        this.contentCache.delete(key);
      }
    }
  }

  /**
   * Warm the metadata and directory caches for a subtree in a single paginated
   * recursive `drive.fs.readdir()` call. Useful before globbing (`getAllPaths()`)
   * or running broad `find` / `grep -r` workloads.
   */
  async preload(
    path?: string,
    options?: VercelDriveFsPreloadOptions,
  ): Promise<number> {
    const targetPath = path ?? this.mountPoint;
    validatePath(targetPath, "preload");
    const resolved = await this.resolvePathComponents(targetPath, {
      followFinal: true,
      operation: "preload",
    });
    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(
        `ENOENT: no such file or directory, preload '${targetPath}'`,
      );
    }
    const isDir =
      raw.source === "synthetic-root" ||
      (raw.source === "overlay" && raw.entry.type === "directory") ||
      (raw.source === "remote" && raw.stat.type === "dir");
    if (!isDir) {
      throw new Error(`ENOTDIR: not a directory, preload '${targetPath}'`);
    }

    const drivePath = this.toDrivePath(resolved);
    if (drivePath === null) {
      return 0;
    }

    const { signal, cleanup } = combineAbortSignals(
      this.defaultSignal,
      options?.signal,
    );
    let entries: DriveFsStatLike[];
    try {
      entries = await this.runDriveCall(async () => {
        const result = await this.driveFs.readdir(drivePath, {
          ref: this.ref,
          recursive: true,
          signal,
        });
        return collectReaddirEntries(result);
      });
    } catch (error) {
      rethrowFatalExecutionError(error);
      normalizeDriveError(error, targetPath, "preload");
    } finally {
      cleanup();
    }

    const now = Date.now();
    const dirChildren = new Map<string, Set<string>>();
    const dirInferred = new Map<string, Set<string>>();
    dirChildren.set(resolved, new Set());
    let cachedCount = 0;

    for (const rawEntry of entries) {
      const entry = this.normalizeRemoteStat(rawEntry);
      const vPath = this.fromDrivePath(entry.path);
      if (vPath === null) continue;
      if (!isSameOrDescendantPath(resolved, vPath)) continue;

      if (!this.cacheListingStat(vPath, entry, now)) continue;
      cachedCount++;

      if (entry.type === "dir") {
        if (!dirChildren.has(vPath)) {
          dirChildren.set(vPath, new Set());
        }
      }

      if (vPath !== resolved) {
        let cur = vPath;
        let childIsInferredDir = false;
        while (cur !== resolved && cur !== "/") {
          const parent = dirname(cur);
          const childName = basename(cur);
          let set = dirChildren.get(parent);
          if (!set) {
            set = new Set();
            dirChildren.set(parent, set);
          }
          set.add(childName);
          if (childIsInferredDir) {
            let inferred = dirInferred.get(parent);
            if (!inferred) {
              inferred = new Set();
              dirInferred.set(parent, inferred);
            }
            inferred.add(childName);
          }
          childIsInferredDir = true;
          cur = parent;
        }
      }
    }

    for (const [dirPath, childSet] of dirChildren) {
      this.dirCache.set(dirPath, {
        children: Array.from(childSet).sort(compareCodeUnits),
        fetchedAt: now,
        inferredDirs: dirInferred.get(dirPath),
      });
    }

    return cachedCount;
  }

  /** Alias for {@link preload}. */
  async warmCache(
    path?: string,
    options?: VercelDriveFsPreloadOptions,
  ): Promise<number> {
    return this.preload(path, options);
  }

  // ==================== Internal Helpers: Mount, Drive Paths, Memory ====================

  private createMountPointAncestors(): void {
    if (this.mountPoint === "/") {
      return;
    }
    if (!this.overlay.has("/")) {
      this.overlay.set("/", {
        type: "directory",
        mode: DEFAULT_DIR_MODE,
        mtime: this.createdAt,
        dirty: false,
        ephemeral: true,
      });
    }
    const parts = this.mountPoint.split("/").filter(Boolean);
    let current = "";
    for (let i = 0; i < parts.length - 1; i++) {
      current += `/${parts[i]}`;
      if (!this.overlay.has(current)) {
        this.overlay.set(current, {
          type: "directory",
          mode: DEFAULT_DIR_MODE,
          mtime: this.createdAt,
          dirty: false,
          ephemeral: true,
        });
      }
    }
  }

  private assertWritable(operation: string): void {
    if (this.readOnly) {
      throw new Error(`EROFS: read-only file system, ${operation}`);
    }
  }

  private isUnderMount(normalizedPath: string): boolean {
    if (this.mountPoint === "/") return true;
    return (
      normalizedPath === this.mountPoint ||
      normalizedPath.startsWith(`${this.mountPoint}/`)
    );
  }

  private isMountOrAncestor(normalizedPath: string): boolean {
    if (normalizedPath === "/") return true;
    if (this.mountPoint === "/") return false;
    return (
      normalizedPath === this.mountPoint ||
      this.mountPoint.startsWith(`${normalizedPath}/`)
    );
  }

  private getRelativeToMount(normalizedPath: string): string | null {
    if (this.mountPoint === "/") {
      return normalizedPath;
    }
    if (normalizedPath === this.mountPoint) {
      return "/";
    }
    if (normalizedPath.startsWith(`${this.mountPoint}/`)) {
      return normalizedPath.slice(this.mountPoint.length);
    }
    return null;
  }

  private toDrivePath(virtualNormalized: string): string | null {
    const rel = this.getRelativeToMount(virtualNormalized);
    if (rel === null) return null;

    let combined: string;
    if (this.root === "/") {
      combined = rel;
    } else if (rel === "/") {
      combined = this.root;
    } else {
      combined = `${this.root}${rel}`;
    }

    const normalizedDrive = normalizePath(combined);
    if (!isSameOrDescendantPath(this.root, normalizedDrive)) {
      return null;
    }
    return normalizedDrive;
  }

  private fromDrivePath(drivePath: string): string | null {
    const normalizedDrive = normalizePath(drivePath);
    if (!isSameOrDescendantPath(this.root, normalizedDrive)) {
      return null;
    }

    let rel: string;
    if (this.root === "/") {
      rel = normalizedDrive;
    } else if (normalizedDrive === this.root) {
      rel = "/";
    } else {
      rel = normalizedDrive.slice(this.root.length);
    }

    if (this.mountPoint === "/") {
      return rel;
    }
    if (rel === "/") {
      return this.mountPoint;
    }
    return `${this.mountPoint}${rel}`;
  }

  private isCacheFresh(fetchedAt: number): boolean {
    if (!Number.isFinite(this.cacheTtlMs)) return true;
    if (this.cacheTtlMs === 0) return false;
    return Date.now() - fetchedAt < this.cacheTtlMs;
  }

  private isBlockedFromRemote(normalizedPath: string): boolean {
    if (
      this.whiteouts.has(normalizedPath) ||
      this.opaqueDirs.has(normalizedPath)
    ) {
      return true;
    }
    let cur = dirname(normalizedPath);
    while (cur !== normalizedPath) {
      if (this.whiteouts.has(cur) || this.opaqueDirs.has(cur)) {
        return true;
      }
      if (cur === "/") break;
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return false;
  }

  /**
   * Map a current virtual path back through staged server-side renames to its
   * pre-flush remote virtual path, or `null` if a rename vacated that path.
   */
  private resolveRemoteVirtualPath(virtualPath: string): string | null {
    if (this.pendingRenames.length === 0) return virtualPath;
    let current = virtualPath;
    for (let i = this.pendingRenames.length - 1; i >= 0; i--) {
      const r = this.pendingRenames[i];
      if (isSameOrDescendantPath(r.newPath, current)) {
        current = r.oldPath + current.slice(r.newPath.length);
      } else if (isSameOrDescendantPath(r.oldPath, current)) {
        return null;
      }
    }
    return current;
  }

  /**
   * True if any local overlay entry, whiteout, opaque dir, pending delete, or
   * move dependency exists at or below `prefix`.
   */
  private hasLocalMutationsUnder(prefix: string): boolean {
    for (const [key, entry] of this.overlay) {
      if (entry.type === "directory" && entry.ephemeral) continue;
      if (isSameOrDescendantPath(prefix, key)) return true;
    }
    for (const key of this.whiteouts) {
      if (isSameOrDescendantPath(prefix, key)) return true;
    }
    for (const key of this.opaqueDirs) {
      if (isSameOrDescendantPath(prefix, key)) return true;
    }
    for (const key of this.pendingRemoteDeletes.keys()) {
      if (isSameOrDescendantPath(prefix, key)) return true;
    }
    for (const [source, destinations] of this.moves) {
      if (isSameOrDescendantPath(prefix, source)) return true;
      for (const dest of destinations) {
        if (isSameOrDescendantPath(prefix, dest)) return true;
      }
    }
    return false;
  }

  private hasWhiteoutAncestor(normalizedPath: string): boolean {
    if (this.whiteouts.has(normalizedPath)) return true;
    let cur = dirname(normalizedPath);
    while (cur !== normalizedPath) {
      if (this.whiteouts.has(cur)) return true;
      if (cur === "/") break;
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return false;
  }

  private overlayEntryBytes(entry: OverlayEntry | undefined): number {
    if (!entry || entry.type !== "file") return 0;
    let total = entry.content.byteLength;
    if (entry.appendChunks) {
      for (const chunk of entry.appendChunks) {
        total += chunk.byteLength;
      }
    }
    return total;
  }

  private evictContentCacheToFit(neededTotalBytes: number): void {
    while (
      this.overlayBytes + this.cachedContentBytes + neededTotalBytes >
        this.maxMemoryBytes &&
      this.contentCache.size > 0
    ) {
      const oldestKey = this.contentCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.contentCache.get(oldestKey);
      this.contentCache.delete(oldestKey);
      if (oldest) {
        this.cachedContentBytes -= oldest.data.byteLength;
      }
    }
  }

  private assertOverlayCapacity(added: number, released = 0): void {
    if (!Number.isSafeInteger(added) || added < 0) {
      throw new Error(
        `ENOSPC: memory byte limit exceeded (${this.maxMemoryBytes} bytes)`,
      );
    }
    const netDelta = added - released;
    if (netDelta > 0) {
      this.evictContentCacheToFit(netDelta);
    }
    if (this.overlayBytes + netDelta > this.maxMemoryBytes) {
      throw new Error(
        `ENOSPC: memory byte limit exceeded (${this.maxMemoryBytes} bytes)`,
      );
    }
  }

  private setOverlayEntry(path: string, entry: OverlayEntry): void {
    const released = this.overlayEntryBytes(this.overlay.get(path));
    const added = this.overlayEntryBytes(entry);
    this.assertOverlayCapacity(added, released);
    this.overlay.set(path, entry);
    this.overlayBytes += added - released;
  }

  private deleteOverlayEntry(path: string): void {
    const existing = this.overlay.get(path);
    if (!existing) return;
    this.overlayBytes -= this.overlayEntryBytes(existing);
    this.overlay.delete(path);
  }

  private cacheFileContent(
    virtualPath: string,
    data: Uint8Array,
    fetchedAt: number,
  ): void {
    const existing = this.contentCache.get(virtualPath);
    if (existing) {
      this.cachedContentBytes -= existing.data.byteLength;
      this.contentCache.delete(virtualPath);
    }

    if (
      data.byteLength > this.maxMemoryBytes ||
      this.overlayBytes + data.byteLength > this.maxMemoryBytes
    ) {
      return;
    }

    this.evictContentCacheToFit(data.byteLength);
    if (
      this.overlayBytes + this.cachedContentBytes + data.byteLength <=
      this.maxMemoryBytes
    ) {
      this.contentCache.set(virtualPath, { data, fetchedAt });
      this.cachedContentBytes += data.byteLength;
    }
  }

  private getCachedFileContent(virtualPath: string): Uint8Array | null {
    const entry = this.contentCache.get(virtualPath);
    if (!entry) return null;
    if (!this.isCacheFresh(entry.fetchedAt)) {
      this.contentCache.delete(virtualPath);
      this.cachedContentBytes -= entry.data.byteLength;
      return null;
    }
    this.contentCache.delete(virtualPath);
    this.contentCache.set(virtualPath, entry);
    return entry.data;
  }

  private materializeOverlayFile(entry: OverlayFileEntry): Uint8Array {
    if (!entry.appendChunks || entry.appendChunks.length === 0) {
      return entry.content;
    }
    let total = entry.content.byteLength;
    for (const chunk of entry.appendChunks) {
      total += chunk.byteLength;
    }
    const combined = new Uint8Array(total);
    combined.set(entry.content);
    let offset = entry.content.byteLength;
    for (const chunk of entry.appendChunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    entry.content = combined;
    entry.appendChunks = undefined;
    return combined;
  }

  private identityForOverlay(entry: OverlayEntry): string {
    if (!entry.identity) {
      entry.identity = `drive-overlay:${this.fsInstanceId}:${this.nextIdentity++}`;
    }
    return entry.identity;
  }

  private identityForRemote(drivePath: string): string {
    return `drive-remote:${this.fsInstanceId}:${drivePath}`;
  }

  private async runDriveCall<T>(fn: () => Promise<T>): Promise<T> {
    return await DefenseInDepthBox.runTrustedAsync(fn);
  }

  // ==================== Remote Lookups & Symlink Resolution ====================

  private committedStat(path: string): CachedStatEntry | undefined {
    const cached = this.statCache.get(path);
    return cached?.committed && this.isCacheFresh(cached.fetchedAt)
      ? cached
      : undefined;
  }

  private belowReplacedDir(path: string): boolean {
    while (path !== "/") {
      path = dirname(path);
      const parent = this.committedStat(path);
      if (parent && (!parent.stat || parent.replaced)) return true;
    }
    return false;
  }

  private normalizeRemoteStat(stat: DriveFsStatLike): DriveFsStatLike {
    const fallback = stat.type === "dir" ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE;
    const mode = normalizePermissionMode(stat.mode, fallback);
    return mode === stat.mode ? stat : { ...stat, mode };
  }

  private cacheListingStat(
    path: string,
    stat: DriveFsStatLike,
    now: number,
  ): boolean {
    if (this.belowReplacedDir(path)) return false;
    if (!this.committedStat(path)) {
      this.statCache.set(path, {
        stat: this.normalizeRemoteStat(stat),
        fetchedAt: now,
      });
    }
    return true;
  }

  private async getRemoteStat(
    virtualNormalized: string,
  ): Promise<DriveFsStatLike | null> {
    const remoteVirtual = this.resolveRemoteVirtualPath(virtualNormalized);
    if (remoteVirtual === null) return null;
    const drivePath = this.toDrivePath(remoteVirtual);
    if (drivePath === null) return null;

    const remapStat = (
      stat: DriveFsStatLike | null,
    ): DriveFsStatLike | null => {
      if (!stat || remoteVirtual === virtualNormalized) return stat;
      const virtualDrivePath = this.toDrivePath(virtualNormalized);
      return virtualDrivePath !== null
        ? { ...stat, path: virtualDrivePath }
        : stat;
    };

    const cached = this.statCache.get(remoteVirtual);
    if (cached && this.isCacheFresh(cached.fetchedAt)) {
      return remapStat(cached.stat);
    }
    if (this.belowReplacedDir(remoteVirtual)) return null;

    // Never trust a stale parent dirCache negative shortcut for a path that had
    // a committed mutation (whose statCache TTL may have expired before dirCache).
    if (remoteVirtual !== this.mountPoint && !cached?.committed) {
      const parent = dirname(remoteVirtual);
      const cachedParentDir = this.dirCache.get(parent);
      if (cachedParentDir && this.isCacheFresh(cachedParentDir.fetchedAt)) {
        const name = basename(remoteVirtual);
        if (!cachedParentDir.children.includes(name)) return null;
      }
    }

    try {
      const rawStat = await this.runDriveCall(() =>
        this.driveFs.stat(drivePath, {
          ref: this.ref,
          signal: this.defaultSignal,
        }),
      );
      const stat = this.normalizeRemoteStat(rawStat);
      const committed = this.committedStat(remoteVirtual);
      if (committed) return remapStat(committed.stat);
      if (this.belowReplacedDir(remoteVirtual)) return null;
      this.statCache.set(remoteVirtual, {
        stat,
        fetchedAt: Date.now(),
      });
      if (remoteVirtual !== this.mountPoint) {
        const parent = dirname(remoteVirtual);
        const cachedParentDir = this.dirCache.get(parent);
        const name = basename(remoteVirtual);
        if (cachedParentDir && !cachedParentDir.children.includes(name)) {
          cachedParentDir.children = [...cachedParentDir.children, name].sort(
            compareCodeUnits,
          );
        }
      }
      return remapStat(stat);
    } catch (error) {
      rethrowFatalExecutionError(error);
      const { code } = getDriveErrorDetails(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return remapStat(this.committedStat(remoteVirtual)?.stat ?? null);
      }
      throw error;
    }
  }

  private async getRemoteDirChildren(
    virtualDir: string,
    originalPath: string,
    allowMissing: boolean,
  ): Promise<{
    children: string[];
    freshStats: Map<string, DriveFsStatLike>;
    inferredDirs: Set<string>;
  }> {
    const remoteDir = this.resolveRemoteVirtualPath(virtualDir);
    if (remoteDir === null) {
      return {
        children: [],
        freshStats: new Map(),
        inferredDirs: new Set(),
      };
    }
    const drivePath = this.toDrivePath(remoteDir);
    if (drivePath === null) {
      return {
        children: [],
        freshStats: new Map(),
        inferredDirs: new Set(),
      };
    }

    const cached = this.dirCache.get(remoteDir);
    if (cached && this.isCacheFresh(cached.fetchedAt)) {
      return {
        children: cached.children,
        freshStats: new Map(),
        inferredDirs: cached.inferredDirs ?? new Set(),
      };
    }

    let entries: DriveFsStatLike[];
    try {
      entries = await this.runDriveCall(async () => {
        const result = await this.driveFs.readdir(drivePath, {
          ref: this.ref,
          recursive: false,
          signal: this.defaultSignal,
        });
        return collectReaddirEntries(result);
      });
    } catch (error) {
      rethrowFatalExecutionError(error);
      const { code } = getDriveErrorDetails(error);
      if (allowMissing && (code === "ENOENT" || code === "ENOTDIR")) {
        return {
          children: [],
          freshStats: new Map(),
          inferredDirs: new Set(),
        };
      }
      normalizeDriveError(error, originalPath, "scandir");
    }

    const now = Date.now();
    const childNames = new Set<string>();
    const freshStats = new Map<string, DriveFsStatLike>();
    const inferredDirs = new Set<string>();
    const prefix = remoteDir === "/" ? "/" : `${remoteDir}/`;

    for (const rawEntry of entries) {
      const entry = this.normalizeRemoteStat(rawEntry);
      const vPath = this.fromDrivePath(entry.path);
      if (vPath === null) continue;
      if (!this.cacheListingStat(vPath, entry, now)) continue;
      if (vPath === remoteDir) continue;
      if (vPath.startsWith(prefix)) {
        const rest = vPath.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1 && rest.length > 0) {
          childNames.add(rest);
          freshStats.set(joinPath(virtualDir, rest), entry);
        } else if (slashIdx > 0) {
          const subDir = rest.slice(0, slashIdx);
          childNames.add(subDir);
          inferredDirs.add(subDir);
        }
      }
    }

    const sorted = Array.from(childNames).sort(compareCodeUnits);
    this.dirCache.set(remoteDir, {
      children: sorted,
      fetchedAt: now,
      inferredDirs: inferredDirs.size > 0 ? inferredDirs : undefined,
    });
    return { children: sorted, freshStats, inferredDirs };
  }

  private async inspectRawEntry(
    virtualNormalized: string,
  ): Promise<RawEntry | null> {
    if (this.hasWhiteoutAncestor(virtualNormalized)) {
      return null;
    }

    const overlayEntry = this.overlay.get(virtualNormalized);
    if (overlayEntry) {
      return { source: "overlay", entry: overlayEntry };
    }

    if (this.isBlockedFromRemote(virtualNormalized)) {
      return null;
    }

    const drivePath = this.toDrivePath(virtualNormalized);
    if (drivePath === null) {
      if (virtualNormalized === "/") {
        return { source: "synthetic-root" };
      }
      return null;
    }

    const remoteStat = await this.getRemoteStat(virtualNormalized);
    if (remoteStat) {
      return { source: "remote", stat: remoteStat };
    }

    if (virtualNormalized === this.mountPoint) {
      return { source: "synthetic-root" };
    }

    return null;
  }

  private resolveSymlinkEntryTarget(
    symlinkVirtualPath: string,
    rawEntry: RawEntry,
    originalPath: string,
    operation: string,
  ): string {
    if (rawEntry.source === "remote" && rawEntry.stat.type === "symlink") {
      const target = rawEntry.stat.linkTarget;
      if (!target) {
        throw new Error(
          `EINVAL: invalid symlink target, ${operation} '${originalPath}'`,
        );
      }

      const symlinkDrivePath = this.toDrivePath(symlinkVirtualPath);
      if (symlinkDrivePath === null) {
        throw new Error(
          `EACCES: permission denied, ${operation} '${originalPath}'`,
        );
      }

      const targetDrivePath = target.startsWith("/")
        ? normalizePath(target)
        : normalizePath(joinPath(dirname(symlinkDrivePath), target));

      const virtualTarget = this.fromDrivePath(targetDrivePath);
      if (virtualTarget === null) {
        throw new Error(
          `EACCES: symlink target escapes drive root, ${operation} '${originalPath}'`,
        );
      }
      return virtualTarget;
    }

    throw new Error(`EINVAL: invalid argument, ${operation} '${originalPath}'`);
  }

  private async resolvePathComponents(
    path: string,
    options: {
      followFinal: boolean;
      followTrailingSlash?: boolean;
      operation: string;
      allowMissingFinal?: boolean;
    },
  ): Promise<string> {
    const { segments, trailingSlash } = splitRawPathSegments(path);
    if (segments.length === 0) return "/";

    let queue = [...segments];
    let resolved = "";
    let hops = 0;

    while (queue.length > 0) {
      const part = queue.shift();
      if (!part) continue;

      if (part === "..") {
        if (resolved !== "") {
          const parent = dirname(resolved);
          resolved = parent === "/" ? "" : parent;
        }
        continue;
      }

      const hasMore = queue.length > 0;
      const mustBeDir = hasMore || trailingSlash;
      const shouldFollow =
        hasMore ||
        options.followFinal ||
        (trailingSlash && options.followTrailingSlash !== false);
      const candidate = `${resolved}/${part}`;

      if (this.isMountOrAncestor(candidate)) {
        resolved = candidate;
        continue;
      }

      const raw = await this.inspectRawEntry(candidate);
      if (!raw) {
        if (!hasMore && !trailingSlash && options.allowMissingFinal) {
          return candidate;
        }
        throw new Error(
          `ENOENT: no such file or directory, ${options.operation} '${path}'`,
        );
      }

      if (raw.source === "remote" && raw.stat.type === "symlink") {
        if (!shouldFollow) {
          if (mustBeDir) {
            throw new Error(
              `ENOTDIR: not a directory, ${options.operation} '${path}'`,
            );
          }
          return candidate;
        }
        if (!this.allowSymlinks) {
          throw new Error(
            `EACCES: permission denied, ${options.operation} '${path}'`,
          );
        }
        hops++;
        if (hops > MAX_SYMLINK_DEPTH) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, ${options.operation} '${path}'`,
          );
        }
        const target = this.resolveSymlinkEntryTarget(
          candidate,
          raw,
          path,
          options.operation,
        );
        const remaining = queue;
        const targetParts = target === "/" ? [] : target.slice(1).split("/");
        queue = [...targetParts, ...remaining];
        resolved = "";
        continue;
      }

      const isDir =
        raw.source === "synthetic-root" ||
        (raw.source === "overlay" && raw.entry.type === "directory") ||
        (raw.source === "remote" && raw.stat.type === "dir");

      if (mustBeDir && !isDir) {
        throw new Error(
          `ENOTDIR: not a directory, ${options.operation} '${path}'`,
        );
      }

      resolved = candidate;
    }

    return resolved || "/";
  }

  private async resolveParentForCreate(
    path: string,
    operation: string,
    createParents: boolean,
    allowTrailingSlash = false,
  ): Promise<{ parent: string; name: string }> {
    const { segments, trailingSlash } = splitRawPathSegments(path);
    const endsWithDotSegment =
      path === "." || path.endsWith("/.") || /\/\.\/+$/.test(path);
    if (
      segments.length === 0 ||
      segments[segments.length - 1] === ".." ||
      endsWithDotSegment ||
      (trailingSlash && !allowTrailingSlash)
    ) {
      throw new Error(
        `EISDIR: illegal operation on a directory, ${operation} '${path}'`,
      );
    }

    const name = segments[segments.length - 1];
    const parentSegments = segments.slice(0, -1);
    if (parentSegments.length === 0) {
      return { parent: "/", name };
    }

    const snapshot = createParents ? this.captureStagingSnapshot() : undefined;
    let queue = [...parentSegments];
    let resolved = "";
    let hops = 0;

    try {
      while (queue.length > 0) {
        const part = queue.shift();
        if (!part) continue;

        if (part === "..") {
          if (resolved !== "") {
            const parent = dirname(resolved);
            resolved = parent === "/" ? "" : parent;
          }
          continue;
        }

        const candidate = `${resolved}/${part}`;

        if (this.isMountOrAncestor(candidate)) {
          resolved = candidate;
          continue;
        }

        const raw = await this.inspectRawEntry(candidate);
        if (!raw) {
          if (!createParents || queue[0] === "..") {
            throw new Error(
              `ENOENT: no such file or directory, ${operation} '${path}'`,
            );
          }
          this.insertOverlayDir(candidate, DEFAULT_DIR_MODE, new Date());
          resolved = candidate;
          continue;
        }

        if (raw.source === "remote" && raw.stat.type === "symlink") {
          if (!this.allowSymlinks) {
            throw new Error(
              `EACCES: permission denied, ${operation} '${path}'`,
            );
          }
          hops++;
          if (hops > MAX_SYMLINK_DEPTH) {
            throw new Error(
              `ELOOP: too many levels of symbolic links, ${operation} '${path}'`,
            );
          }
          const target = this.resolveSymlinkEntryTarget(
            candidate,
            raw,
            path,
            operation,
          );
          const remaining = queue;
          const targetParts = target === "/" ? [] : target.slice(1).split("/");
          queue = [...targetParts, ...remaining];
          resolved = "";
          continue;
        }

        const isDir =
          raw.source === "synthetic-root" ||
          (raw.source === "overlay" && raw.entry.type === "directory") ||
          (raw.source === "remote" && raw.stat.type === "dir");

        if (!isDir) {
          throw new Error(`ENOTDIR: not a directory, ${operation} '${path}'`);
        }

        resolved = candidate;
      }

      return { parent: resolved || "/", name };
    } catch (error) {
      if (snapshot) {
        this.restoreStagingSnapshot(snapshot);
      }
      throw error;
    }
  }

  private finalizeOverlayFileStaging(path: string): void {
    const wasWhiteout = this.whiteouts.delete(path);
    const pendingRemote = this.pendingRemoteDeletes.get(path);
    if (pendingRemote?.type === "file") {
      this.pendingRemoteDeletes.delete(path);
    } else if (wasWhiteout && pendingRemote !== undefined) {
      this.opaqueDirs.add(path);
    }
  }

  private insertOverlayDir(path: string, mode: number, mtime: Date): void {
    const dirty = this.isUnderMount(path);
    const normalizedMode = normalizePermissionMode(mode, DEFAULT_DIR_MODE);
    if (this.whiteouts.delete(path)) {
      this.opaqueDirs.add(path);
    }
    this.setOverlayEntry(path, {
      type: "directory",
      mode: normalizedMode,
      mtime,
      dirty,
    });
  }

  private insertOverlayFile(
    path: string,
    content: Uint8Array,
    mode: number,
    mtime: Date,
  ): void {
    const dirty = this.isUnderMount(path);
    const normalizedMode = normalizePermissionMode(mode, DEFAULT_FILE_MODE);
    this.setOverlayEntry(path, {
      type: "file",
      content,
      mode: normalizedMode,
      mtime,
      dirty,
    });
    this.finalizeOverlayFileStaging(path);
  }

  private rawEntryToStat(virtualPath: string, raw: RawEntry): FsStat {
    if (raw.source === "synthetic-root") {
      return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        mode: DEFAULT_DIR_MODE,
        size: 0,
        mtime: this.createdAt,
        identity: `drive-root:${this.fsInstanceId}:${virtualPath}`,
      };
    }

    if (raw.source === "overlay") {
      const entry = raw.entry;
      const size = entry.type === "file" ? this.overlayEntryBytes(entry) : 0;
      return {
        isFile: entry.type === "file",
        isDirectory: entry.type === "directory",
        isSymbolicLink: false,
        mode: entry.mode,
        size,
        mtime: entry.mtime,
        identity: this.identityForOverlay(entry),
      };
    }

    const stat = raw.stat;
    return {
      isFile: stat.type === "file",
      isDirectory: stat.type === "dir",
      isSymbolicLink: stat.type === "symlink",
      mode: stat.mode,
      size: stat.size,
      mtime: new Date(stat.mtime),
      identity:
        stat.type === "symlink" ? undefined : this.identityForRemote(stat.path),
    };
  }

  private async resolveWriteTarget(
    path: string,
    operation: string,
  ): Promise<{ targetPath: string; existingMode: number | undefined }> {
    const { parent, name } = await this.resolveParentForCreate(
      path,
      operation,
      true,
    );
    let candidate = joinPath(parent, name);
    let hops = 0;

    while (true) {
      const raw = await this.inspectRawEntry(candidate);
      if (!raw) {
        return { targetPath: candidate, existingMode: undefined };
      }

      if (raw.source === "remote" && raw.stat.type === "symlink") {
        if (!this.allowSymlinks) {
          throw new Error(`EACCES: permission denied, ${operation} '${path}'`);
        }
        hops++;
        if (hops > MAX_SYMLINK_DEPTH) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, ${operation} '${path}'`,
          );
        }
        const resolved = this.resolveSymlinkEntryTarget(
          candidate,
          raw,
          path,
          operation,
        );
        const resolvedParentInfo = await this.resolveParentForCreate(
          resolved,
          operation,
          true,
        );
        candidate = joinPath(
          resolvedParentInfo.parent,
          resolvedParentInfo.name,
        );
        continue;
      }

      const isDir =
        raw.source === "synthetic-root" ||
        (raw.source === "overlay" && raw.entry.type === "directory") ||
        (raw.source === "remote" && raw.stat.type === "dir");

      if (isDir) {
        throw new Error(
          `EISDIR: illegal operation on a directory, ${operation} '${path}'`,
        );
      }

      const existingMode =
        raw.source === "overlay"
          ? raw.entry.mode
          : raw.source === "remote"
            ? raw.stat.mode
            : undefined;
      return { targetPath: candidate, existingMode };
    }
  }

  // ==================== IFileSystem Implementation ====================

  async readFile(
    path: string,
    options?: ReadFileOptions | BufferEncoding,
  ): Promise<string> {
    const buffer = await this.readFileBuffer(path);
    const encoding = getEncoding(options);
    return fromBuffer(buffer, encoding);
  }

  async readFileBytes(path: string): Promise<ByteString> {
    const buffer = await this.readFileBuffer(path);
    return unsafeBytesFromLatin1(fromBuffer(buffer, "binary"));
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    validatePath(path, "open");
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "open",
    });

    const overlayEntry = this.overlay.get(resolved);
    if (overlayEntry) {
      if (overlayEntry.type === "directory") {
        throw new Error(
          `EISDIR: illegal operation on a directory, read '${path}'`,
        );
      }
      if (overlayEntry.type !== "file") {
        throw new Error(`EACCES: cannot read special file '${path}'`);
      }
      const bytes = this.materializeOverlayFile(overlayEntry);
      return new Uint8Array(bytes);
    }

    if (this.isBlockedFromRemote(resolved)) {
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }

    const remoteVirtual = this.resolveRemoteVirtualPath(resolved);
    const drivePath =
      remoteVirtual !== null ? this.toDrivePath(remoteVirtual) : null;
    if (remoteVirtual === null || drivePath === null) {
      if (resolved === "/") {
        throw new Error(
          `EISDIR: illegal operation on a directory, read '${path}'`,
        );
      }
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }

    const remoteStat = await this.getRemoteStat(resolved);
    if (!remoteStat) {
      if (resolved === this.mountPoint) {
        throw new Error(
          `EISDIR: illegal operation on a directory, read '${path}'`,
        );
      }
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }
    if (remoteStat.type === "dir") {
      throw new Error(
        `EISDIR: illegal operation on a directory, read '${path}'`,
      );
    }
    if (remoteStat.type !== "file") {
      throw new Error(`EACCES: cannot read special file '${path}'`);
    }

    const cached = this.getCachedFileContent(remoteVirtual);
    if (cached) {
      return new Uint8Array(cached);
    }

    const expectedHash = this.committedStat(remoteVirtual)?.contentHash;
    let rawData: string | Uint8Array;
    try {
      rawData = await this.runDriveCall(() =>
        this.driveFs.readFile(drivePath, {
          ref: this.ref,
          signal: this.defaultSignal,
        }),
      );
    } catch (error) {
      rethrowFatalExecutionError(error);
      normalizeDriveError(error, path, "open");
    }

    const bytes =
      typeof rawData === "string"
        ? textEncoder.encode(rawData)
        : rawData instanceof Uint8Array
          ? new Uint8Array(rawData)
          : new Uint8Array(rawData);

    // A flush revision is not a readable snapshot ID. Verify the fallback
    // against the confirmed bytes before returning or caching it.
    if (
      expectedHash !== undefined &&
      createHash("sha256").update(bytes).digest("hex") !== expectedHash
    ) {
      throw new Error(
        `ESTALE: remote file differs from flushed data, read '${path}'`,
      );
    }

    if (this.statCache.get(remoteVirtual)?.stat) {
      this.cacheFileContent(remoteVirtual, bytes, Date.now());
    }
    return new Uint8Array(bytes);
  }

  writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    return this.serialize(() => this.writeFileUnlocked(path, content, options));
  }

  private async writeFileUnlocked(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "write");
    this.assertWritable(`write '${path}'`);
    if (splitRawPathSegments(path).trailingSlash) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }

    const { targetPath, existingMode } = await this.resolveWriteTarget(
      path,
      "write",
    );
    const encoding = getEncoding(options);
    const rawBuf = toBuffer(content, encoding);
    const buffer =
      content instanceof Uint8Array ? new Uint8Array(rawBuf) : rawBuf;

    this.insertOverlayFile(
      targetPath,
      buffer,
      existingMode ?? DEFAULT_FILE_MODE,
      new Date(),
    );
  }

  appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    return this.serialize(() =>
      this.appendFileUnlocked(path, content, options),
    );
  }

  private async appendFileUnlocked(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "append");
    this.assertWritable(`append '${path}'`);
    if (splitRawPathSegments(path).trailingSlash) {
      throw new Error(
        `EISDIR: illegal operation on a directory, append '${path}'`,
      );
    }

    const { targetPath, existingMode } = await this.resolveWriteTarget(
      path,
      "append",
    );
    const encoding = getEncoding(options);
    const rawBuf = toBuffer(content, encoding);
    const newChunk =
      content instanceof Uint8Array ? new Uint8Array(rawBuf) : rawBuf;

    const existingOverlay = this.overlay.get(targetPath);
    if (existingOverlay?.type === "file") {
      this.assertOverlayCapacity(newChunk.byteLength, 0);
      if (!existingOverlay.appendChunks) {
        existingOverlay.appendChunks = [];
      }
      existingOverlay.appendChunks.push(newChunk);
      this.overlayBytes += newChunk.byteLength;
      existingOverlay.mtime = new Date();
      existingOverlay.dirty = this.isUnderMount(targetPath);
      this.whiteouts.delete(targetPath);
      return;
    }

    let existingBuffer: Uint8Array;
    if (existingMode !== undefined) {
      existingBuffer = await this.readFileBuffer(targetPath);
    } else {
      existingBuffer = new Uint8Array(0);
    }

    const totalAdded = existingBuffer.byteLength + newChunk.byteLength;
    this.assertOverlayCapacity(totalAdded, 0);
    const dirty = this.isUnderMount(targetPath);
    const normalizedMode = normalizePermissionMode(
      existingMode ?? DEFAULT_FILE_MODE,
      DEFAULT_FILE_MODE,
    );
    this.overlay.set(targetPath, {
      type: "file",
      content: existingBuffer,
      appendChunks: [newChunk],
      mode: normalizedMode,
      mtime: new Date(),
      dirty,
    });
    this.overlayBytes += totalAdded;
    this.finalizeOverlayFileStaging(targetPath);
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    try {
      const resolved = await this.resolvePathComponents(path, {
        followFinal: true,
        operation: "stat",
      });
      const raw = await this.inspectRawEntry(resolved);
      return raw !== null;
    } catch (error) {
      rethrowFatalExecutionError(error);
      return false;
    }
  }

  async stat(path: string): Promise<FsStat> {
    validatePath(path, "stat");
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "stat",
    });
    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
    }
    return this.rawEntryToStat(resolved, raw);
  }

  async lstat(path: string): Promise<FsStat> {
    validatePath(path, "lstat");
    const resolved = await this.resolvePathComponents(path, {
      followFinal: false,
      operation: "lstat",
    });
    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    }
    return this.rawEntryToStat(resolved, raw);
  }

  mkdir(path: string, options?: MkdirOptions): Promise<void> {
    return this.serialize(() => this.mkdirUnlocked(path, options));
  }

  private async mkdirUnlocked(
    path: string,
    options?: MkdirOptions,
  ): Promise<void> {
    validatePath(path, "mkdir");
    this.assertWritable(`mkdir '${path}'`);
    const normalized = normalizePath(path);

    if (normalized === "/") {
      if (!options?.recursive) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      return;
    }

    const { parent, name } = await this.resolveParentForCreate(
      path,
      "mkdir",
      Boolean(options?.recursive),
      true,
    );
    const targetPath = joinPath(parent, name);
    const existingRaw = await this.inspectRawEntry(targetPath);

    if (existingRaw) {
      if (!options?.recursive) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      if (
        existingRaw.source === "remote" &&
        existingRaw.stat.type === "symlink"
      ) {
        if (!this.allowSymlinks) {
          throw new Error(`EACCES: permission denied, mkdir '${path}'`);
        }
        const resolvedStat = await this.stat(targetPath);
        if (!resolvedStat.isDirectory) {
          throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
        }
        return;
      }
      const isDir =
        existingRaw.source === "synthetic-root" ||
        (existingRaw.source === "overlay" &&
          existingRaw.entry.type === "directory") ||
        (existingRaw.source === "remote" && existingRaw.stat.type === "dir");
      if (!isDir) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      return;
    }

    this.insertOverlayDir(targetPath, DEFAULT_DIR_MODE, new Date());
  }

  private async readdirCore(
    path: string,
    withFileTypes = false,
  ): Promise<Map<string, DirentEntry>> {
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "scandir",
    });

    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }
    const isDir =
      raw.source === "synthetic-root" ||
      (raw.source === "overlay" && raw.entry.type === "directory") ||
      (raw.source === "remote" && raw.stat.type === "dir");
    if (!isDir) {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }

    const entries = new Map<string, DirentEntry>();

    const remoteResolved = this.resolveRemoteVirtualPath(resolved);
    if (
      !this.isBlockedFromRemote(resolved) &&
      remoteResolved !== null &&
      this.toDrivePath(remoteResolved) !== null
    ) {
      const committed = this.committedStat(remoteResolved);
      const allowMissing =
        raw.source === "overlay" ||
        raw.source === "synthetic-root" ||
        !!committed;
      const {
        children: remoteChildren,
        freshStats,
        inferredDirs,
      } = await this.getRemoteDirChildren(resolved, path, allowMissing);
      // Keep the listing as a remote snapshot. Overlay confirmed direct
      // children at read time so each mutation expires on its own TTL.
      const names = new Set(
        committed?.replaced || this.belowReplacedDir(remoteResolved)
          ? []
          : remoteChildren,
      );
      for (const [child, cached] of this.statCache) {
        if (
          !cached.committed ||
          child === remoteResolved ||
          dirname(child) !== remoteResolved ||
          !this.isCacheFresh(cached.fetchedAt)
        )
          continue;
        if (cached.stat) names.add(basename(child));
        else names.delete(basename(child));
      }
      for (const name of names) {
        const childPath = joinPath(resolved, name);
        if (this.whiteouts.has(childPath)) continue;
        const childRemote = this.resolveRemoteVirtualPath(childPath);
        if (childRemote === null) continue;

        const committedChild = this.committedStat(childRemote);
        let resolvedStat: DriveFsStatLike | null | undefined =
          committedChild !== undefined
            ? committedChild.stat
            : freshStats.get(childPath);

        if (resolvedStat === undefined) {
          const cached = this.statCache.get(childRemote);
          if (cached && this.isCacheFresh(cached.fetchedAt)) {
            resolvedStat = cached.stat;
          } else if (inferredDirs.has(name)) {
            entries.set(name, {
              name,
              isFile: false,
              isDirectory: true,
              isSymbolicLink: false,
            });
            continue;
          } else if (withFileTypes) {
            resolvedStat = await this.getRemoteStat(childPath);
          }
        }

        if (resolvedStat === null) {
          // Entry vanished or was confirmed deleted; omit instead of misclassifying.
          continue;
        }
        if (resolvedStat !== undefined) {
          entries.set(name, {
            name,
            isFile: resolvedStat.type === "file",
            isDirectory: resolvedStat.type === "dir",
            isSymbolicLink: resolvedStat.type === "symlink",
          });
        } else {
          // Non-typed `readdir()` only uses keys; keep name when no stat was needed.
          entries.set(name, {
            name,
            isFile: false,
            isDirectory: false,
            isSymbolicLink: false,
          });
        }
      }
    }

    for (const r of this.pendingRenames) {
      if (dirname(r.newPath) !== resolved) continue;
      if (this.whiteouts.has(r.newPath)) continue;
      if (this.resolveRemoteVirtualPath(r.newPath) === null) continue;
      const name = basename(r.newPath);
      if (name) {
        entries.set(name, {
          name,
          isFile: r.type === "file",
          isDirectory: r.type === "dir",
          isSymbolicLink: false,
        });
      }
    }

    const prefix = resolved === "/" ? "/" : `${resolved}/`;
    for (const [entryPath, entry] of this.overlay) {
      if (entryPath === resolved) continue;
      if (!entryPath.startsWith(prefix)) continue;
      const rest = entryPath.slice(prefix.length);
      if (rest.includes("/") || rest.length === 0) continue;
      if (this.whiteouts.has(entryPath)) continue;
      entries.set(rest, {
        name: rest,
        isFile: entry.type === "file",
        isDirectory: entry.type === "directory",
        isSymbolicLink: false,
      });
    }

    if (this.mountPoint !== "/" && dirname(this.mountPoint) === resolved) {
      const mountName = basename(this.mountPoint);
      if (mountName && !entries.has(mountName)) {
        entries.set(mountName, {
          name: mountName,
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
        });
      }
    }

    return entries;
  }

  async readdir(path: string): Promise<string[]> {
    validatePath(path, "scandir");
    const entries = await this.readdirCore(path);
    return Array.from(entries.keys()).sort(compareCodeUnits);
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    validatePath(path, "scandir");
    const entries = await this.readdirCore(path, true);
    return Array.from(entries.values()).sort((a, b) =>
      compareCodeUnits(a.name, b.name),
    );
  }

  private hasBlockedAncestor(virtualPath: string): boolean {
    if (virtualPath === "/") return false;
    let cur = dirname(virtualPath);
    while (true) {
      if (this.whiteouts.has(cur) || this.opaqueDirs.has(cur)) {
        return true;
      }
      if (cur === "/") break;
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return false;
  }

  rm(path: string, options?: RmOptions): Promise<void> {
    return this.serialize(() => this.rmUnlocked(path, options));
  }

  private async rmUnlocked(
    path: string,
    options?: RmOptions,
    movingTo?: string,
  ): Promise<void> {
    validatePath(path, "rm");
    this.assertWritable(`rm '${path}'`);

    let target: string;
    try {
      target = await this.resolvePathComponents(path, {
        followFinal: false,
        followTrailingSlash: false,
        operation: "rm",
      });
    } catch (error) {
      rethrowFatalExecutionError(error);
      if (
        options?.force &&
        error instanceof Error &&
        error.message.startsWith("ENOENT:")
      ) {
        return;
      }
      throw error;
    }

    if (this.isMountOrAncestor(target)) {
      throw new Error(`EACCES: permission denied, rm '${path}'`);
    }

    const raw = await this.inspectRawEntry(target);
    if (!raw) {
      if (options?.force) return;
      throw new Error(`ENOENT: no such file or directory, rm '${path}'`);
    }

    const isDir =
      (raw.source === "overlay" && raw.entry.type === "directory") ||
      (raw.source === "remote" && raw.stat.type === "dir");

    if (isDir) {
      const children = await this.readdir(target);
      if (children.length > 0 && !options?.recursive) {
        throw new Error(`ENOTEMPTY: directory not empty, rm '${path}'`);
      }
    }

    // Finish fallible lookups before discarding any staged changes.
    const remoteType = this.applied.has(target)
      ? this.applied.get(target)
      : this.isUnderMount(target) && !this.hasBlockedAncestor(target)
        ? (await this.getRemoteStat(target))?.type
        : undefined;

    for (const key of Array.from(this.overlay.keys())) {
      if (isSameOrDescendantPath(target, key)) {
        this.deleteOverlayEntry(key);
      }
    }
    for (const key of Array.from(this.whiteouts)) {
      if (isSameOrDescendantPath(target, key)) {
        this.whiteouts.delete(key);
      }
    }
    for (const key of Array.from(this.opaqueDirs)) {
      if (isSameOrDescendantPath(target, key)) {
        this.opaqueDirs.delete(key);
      }
    }
    // If `target` is the destination of a pending server-side rename (and no
    // later rename reads from `target`), cancel the rename and delete its
    // original remote source instead.
    let deleteTarget = target;
    let cancelledRename: PendingRename | undefined;
    for (let i = this.pendingRenames.length - 1; i >= 0; i--) {
      const r = this.pendingRenames[i];
      if (r.newPath === target) {
        const dependedOnByLater = this.pendingRenames
          .slice(i + 1)
          .some((later) => isSameOrDescendantPath(target, later.oldPath));
        if (!dependedOnByLater) {
          this.pendingRenames.splice(i, 1);
          cancelledRename = r;
          deleteTarget = r.oldPath;
        }
        break;
      }
    }

    // Cancel any pending renames whose destination is strictly below `target`
    // (when no later rename moves out of them) and stage deletes of their
    // remote sources so removing `target` removes them too.
    for (let i = this.pendingRenames.length - 1; i >= 0; i--) {
      const r = this.pendingRenames[i];
      if (r.newPath !== target && isSameOrDescendantPath(target, r.newPath)) {
        const dependedOnByLater = this.pendingRenames
          .slice(i + 1)
          .some((later) => isSameOrDescendantPath(r.newPath, later.oldPath));
        if (!dependedOnByLater) {
          this.pendingRenames.splice(i, 1);
          this.whiteouts.add(r.oldPath);
          this.pendingRemoteDeletes.set(r.oldPath, {
            type: r.type,
            recursive: r.type === "dir",
          });
        }
      }
    }

    const effectiveRemoteType = cancelledRename
      ? cancelledRename.type
      : remoteType;
    const recursiveDelete =
      effectiveRemoteType === "dir" && Boolean(options?.recursive);
    if (recursiveDelete) {
      for (const key of Array.from(this.pendingRemoteDeletes.keys())) {
        if (isSameOrDescendantPath(deleteTarget, key)) {
          this.pendingRemoteDeletes.delete(key);
        }
      }
    } else {
      this.pendingRemoteDeletes.delete(deleteTarget);
    }

    if (effectiveRemoteType !== undefined) this.whiteouts.add(deleteTarget);
    if (effectiveRemoteType) {
      this.pendingRemoteDeletes.set(deleteTarget, {
        type: effectiveRemoteType,
        recursive: recursiveDelete,
      });
    }

    for (const [source, destinations] of this.moves) {
      for (const destination of [...destinations]) {
        if (isSameOrDescendantPath(target, destination)) {
          destinations.delete(destination);
          if (movingTo !== undefined) {
            const nextDest = movingTo + destination.slice(target.length);
            // Moving an entire entry back onto or inside its own remote source
            // collapses into a delete-and-recreate at `source`, not a cyclic move.
            if (!isSameOrDescendantPath(source, nextDest)) {
              destinations.add(nextDest);
            }
          }
        } else if (
          movingTo !== undefined &&
          isSameOrDescendantPath(destination, target)
        ) {
          // A child left this destination tree. Its copy must also survive.
          destinations.add(movingTo);
        }
      }
      if (destinations.size === 0) this.moves.delete(source);
    }
    if (movingTo !== undefined && this.pendingRemoteDeletes.has(deleteTarget)) {
      if (movingTo !== deleteTarget) {
        const destinations = this.moves.get(deleteTarget) ?? new Set<string>();
        destinations.add(movingTo);
        this.moves.set(deleteTarget, destinations);
      }
    }
  }

  cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    return this.serialize(() => this.cpUnlocked(src, dest, options));
  }

  private async cpUnlocked(
    src: string,
    dest: string,
    options?: CpOptions,
  ): Promise<void> {
    validatePath(src, "cp");
    validatePath(dest, "cp");
    this.assertWritable(`cp '${dest}'`);

    const srcResolved = await this.resolvePathComponents(src, {
      followFinal: this.allowSymlinks && !options?.recursive,
      operation: "cp",
    });

    const srcRaw = await this.inspectRawEntry(srcResolved);
    if (!srcRaw) {
      throw new Error(`ENOENT: no such file or directory, cp '${src}'`);
    }

    const srcStat = this.rawEntryToStat(srcResolved, srcRaw);
    const destNorm = normalizePath(dest);
    if (srcResolved === destNorm) {
      throw new Error(`EINVAL: cannot copy '${src}' onto itself, '${dest}'`);
    }

    if (srcStat.isSymbolicLink) {
      if (!this.allowSymlinks) {
        throw new Error(
          `EACCES: permission denied, cp '${src}' contains a symlink`,
        );
      }
      throw new Error(
        `ENOTSUP: drive does not support copying symbolic links, cp '${src}'`,
      );
    }

    if (srcStat.isFile) {
      if (splitRawPathSegments(dest).trailingSlash) {
        throw new Error(
          `EISDIR: illegal operation on a directory, cp '${dest}'`,
        );
      }
      const data = await this.readFileBuffer(srcResolved);
      const { targetPath } = await this.resolveWriteTarget(dest, "cp");
      this.insertOverlayFile(targetPath, data, srcStat.mode, new Date());
      return;
    }

    if (srcStat.isDirectory) {
      if (!options?.recursive) {
        throw new Error(`EISDIR: is a directory, cp '${src}'`);
      }
      const destParentInfo = await this.resolveParentForCreate(
        dest,
        "cp",
        true,
        true,
      );
      const destTarget = joinPath(destParentInfo.parent, destParentInfo.name);
      if (isSameOrDescendantPath(srcResolved, destTarget)) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdirUnlocked(destTarget, { recursive: true });
      const dirOverlay = this.overlay.get(destTarget);
      if (dirOverlay?.type === "directory") {
        dirOverlay.mode = normalizePermissionMode(
          srcStat.mode,
          DEFAULT_DIR_MODE,
        );
      }
      const children = await this.readdir(srcResolved);
      for (const child of children) {
        const srcChild = joinPath(srcResolved, child);
        const destChild = joinPath(destTarget, child);
        await this.cpUnlocked(srcChild, destChild, options);
      }
      return;
    }

    throw new Error(`EINVAL: unsupported file type, cp '${src}'`);
  }

  mv(src: string, dest: string): Promise<void> {
    return this.serialize(() => this.mvUnlocked(src, dest));
  }

  private captureStagingSnapshot(): {
    overlay: Map<string, OverlayEntry>;
    overlayBytes: number;
    whiteouts: Set<string>;
    opaqueDirs: Set<string>;
    pendingRemoteDeletes: Map<string, PendingRemoteDelete>;
    pendingRenames: PendingRename[];
    moves: Map<string, Set<string>>;
  } {
    const overlay = new Map<string, OverlayEntry>();
    for (const [k, entry] of this.overlay) {
      if (entry.type === "file") {
        overlay.set(k, {
          ...entry,
          appendChunks: entry.appendChunks
            ? [...entry.appendChunks]
            : undefined,
        });
      } else {
        overlay.set(k, { ...entry });
      }
    }
    const pendingRemoteDeletes = new Map<string, PendingRemoteDelete>();
    for (const [k, v] of this.pendingRemoteDeletes) {
      pendingRemoteDeletes.set(k, { ...v });
    }
    const moves = new Map<string, Set<string>>();
    for (const [k, v] of this.moves) {
      moves.set(k, new Set(v));
    }
    return {
      overlay,
      overlayBytes: this.overlayBytes,
      whiteouts: new Set(this.whiteouts),
      opaqueDirs: new Set(this.opaqueDirs),
      pendingRemoteDeletes,
      pendingRenames: this.pendingRenames.map((r) => ({ ...r })),
      moves,
    };
  }

  private restoreStagingSnapshot(snapshot: {
    overlay: Map<string, OverlayEntry>;
    overlayBytes: number;
    whiteouts: Set<string>;
    opaqueDirs: Set<string>;
    pendingRemoteDeletes: Map<string, PendingRemoteDelete>;
    pendingRenames: PendingRename[];
    moves: Map<string, Set<string>>;
  }): void {
    this.overlay.clear();
    for (const [k, v] of snapshot.overlay) this.overlay.set(k, v);
    this.overlayBytes = snapshot.overlayBytes;
    this.whiteouts.clear();
    for (const k of snapshot.whiteouts) this.whiteouts.add(k);
    this.opaqueDirs.clear();
    for (const k of snapshot.opaqueDirs) this.opaqueDirs.add(k);
    this.pendingRemoteDeletes.clear();
    for (const [k, v] of snapshot.pendingRemoteDeletes) {
      this.pendingRemoteDeletes.set(k, { ...v });
    }
    this.pendingRenames.length = 0;
    for (const r of snapshot.pendingRenames) {
      this.pendingRenames.push({ ...r });
    }
    this.moves.clear();
    for (const [k, v] of snapshot.moves) this.moves.set(k, v);
  }

  private async mvUnlocked(src: string, dest: string): Promise<void> {
    validatePath(src, "mv");
    validatePath(dest, "mv");
    this.assertWritable(`mv '${dest}'`);

    const srcResolved = await this.resolvePathComponents(src, {
      followFinal: false,
      operation: "mv",
    });
    if (this.isMountOrAncestor(srcResolved)) {
      throw new Error(`EACCES: permission denied, mv '${src}'`);
    }

    const srcRaw = await this.inspectRawEntry(srcResolved);
    if (!srcRaw) {
      throw new Error(`ENOENT: no such file or directory, mv '${src}'`);
    }
    const srcStat = this.rawEntryToStat(srcResolved, srcRaw);

    if (splitRawPathSegments(dest).trailingSlash && !srcStat.isDirectory) {
      throw new Error(`EISDIR: illegal operation on a directory, mv '${dest}'`);
    }

    // Snapshot local staging state before resolveParentForCreate so any failure
    // (including missing-parent errors, ENOSPC, or unsupported symlinks inside a
    // source directory) rolls back newly created parent directories atomically.
    const snapshot = this.captureStagingSnapshot();
    try {
      const destParentInfo = await this.resolveParentForCreate(
        dest,
        "mv",
        true,
        srcStat.isDirectory,
      );
      const destResolved = joinPath(destParentInfo.parent, destParentInfo.name);

      if (srcResolved === destResolved) {
        return;
      }
      if (
        srcStat.isDirectory &&
        isSameOrDescendantPath(srcResolved, destResolved)
      ) {
        throw new Error(`EINVAL: cannot move '${src}' into itself, '${dest}'`);
      }

      const destRaw = await this.inspectRawEntry(destResolved);
      if (srcStat.isDirectory) {
        if (destRaw) {
          const destIsDir =
            destRaw.source === "synthetic-root" ||
            (destRaw.source === "overlay" &&
              destRaw.entry.type === "directory") ||
            (destRaw.source === "remote" && destRaw.stat.type === "dir");
          if (!destIsDir) {
            throw new Error(`ENOTDIR: not a directory, mv '${dest}'`);
          }
          if ((await this.readdir(destResolved)).length > 0) {
            throw new Error(`ENOTEMPTY: directory not empty, mv '${dest}'`);
          }
        }
      } else if (srcStat.isFile && destRaw) {
        const destIsDir =
          destRaw.source === "synthetic-root" ||
          (destRaw.source === "overlay" &&
            destRaw.entry.type === "directory") ||
          (destRaw.source === "remote" && destRaw.stat.type === "dir");
        if (destIsDir) {
          throw new Error(
            `EISDIR: illegal operation on a directory, mv '${dest}'`,
          );
        }
      }

      const destIsSymlink =
        destRaw?.source === "remote" && destRaw.stat.type === "symlink";
      const canUseServerRename =
        typeof this.driveFs.rename === "function" &&
        srcRaw.source === "remote" &&
        (srcRaw.stat.type === "file" || srcRaw.stat.type === "dir") &&
        destRaw === null &&
        this.isUnderMount(srcResolved) &&
        this.isUnderMount(destResolved) &&
        !this.hasBlockedAncestor(srcResolved) &&
        !this.hasLocalMutationsUnder(srcResolved) &&
        !this.hasLocalMutationsUnder(destResolved);

      if (canUseServerRename) {
        const entryType = srcRaw.stat.type as "file" | "dir";
        // Check if `srcResolved` is already the destination of a pending rename
        // that no later rename depends on; collapse or cancel round-trip moves.
        let collapsed = false;
        let canAppend = true;
        for (let i = this.pendingRenames.length - 1; i >= 0; i--) {
          const r = this.pendingRenames[i];
          if (r.newPath === srcResolved) {
            const dependedOnByLater = this.pendingRenames
              .slice(i + 1)
              .some((later) =>
                isSameOrDescendantPath(srcResolved, later.oldPath),
              );
            if (!dependedOnByLater) {
              if (destResolved === r.oldPath) {
                const oldPathReused = this.pendingRenames
                  .slice(i + 1)
                  .some((later) =>
                    isSameOrDescendantPath(r.oldPath, later.newPath),
                  );
                if (!oldPathReused) {
                  this.pendingRenames.splice(i, 1);
                  collapsed = true;
                }
              } else if (!isSameOrDescendantPath(r.oldPath, destResolved)) {
                r.newPath = destResolved;
                collapsed = true;
              } else {
                // Moving back into an ancestor of the original remote source
                // (e.g. `mv /a /b && mv /b /a/child`): fall back to copy+delete.
                canAppend = false;
              }
            }
            break;
          }
        }
        if (collapsed) {
          return;
        }
        if (canAppend) {
          this.pendingRenames.push({
            oldPath: srcResolved,
            newPath: destResolved,
            type: entryType,
          });
          return;
        }
      }

      if (srcStat.isFile && destIsSymlink) {
        // POSIX rename(2): moving onto an existing symlink replaces the link
        // entry itself without following it (under both allowSymlinks modes).
        const data = await this.readFileBuffer(srcResolved);
        if (
          this.isUnderMount(destResolved) &&
          !this.hasBlockedAncestor(destResolved)
        ) {
          this.pendingRemoteDeletes.set(destResolved, {
            type: "symlink",
            recursive: false,
          });
        }
        this.insertOverlayFile(destResolved, data, srcStat.mode, new Date());
      } else {
        await this.cpUnlocked(srcResolved, destResolved, { recursive: true });
      }
      await this.rmUnlocked(srcResolved, { recursive: true }, destResolved);
    } catch (error) {
      this.restoreStagingSnapshot(snapshot);
      throw error;
    }
  }

  resolvePath(base: string, path: string): string {
    return resolveVPath(base, path);
  }

  getAllPaths(): string[] {
    const paths = new Set<string>(["/"]);
    if (this.mountPoint !== "/") {
      paths.add(this.mountPoint);
    }

    for (const key of this.overlay.keys()) {
      if (!this.hasWhiteoutAncestor(key)) {
        paths.add(key);
      }
    }

    for (const [key, cached] of this.statCache) {
      if (!cached.stat) continue;
      if (!this.isCacheFresh(cached.fetchedAt)) continue;
      // Map remote cached path forward through pending renames.
      let mapped: string | null = key;
      for (const r of this.pendingRenames) {
        if (mapped === null) break;
        if (isSameOrDescendantPath(r.oldPath, mapped)) {
          mapped = r.newPath + mapped.slice(r.oldPath.length);
        } else if (isSameOrDescendantPath(r.newPath, mapped)) {
          mapped = null;
        }
      }
      if (mapped === null) continue;
      if (this.isBlockedFromRemote(mapped)) continue;
      paths.add(mapped);
    }

    for (const r of this.pendingRenames) {
      if (
        !this.isBlockedFromRemote(r.newPath) &&
        this.resolveRemoteVirtualPath(r.newPath) !== null
      ) {
        paths.add(r.newPath);
      }
    }

    return Array.from(paths).sort(compareCodeUnits);
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.serialize(() => this.chmodUnlocked(path, mode));
  }

  private async chmodUnlocked(path: string, mode: number): Promise<void> {
    validatePath(path, "chmod");
    this.assertWritable(`chmod '${path}'`);
    if (!Number.isInteger(mode) || mode < 0) {
      throw new Error(`EINVAL: invalid mode, chmod '${path}'`);
    }
    const normalizedMode = mode & 0o777;
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "chmod",
    });
    if (this.isMountOrAncestor(resolved)) {
      throw new Error(
        `ENOTSUP: drive cannot change mount root permissions, chmod '${path}'`,
      );
    }

    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
    }

    const underMount = this.isUnderMount(resolved);
    if (
      raw.source === "overlay" &&
      (!underMount || raw.entry.type === "file" || raw.entry.dirty)
    ) {
      raw.entry.mode = normalizedMode;
      raw.entry.dirty = underMount;
      return;
    }

    if (raw.source === "remote" && raw.stat.type === "file") {
      const data = await this.readFileBuffer(resolved);
      this.insertOverlayFile(
        resolved,
        data,
        normalizedMode,
        new Date(raw.stat.mtime),
      );
      return;
    }
    // mkdir can set mode on creation, but does not promise to change an
    // existing directory. Removing it to recreate it would discard children.
    throw new Error(
      `ENOTSUP: drive cannot change permissions for this entry, chmod '${path}'`,
    );
  }

  async utimes(path: string, _atime: Date, _mtime: Date): Promise<void> {
    validatePath(path, "utimes");
    this.assertWritable(`utimes '${path}'`);
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "utimes",
    });

    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, utimes '${path}'`);
    }

    throw new Error(
      `ENOTSUP: drive cannot persist timestamps, utimes '${path}'`,
    );
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    validatePath(target, "symlink");
    validatePath(linkPath, "symlink");
    if (!this.allowSymlinks) {
      throw new Error(`EACCES: symlinks are disabled, symlink '${linkPath}'`);
    }
    this.assertWritable(`symlink '${linkPath}'`);

    throw new Error(
      `ENOTSUP: drive does not support creating symbolic links, symlink '${linkPath}'`,
    );
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    validatePath(existingPath, "link");
    validatePath(newPath, "link");
    this.assertWritable(`link '${newPath}'`);

    throw new Error(
      `ENOTSUP: drive does not support hard links, link '${newPath}'`,
    );
  }

  async readlink(path: string): Promise<string> {
    validatePath(path, "readlink");
    const resolved = await this.resolvePathComponents(path, {
      followFinal: false,
      operation: "readlink",
    });
    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, readlink '${path}'`);
    }

    if (raw.source === "remote") {
      if (raw.stat.type !== "symlink" || !raw.stat.linkTarget) {
        throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
      }
      const rawTarget = raw.stat.linkTarget;
      const symlinkDrivePath = this.toDrivePath(resolved);
      if (symlinkDrivePath === null) {
        return basename(normalizePath(rawTarget));
      }

      if (rawTarget.startsWith("/")) {
        const virtualTarget = this.fromDrivePath(rawTarget);
        return virtualTarget ?? basename(normalizePath(rawTarget));
      }

      // Walk relative target step-by-step to detect any intermediate escape
      // out of `this.root` (e.g. `../secret-tenant/file.txt` must never
      // disclose the root prefix name even if it re-enters `this.root`).
      let cur = dirname(symlinkDrivePath);
      let escapedRoot = false;
      for (const seg of rawTarget.split("/")) {
        if (!seg || seg === ".") continue;
        cur = seg === ".." ? dirname(cur) : joinPath(cur, seg);
        if (!isSameOrDescendantPath(this.root, cur)) {
          escapedRoot = true;
        }
      }

      if (!isSameOrDescendantPath(this.root, cur)) {
        return basename(cur);
      }
      if (escapedRoot) {
        const virtualTarget = this.fromDrivePath(cur);
        if (virtualTarget !== null) {
          return relativeVirtualPath(dirname(resolved), virtualTarget);
        }
        return basename(cur);
      }
      return rawTarget;
    }

    throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
  }

  async realpath(path: string): Promise<string> {
    validatePath(path, "realpath");
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "realpath",
    });
    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, realpath '${path}'`);
    }
    return resolved;
  }

  // ==================== Flush & Cache Promotion ====================

  /**
   * Commit all buffered local changes to the remote Vercel Drive.
   *
   * - Emits minimal ordered operations: deduplicated `rm`s, non-implied `mkdir`s,
   *   direct `writeFile`s (<= 3.5 MiB), and tar `import()` for files > 3.5 MiB.
   * - Chunks `drive.fs.batch()` calls to <= 50 ops and conservative body size.
   * - Preserves unapplied dirty state on partial batch failures (`appliedOps` / `opIndex`).
   * - Promotes committed entries into the clean read cache on success so subsequent
   *   reads remain immediately consistent despite remote live `head` read lag.
   */
  flush(
    options?: VercelDriveFsFlushOptions,
  ): Promise<VercelDriveFsFlushResult> {
    return this.serialize(() => this.flushUnlocked(options));
  }

  private async flushUnlocked(
    options?: VercelDriveFsFlushOptions,
  ): Promise<VercelDriveFsFlushResult> {
    this.assertWritable("flush");

    const { signal, cleanup } = combineAbortSignals(
      this.defaultSignal,
      options?.signal,
    );
    try {
      return await this.flushWithSignal(options, signal);
    } finally {
      cleanup();
    }
  }

  private async flushWithSignal(
    options: VercelDriveFsFlushOptions | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VercelDriveFsFlushResult> {
    if (!this.hasPendingChanges()) {
      if (options?.force && typeof this.driveFs.flush === "function") {
        const res = await this.runDriveCall(
          () =>
            this.driveFs.flush?.({ signal }) ??
            Promise.resolve({ revision: null }),
        );
        return {
          revision: res.revision ?? null,
          opsApplied: 0,
          importedFiles: 0,
        };
      }
      return { revision: null, opsApplied: 0, importedFiles: 0 };
    }

    if (this.applied.size > 0 && options?.ifRevision !== undefined) {
      throw Object.assign(
        new Error(
          "revision_conflict: cannot use ifRevision while recovering unflushed writes from an earlier partial flush; retry flush() without ifRevision to commit pending changes",
        ),
        { code: "revision_conflict", pending: true },
      );
    }

    const dirtyFiles: Array<{ virtualPath: string; entry: OverlayFileEntry }> =
      [];
    const dirtyDirs: Array<{ virtualPath: string; entry: OverlayDirEntry }> =
      [];

    for (const [vPath, entry] of this.overlay) {
      if (!entry.dirty) continue;
      if (!this.isUnderMount(vPath)) continue;
      if (entry.type === "file") {
        dirtyFiles.push({ virtualPath: vPath, entry });
      } else if (entry.type === "directory") {
        if (vPath === this.mountPoint && this.root === "/") {
          continue;
        }
        dirtyDirs.push({ virtualPath: vPath, entry });
      }
    }

    dirtyFiles.sort((a, b) => compareCodeUnits(a.virtualPath, b.virtualPath));
    dirtyDirs.sort((a, b) => compareCodeUnits(a.virtualPath, b.virtualPath));

    const smallWrites: PlannedWriteOp[] = [];
    const largeFiles: PlannedLargeFile[] = [];

    for (const { virtualPath, entry } of dirtyFiles) {
      const drivePath = this.toDrivePath(virtualPath);
      if (drivePath === null) continue;
      const bytes = this.materializeOverlayFile(entry);

      if (bytes.byteLength > MAX_DIRECT_WRITE_BYTES) {
        if (typeof this.driveFs.import !== "function") {
          throw new Error(
            `EFBIG: file exceeds ${MAX_DIRECT_WRITE_BYTES} bytes and drive does not support archive import, flush '${virtualPath}'`,
          );
        }
        const relToMount = this.getRelativeToMount(virtualPath) ?? "/";
        const tarEntryName = relToMount.startsWith("/")
          ? relToMount.slice(1)
          : relToMount;
        largeFiles.push({
          virtualPath,
          tarEntryName,
          mode: normalizePermissionMode(entry.mode, DEFAULT_FILE_MODE),
          mtime: entry.mtime,
          bytes,
        });
      } else {
        smallWrites.push({
          kind: "writeFile",
          virtualPath,
          op: {
            op: "writeFile",
            path: drivePath,
            data: bytes,
            mode: normalizePermissionMode(entry.mode, DEFAULT_FILE_MODE),
          },
          rawBytes: bytes.byteLength,
          encodedBytes: estimateBatchOpEncodedBytes(
            drivePath,
            bytes.byteLength,
          ),
        });
      }
    }

    const deletePaths = Array.from(this.pendingRemoteDeletes.keys()).sort(
      compareCodeUnits,
    );
    const dedupedDeletes: string[] = [];
    for (const candidate of deletePaths) {
      const coveredByAncestor = dedupedDeletes.some(
        (ancestor) =>
          this.pendingRemoteDeletes.get(ancestor)?.recursive === true &&
          isSameOrDescendantPath(ancestor, candidate),
      );
      if (!coveredByAncestor) {
        dedupedDeletes.push(candidate);
      }
    }
    // Emit deeper deletes before shallower non-recursive directory deletes
    // (e.g., `rm /d/a.txt` followed by non-recursive `rm /d`).
    dedupedDeletes.sort((a, b) => {
      const depthDiff = b.split("/").length - a.split("/").length;
      return depthDiff !== 0 ? depthDiff : compareCodeUnits(a, b);
    });

    const rmOps: PlannedRmOp[] = [];
    for (const virtualPath of dedupedDeletes) {
      const drivePath = this.toDrivePath(virtualPath);
      if (drivePath === null) continue;
      const recursive =
        this.pendingRemoteDeletes.get(virtualPath)?.recursive === true;
      rmOps.push({
        kind: "rm",
        virtualPath,
        op: recursive
          ? { op: "rm", path: drivePath, recursive: true }
          : { op: "rm", path: drivePath },
        rawBytes: 0,
        encodedBytes: estimateBatchOpEncodedBytes(drivePath, 0),
      });
    }

    const renameOps: PlannedRenameOp[] = [];
    for (const r of this.pendingRenames) {
      const oldDrivePath = this.toDrivePath(r.oldPath);
      const newDrivePath = this.toDrivePath(r.newPath);
      if (oldDrivePath === null || newDrivePath === null) continue;
      renameOps.push({
        kind: "rename",
        virtualPath: r.newPath,
        oldVirtualPath: r.oldPath,
        entryType: r.type,
        op: { op: "rename", oldPath: oldDrivePath, newPath: newDrivePath },
        rawBytes: 0,
        encodedBytes: estimateBatchOpEncodedBytes(
          `${oldDrivePath}${newDrivePath}`,
          0,
        ),
      });
    }

    const allFilePaths = dirtyFiles.map((item) => item.virtualPath);
    const prereqMkdirOps: PlannedMkdirOp[] = [];
    const mkdirOps: PlannedMkdirOp[] = [];

    for (const item of dirtyDirs) {
      const { virtualPath, entry } = item;
      const isRenameDestAncestor = this.pendingRenames.some(
        (r) =>
          r.newPath !== virtualPath &&
          isSameOrDescendantPath(virtualPath, r.newPath),
      );
      const isUnderRenameOld = this.pendingRenames.some((r) =>
        isSameOrDescendantPath(r.oldPath, virtualPath),
      );

      if (isRenameDestAncestor && !isUnderRenameOld) {
        const drivePath = this.toDrivePath(virtualPath);
        if (drivePath === null) continue;
        prereqMkdirOps.push({
          kind: "mkdir",
          virtualPath,
          op: {
            op: "mkdir",
            path: drivePath,
            recursive: true,
            mode: normalizePermissionMode(entry.mode, DEFAULT_DIR_MODE),
          },
          rawBytes: 0,
          encodedBytes: estimateBatchOpEncodedBytes(drivePath, 0),
        });
        continue;
      }

      const hasChildFile = allFilePaths.some(
        (fp) => fp !== virtualPath && isSameOrDescendantPath(virtualPath, fp),
      );
      const hasChildDirtyDir = dirtyDirs.some(
        (other) =>
          other.virtualPath !== virtualPath &&
          isSameOrDescendantPath(virtualPath, other.virtualPath),
      );

      if (
        entry.mode === DEFAULT_DIR_MODE &&
        (hasChildFile || hasChildDirtyDir)
      ) {
        continue;
      }

      const drivePath = this.toDrivePath(virtualPath);
      if (drivePath === null) continue;
      mkdirOps.push({
        kind: "mkdir",
        virtualPath,
        op: {
          op: "mkdir",
          path: drivePath,
          recursive: true,
          mode: normalizePermissionMode(entry.mode, DEFAULT_DIR_MODE),
        },
        rawBytes: 0,
        encodedBytes: estimateBatchOpEncodedBytes(drivePath, 0),
      });
    }

    const plannedOps: PlannedBatchOp[] = [
      ...prereqMkdirOps,
      ...renameOps,
      ...rmOps,
      ...mkdirOps,
      ...smallWrites,
    ];
    const hasBatch = typeof this.driveFs.batch === "function";

    if (
      hasBatch &&
      plannedOps.length > 0 &&
      typeof this.driveFs.flush !== "function"
    ) {
      throw new Error("ENOTSUP: drive batch writes require standalone flush()");
    }

    if (!hasBatch) {
      for (const item of plannedOps) {
        if (item.kind === "rm" && typeof this.driveFs.rm !== "function") {
          throw new Error(
            "EROFS: remote drive does not support rm() or batch(), flush",
          );
        }
        if (item.kind === "mkdir" && typeof this.driveFs.mkdir !== "function") {
          throw new Error(
            "EROFS: remote drive does not support mkdir() or batch(), flush",
          );
        }
        if (
          item.kind === "writeFile" &&
          typeof this.driveFs.writeFile !== "function"
        ) {
          throw new Error(
            "EROFS: remote drive does not support writeFile() or batch(), flush",
          );
        }
        if (
          item.kind === "rename" &&
          typeof this.driveFs.rename !== "function"
        ) {
          throw new Error(
            "EROFS: remote drive does not support rename() or batch(), flush",
          );
        }
      }
    }

    let opsApplied = 0;
    let importedFiles = 0;
    let lastRevision: string | null = null;

    let guard = options?.ifRevision;
    // A revision guard is valid only on the first change after a commit.
    const nextIfRevision = (): string | undefined => {
      const revision = guard;
      guard = undefined;
      return revision;
    };

    const commit = async (): Promise<void> => {
      if (!this.driveFs.flush) {
        throw new Error("ENOTSUP: pending drive changes require flush()");
      }
      const flush = this.driveFs.flush.bind(this.driveFs);
      const res = await this.runDriveCall(() => flush({ signal }));
      this.markCommitted();
      lastRevision = res.revision;
    };

    const apply = async (
      batchOps: PlannedBatchOp[],
      imports: PlannedLargeFile[],
    ): Promise<void> => {
      if (batchOps.length > 0) {
        if (hasBatch) {
          const chunks = chunkBatchOps(batchOps);
          for (let i = 0; i < chunks.length; i++) {
            let remaining = chunks[i];
            const isFinalChunk =
              i === chunks.length - 1 && imports.length === 0;
            while (remaining.length > 0) {
              const ifRevision = nextIfRevision();
              const rawOps = toRawBatchOps(remaining);

              try {
                const res = await this.runDriveCall(async () =>
                  this.driveFs.batch?.(rawOps, {
                    ifRevision,
                    flush: isFinalChunk,
                    signal,
                  }),
                );
                for (const item of remaining) {
                  this.markBatchOpApplied(item);
                }
                if (isFinalChunk) this.markCommitted();
                opsApplied += remaining.length;
                if (res && typeof res.revision === "string") {
                  lastRevision = res.revision;
                }
                remaining = [];
              } catch (error) {
                rethrowFatalExecutionError(error);
                const { code, appliedOps, opIndex, revision } =
                  getDriveErrorDetails(error);
                const confirmedCount = Math.min(
                  Math.max(0, Math.floor(appliedOps ?? opIndex ?? 0)),
                  remaining.length,
                );
                for (let k = 0; k < confirmedCount; k++) {
                  this.markBatchOpApplied(remaining[k]);
                }
                opsApplied += confirmedCount;
                if (confirmedCount > 0 && typeof revision === "string") {
                  this.markCommitted();
                }
                const failedIdx =
                  opIndex !== undefined
                    ? Math.floor(opIndex)
                    : appliedOps !== undefined
                      ? Math.floor(appliedOps)
                      : remaining.length === 1
                        ? 0
                        : -1;
                if (
                  code === "ENOENT" &&
                  failedIdx >= 0 &&
                  failedIdx < remaining.length &&
                  remaining[failedIdx].kind === "rm"
                ) {
                  // Target was already deleted (retry resend or concurrent rm).
                  this.markBatchOpApplied(remaining[failedIdx], {
                    alreadyGone: true,
                  });
                  opsApplied++;
                  if (
                    ifRevision !== undefined &&
                    failedIdx === 0 &&
                    this.applied.size === 0
                  ) {
                    guard = ifRevision;
                  }
                  remaining = remaining.slice(failedIdx + 1);
                  continue;
                }
                throw error;
              }
            }
          }
        } else {
          for (const item of batchOps) {
            const ifRevision = nextIfRevision();
            let alreadyGone = false;
            if (item.kind === "rm") {
              try {
                await this.runDriveCall(async () => {
                  await this.driveFs.rm?.(
                    item.op.path,
                    item.op.recursive
                      ? { recursive: true, ifRevision, signal }
                      : { ifRevision, signal },
                  );
                });
              } catch (error) {
                rethrowFatalExecutionError(error);
                if (getDriveErrorDetails(error).code !== "ENOENT") {
                  throw error;
                }
                alreadyGone = true;
                if (ifRevision !== undefined && this.applied.size === 0) {
                  guard = ifRevision;
                }
              }
            } else if (item.kind === "rename") {
              await this.runDriveCall(async () => {
                await this.driveFs.rename?.(item.op.oldPath, item.op.newPath, {
                  ifRevision,
                  signal,
                });
              });
            } else if (item.kind === "mkdir") {
              await this.runDriveCall(async () => {
                await this.driveFs.mkdir?.(item.op.path, {
                  recursive: true,
                  mode: item.op.mode,
                  ifRevision,
                  signal,
                });
              });
            } else {
              await this.runDriveCall(async () => {
                await this.driveFs.writeFile?.(item.op.path, item.op.data, {
                  mode: item.op.mode,
                  ifRevision,
                  signal,
                });
              });
            }
            this.markBatchOpApplied(item, { alreadyGone });
            if (!this.driveFs.flush) this.markCommitted();
            opsApplied++;
          }
        }
      }

      if (imports.length > 0) {
        // Import large files one tar archive at a time to keep peak archive
        // memory bounded to a single file rather than all large files combined.
        for (const largeFile of imports) {
          const tarBytes = await packLargeFilesTar([largeFile]);
          const ifRevision = nextIfRevision();
          try {
            const importRes = await this.runDriveCall(async () =>
              this.driveFs.import?.(tarBytes, {
                path: this.root,
                ifRevision,
                signal,
              }),
            );
            this.markOverlayApplied(largeFile.virtualPath);
            this.markCommitted();
            opsApplied++;
            importedFiles++;
            if (importRes && typeof importRes.revision === "string") {
              lastRevision = importRes.revision;
            }
          } catch (error) {
            rethrowFatalExecutionError(error);
            const { entriesApplied, revision } = getDriveErrorDetails(error);
            if ((entriesApplied ?? 0) >= 1) {
              this.markOverlayApplied(largeFile.virtualPath);
              if (typeof revision === "string") {
                this.markCommitted();
              }
            }
            throw error;
          }
        }
      } else if (this.applied.size > 0) {
        await commit();
      }
    };

    // A move can include locally edited files and imported children, so a
    // remote rename alone cannot reproduce it. Commit the destination first.
    // Keep a recreated source together with its prerequisite recursive rm.
    // Plan every stage before submitting any operation, so a cycle fails
    // without partially changing the drive.
    const deleteRoots = new Map(
      [...this.moves.keys()].map((source) => {
        // Pick the shallowest ancestor delete covering `source` (including
        // non-recursive `rmdir` parents), so removing a now-empty parent waits
        // until after the deferred move-source deletion runs.
        let shallowest: string | undefined;
        for (const path of dedupedDeletes) {
          if (
            isSameOrDescendantPath(path, source) &&
            (shallowest === undefined || path.length < shallowest.length)
          ) {
            shallowest = path;
          }
        }
        return [source, shallowest];
      }),
    );
    const pendingSources = new Set(this.moves.keys());
    const stages: Array<{
      ops: PlannedBatchOp[];
      imports: PlannedLargeFile[];
      sources: string[];
    }> = [];
    let remainingOps = plannedOps;
    let remainingImports = largeFiles;
    while (pendingSources.size > 0) {
      const roots = [...pendingSources].map(
        (source) => deleteRoots.get(source) ?? source,
      );
      const deferred = (path: string) =>
        roots.some((root) => isSameOrDescendantPath(root, path));
      const ready = [...this.moves].filter(
        ([source, destinations]) =>
          pendingSources.has(source) &&
          [...destinations].every(
            (dest) =>
              (source === dest && !deleteRoots.get(source)) ||
              !roots.some(
                (root) =>
                  isSameOrDescendantPath(root, dest) ||
                  isSameOrDescendantPath(dest, root),
              ),
          ),
      );
      if (!ready.length) {
        throw new Error("ENOTSUP: cyclic moves require an intermediate flush");
      }
      const sources = ready.map(([source]) => source);
      stages.push({
        ops: remainingOps.filter((item) => !deferred(item.virtualPath)),
        imports: remainingImports.filter((item) => !deferred(item.virtualPath)),
        sources,
      });
      remainingOps = remainingOps.filter((item) => deferred(item.virtualPath));
      remainingImports = remainingImports.filter((item) =>
        deferred(item.virtualPath),
      );
      for (const source of sources) pendingSources.delete(source);
    }
    for (const { ops, imports, sources } of stages) {
      await apply(ops, imports);
      for (const source of sources) {
        this.moves.delete(source);
      }
      guard = lastRevision ?? guard;
    }
    await apply(remainingOps, remainingImports);

    return {
      revision: lastRevision,
      opsApplied,
      importedFiles,
    };
  }

  private markBatchOpApplied(
    item: PlannedBatchOp,
    options?: { alreadyGone?: boolean },
  ): void {
    const target = item.virtualPath;
    if (item.kind === "rename") {
      const idx = this.pendingRenames.findIndex(
        (r) => r.oldPath === item.oldVirtualPath && r.newPath === target,
      );
      if (idx !== -1) {
        const [appliedRename] = this.pendingRenames.splice(idx, 1);
        this.appliedRenames.push(appliedRename);
      }
      this.applied.set(item.oldVirtualPath, null);
      this.applied.set(target, item.entryType);
      return;
    }
    if (item.kind !== "rm") {
      this.markOverlayApplied(target);
      return;
    }
    if (item.op.recursive) {
      for (const key of this.pendingRemoteDeletes.keys()) {
        if (isSameOrDescendantPath(target, key)) {
          this.pendingRemoteDeletes.delete(key);
        }
      }
      for (const key of this.applied.keys()) {
        if (isSameOrDescendantPath(target, key)) this.applied.delete(key);
      }
    } else {
      this.pendingRemoteDeletes.delete(target);
      this.applied.delete(target);
    }
    this.invalidateCache(target);
    if (options?.alreadyGone) {
      this.whiteouts.delete(target);
      this.statCache.set(target, {
        stat: null,
        fetchedAt: Date.now(),
        committed: true,
      });
      return;
    }
    this.applied.set(target, null);
  }

  private markOverlayApplied(path: string): void {
    // A child operation also creates any implied default-mode parents.
    let current = path;
    while (true) {
      const entry = this.overlay.get(current);
      if (
        entry?.dirty &&
        (current === path ||
          (entry.type === "directory" && entry.mode === DEFAULT_DIR_MODE))
      ) {
        entry.dirty = false;
        this.applied.set(current, entry.type === "file" ? "file" : "dir");
      }
      if (current === this.mountPoint || current === "/") break;
      current = dirname(current);
    }
  }

  private markCommitted(): void {
    const now = Date.now();
    // Promote cached metadata & content for committed server-side renames
    // so reads remain immediately consistent even if remote `head` lags.
    for (const r of this.appliedRenames) {
      const oldStatEntry = this.statCache.get(r.oldPath);
      const newDrivePath = this.toDrivePath(r.newPath);
      if (oldStatEntry?.stat && newDrivePath !== null) {
        this.statCache.set(r.newPath, {
          committed: true,
          contentHash: oldStatEntry.contentHash,
          stat: { ...oldStatEntry.stat, path: newDrivePath },
          fetchedAt: now,
        });
      }
      const oldContent = this.contentCache.get(r.oldPath);
      if (oldContent) {
        this.cacheFileContent(r.newPath, oldContent.data, now);
      }
      if (r.type === "dir") {
        // Transfer any cached descendants from oldPath -> newPath and drop stale dir caches.
        const oldPrefix = `${r.oldPath}/`;
        for (const [key, cached] of Array.from(this.statCache.entries())) {
          if (!key.startsWith(oldPrefix)) continue;
          const mappedKey = r.newPath + key.slice(r.oldPath.length);
          const mappedDrive = this.toDrivePath(mappedKey);
          if (cached.stat && mappedDrive !== null) {
            this.statCache.set(mappedKey, {
              committed: true,
              contentHash: cached.contentHash,
              stat: { ...cached.stat, path: mappedDrive },
              fetchedAt: now,
            });
          }
          this.statCache.delete(key);
        }
        for (const [key, cached] of Array.from(this.contentCache.entries())) {
          if (!key.startsWith(oldPrefix)) continue;
          const mappedKey = r.newPath + key.slice(r.oldPath.length);
          this.cacheFileContent(mappedKey, cached.data, now);
          this.cachedContentBytes -= cached.data.byteLength;
          this.contentCache.delete(key);
        }
      }
      this.invalidateCache(r.oldPath);
      const newParent = dirname(r.newPath);
      this.dirCache.delete(newParent);
    }
    this.appliedRenames.length = 0;

    for (const [path, type] of this.applied) {
      if (type === null) {
        this.whiteouts.delete(path);
        this.statCache.set(path, {
          stat: null,
          fetchedAt: now,
          committed: true,
        });
        continue;
      }
      // A later edit may have superseded the acknowledged version.
      const entry = this.overlay.get(path);
      if (!entry || entry.dirty) continue;
      this.deleteOverlayEntry(path);
      if (entry.type === "directory") {
        this.promoteDirToCache(path, entry.mode, entry.mtime, now);
      } else {
        this.promoteFileToCache(
          path,
          entry.content,
          entry.mode,
          entry.mtime,
          now,
        );
      }
    }
    this.applied.clear();
  }

  private promoteDirToCache(
    virtualPath: string,
    mode: number,
    mtime: Date,
    now: number,
  ): void {
    const drivePath = this.toDrivePath(virtualPath);
    if (drivePath === null) return;

    const previous = this.committedStat(virtualPath);
    this.statCache.set(virtualPath, {
      committed: true,
      replaced:
        previous?.stat === null ||
        previous?.replaced ||
        this.opaqueDirs.has(virtualPath),
      stat: {
        path: drivePath,
        type: "dir",
        size: 0,
        mode,
        mtime: mtime.getTime(),
      },
      fetchedAt: now,
    });

    this.opaqueDirs.delete(virtualPath);
  }

  private promoteFileToCache(
    virtualPath: string,
    bytes: Uint8Array,
    mode: number,
    mtime: Date,
    now: number,
  ): void {
    const drivePath = this.toDrivePath(virtualPath);
    if (drivePath === null) return;

    this.statCache.set(virtualPath, {
      committed: true,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      stat: {
        path: drivePath,
        type: "file",
        size: bytes.byteLength,
        mode,
        mtime: mtime.getTime(),
      },
      fetchedAt: now,
    });
    this.cacheFileContent(virtualPath, bytes, now);
    this.opaqueDirs.delete(virtualPath);
  }
}
