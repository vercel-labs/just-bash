/**
 * VercelDriveFs - Buffered copy-on-write IFileSystem backed by `@vercel/drives`.
 *
 * - Node ESM; only open() loads the optional Drive client at runtime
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
  type CreateExclusiveOptions,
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
  VercelDriveFsOpenOptions,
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
  resolveSymlinkTarget,
  resolvePath as resolveVPath,
  rethrowFatalExecutionError,
  SYMLINK_MODE,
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

interface OverlaySymlinkEntry {
  type: "symlink";
  target: string;
  mode: number;
  mtime: Date;
  dirty: boolean;
}

type OverlayEntry = OverlayFileEntry | OverlayDirEntry | OverlaySymlinkEntry;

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
   * Remote virtual paths that require `rm({ recursive: true })` on `flush()`,
   * mapped to their remote entry type.
   */
  private readonly pendingRemoteDeletes: Map<string, DriveFsStatLike["type"]> =
    new Map();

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
  private commitPending = false;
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

  /**
   * Look up a Vercel Drive via `Drive.get(...)` and wrap it in a `VercelDriveFs`.
   */
  static async open(options: VercelDriveFsOpenOptions): Promise<VercelDriveFs> {
    const driveInput =
      typeof options.drive === "string"
        ? { name: options.drive }
        : options.drive;
    const { signal, cleanup } = combineAbortSignals(
      options.signal,
      driveInput.signal,
    );
    try {
      const hasExplicitCredentials =
        driveInput.token !== undefined ||
        driveInput.projectId !== undefined ||
        driveInput.teamId !== undefined;
      if (
        hasExplicitCredentials &&
        (!driveInput.token || !driveInput.projectId || !driveInput.teamId)
      ) {
        throw new TypeError(
          "VercelDriveFs.open: token, projectId, and teamId must all be provided together",
        );
      }

      const params =
        driveInput.token && driveInput.projectId && driveInput.teamId
          ? {
              name: driveInput.name,
              token: driveInput.token,
              projectId: driveInput.projectId,
              teamId: driveInput.teamId,
              fetch: driveInput.fetch,
              signal,
            }
          : {
              name: driveInput.name,
              fetch: driveInput.fetch,
              signal,
            };

      const drive = await DefenseInDepthBox.runTrustedAsync(async () => {
        const { Drive } = await import("@vercel/drives");
        return Drive.get(params);
      });
      return new VercelDriveFs({
        ...options,
        drive: unwrapDriveFs(drive),
      });
    } finally {
      cleanup();
    }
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

  /** True when there are unflushed local writes, mkdirs, deletes, or symlinks. */
  hasPendingChanges(): boolean {
    if (this.commitPending || this.pendingRemoteDeletes.size > 0) return true;
    for (const entry of this.overlay.values()) {
      if (entry.dirty) return true;
    }
    return false;
  }

  /** Inspect pending unflushed changes under the mount point. */
  getPendingChanges(): VercelDriveFsPendingSummary {
    const writes: string[] = [];
    const mkdirs: string[] = [];
    const symlinks: string[] = [];
    const deletes: string[] = Array.from(this.pendingRemoteDeletes.keys()).sort(
      compareCodeUnits,
    );

    for (const [vPath, entry] of this.overlay) {
      if (!entry.dirty) continue;
      if (entry.type === "file") {
        writes.push(vPath);
      } else if (entry.type === "directory") {
        mkdirs.push(vPath);
      } else if (entry.type === "symlink") {
        symlinks.push(vPath);
      }
    }

    writes.sort(compareCodeUnits);
    mkdirs.sort(compareCodeUnits);
    symlinks.sort(compareCodeUnits);

    return {
      hasPendingChanges: this.hasPendingChanges(),
      writes,
      mkdirs,
      deletes,
      symlinks,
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
    const normalized = normalizePath(targetPath);
    const drivePath = this.toDrivePath(normalized);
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
    dirChildren.set(normalized, new Set());
    let cachedCount = 0;

    for (const entry of entries) {
      const vPath = this.fromDrivePath(entry.path);
      if (vPath === null) continue;
      if (!isSameOrDescendantPath(normalized, vPath)) continue;

      if (!this.cacheListingStat(vPath, entry, now)) continue;
      cachedCount++;

      if (entry.type === "dir") {
        if (!dirChildren.has(vPath)) {
          dirChildren.set(vPath, new Set());
        }
      }

      if (vPath !== normalized) {
        let cur = vPath;
        while (cur !== normalized && cur !== "/") {
          const parent = dirname(cur);
          let set = dirChildren.get(parent);
          if (!set) {
            set = new Set();
            dirChildren.set(parent, set);
          }
          set.add(basename(cur));
          cur = parent;
        }
      }
    }

    for (const [dirPath, childSet] of dirChildren) {
      this.dirCache.set(dirPath, {
        children: Array.from(childSet).sort(compareCodeUnits),
        fetchedAt: now,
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
    if (entry.type === "symlink") return "";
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

  private cacheListingStat(
    path: string,
    stat: DriveFsStatLike,
    now: number,
  ): boolean {
    if (this.belowReplacedDir(path)) return false;
    if (!this.committedStat(path)) {
      this.statCache.set(path, { stat, fetchedAt: now });
    }
    return true;
  }

  private async getRemoteStat(
    virtualNormalized: string,
  ): Promise<DriveFsStatLike | null> {
    const drivePath = this.toDrivePath(virtualNormalized);
    if (drivePath === null) return null;

    const cached = this.statCache.get(virtualNormalized);
    if (cached && this.isCacheFresh(cached.fetchedAt)) {
      return cached.stat;
    }
    if (this.belowReplacedDir(virtualNormalized)) return null;

    if (virtualNormalized !== this.mountPoint) {
      const parent = dirname(virtualNormalized);
      const cachedParentDir = this.dirCache.get(parent);
      if (cachedParentDir && this.isCacheFresh(cachedParentDir.fetchedAt)) {
        const name = basename(virtualNormalized);
        if (!cachedParentDir.children.includes(name)) return null;
      }
    }

    try {
      const stat = await this.runDriveCall(() =>
        this.driveFs.stat(drivePath, {
          ref: this.ref,
          signal: this.defaultSignal,
        }),
      );
      const committed = this.committedStat(virtualNormalized);
      if (committed) return committed.stat;
      if (this.belowReplacedDir(virtualNormalized)) return null;
      this.statCache.set(virtualNormalized, {
        stat,
        fetchedAt: Date.now(),
      });
      return stat;
    } catch (error) {
      rethrowFatalExecutionError(error);
      const { code } = getDriveErrorDetails(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return this.committedStat(virtualNormalized)?.stat ?? null;
      }
      throw error;
    }
  }

  private async getRemoteDirChildren(
    virtualDir: string,
    originalPath: string,
    allowMissing: boolean,
  ): Promise<string[]> {
    const drivePath = this.toDrivePath(virtualDir);
    if (drivePath === null) return [];

    const cached = this.dirCache.get(virtualDir);
    if (cached && this.isCacheFresh(cached.fetchedAt)) {
      return cached.children;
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
        return [];
      }
      normalizeDriveError(error, originalPath, "scandir");
    }

    const now = Date.now();
    const childNames = new Set<string>();
    const prefix = virtualDir === "/" ? "/" : `${virtualDir}/`;

    for (const entry of entries) {
      const vPath = this.fromDrivePath(entry.path);
      if (vPath === null) continue;
      if (!this.cacheListingStat(vPath, entry, now)) continue;
      if (vPath === virtualDir) continue;
      if (vPath.startsWith(prefix)) {
        const rest = vPath.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1 && rest.length > 0) {
          childNames.add(rest);
        } else if (slashIdx > 0) {
          childNames.add(rest.slice(0, slashIdx));
        }
      }
    }

    const sorted = Array.from(childNames).sort(compareCodeUnits);
    this.dirCache.set(virtualDir, { children: sorted, fetchedAt: now });
    return sorted;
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
    if (rawEntry.source === "overlay" && rawEntry.entry.type === "symlink") {
      return resolveSymlinkTarget(symlinkVirtualPath, rawEntry.entry.target);
    }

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
      operation: string;
      allowMissingFinal?: boolean;
    },
  ): Promise<string> {
    const normalized = normalizePath(path);
    if (normalized === "/") return "/";

    let queue = normalized.slice(1).split("/");
    let resolved = "";
    let hops = 0;

    while (queue.length > 0) {
      const part = queue.shift();
      if (!part) continue;
      const isFinal = queue.length === 0;
      const candidate = `${resolved}/${part}`;

      if (this.isMountOrAncestor(candidate)) {
        resolved = candidate;
        continue;
      }

      const raw = await this.inspectRawEntry(candidate);
      if (!raw) {
        if (isFinal && options.allowMissingFinal) {
          return candidate;
        }
        throw new Error(
          `ENOENT: no such file or directory, ${options.operation} '${path}'`,
        );
      }

      const isSymlink =
        (raw.source === "overlay" && raw.entry.type === "symlink") ||
        (raw.source === "remote" && raw.stat.type === "symlink");

      if (isSymlink) {
        if (isFinal && !options.followFinal) {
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

      if (!isFinal && !isDir) {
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
  ): Promise<{ parent: string; name: string }> {
    const normalized = normalizePath(path);
    if (normalized === "/") {
      throw new Error(
        `EISDIR: illegal operation on a directory, ${operation} '${path}'`,
      );
    }

    const parentRaw = dirname(normalized);
    const name = basename(normalized);
    if (parentRaw === "/") {
      return { parent: "/", name };
    }

    let queue = parentRaw.slice(1).split("/");
    let resolved = "";
    let hops = 0;

    while (queue.length > 0) {
      const part = queue.shift();
      if (!part) continue;
      const candidate = `${resolved}/${part}`;

      if (this.isMountOrAncestor(candidate)) {
        resolved = candidate;
        continue;
      }

      const raw = await this.inspectRawEntry(candidate);
      if (!raw) {
        if (!createParents) {
          throw new Error(
            `ENOENT: no such file or directory, ${operation} '${path}'`,
          );
        }
        this.insertOverlayDir(candidate, DEFAULT_DIR_MODE, new Date());
        resolved = candidate;
        continue;
      }

      const isSymlink =
        (raw.source === "overlay" && raw.entry.type === "symlink") ||
        (raw.source === "remote" && raw.stat.type === "symlink");

      if (isSymlink) {
        if (!this.allowSymlinks) {
          throw new Error(`EACCES: permission denied, ${operation} '${path}'`);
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
  }

  private insertOverlayDir(path: string, mode: number, mtime: Date): void {
    const dirty = this.isUnderMount(path);
    const wasWhiteout = this.whiteouts.delete(path);
    if (wasWhiteout && this.pendingRemoteDeletes.has(path)) {
      this.opaqueDirs.add(path);
    }
    this.setOverlayEntry(path, {
      type: "directory",
      mode,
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
    this.setOverlayEntry(path, {
      type: "file",
      content,
      mode,
      mtime,
      dirty,
    });
    const wasWhiteout = this.whiteouts.delete(path);
    const pendingRemoteType = this.pendingRemoteDeletes.get(path);
    if (pendingRemoteType === "file") {
      this.pendingRemoteDeletes.delete(path);
    } else if (wasWhiteout && pendingRemoteType !== undefined) {
      this.opaqueDirs.add(path);
    }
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
      if (entry.type === "symlink") {
        return {
          isFile: false,
          isDirectory: false,
          isSymbolicLink: true,
          mode: entry.mode,
          size: entry.target.length,
          mtime: entry.mtime,
        };
      }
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

      const isSymlink =
        (raw.source === "overlay" && raw.entry.type === "symlink") ||
        (raw.source === "remote" && raw.stat.type === "symlink");

      if (isSymlink) {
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

    const drivePath = this.toDrivePath(resolved);
    if (drivePath === null) {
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

    const cached = this.getCachedFileContent(resolved);
    if (cached) {
      return new Uint8Array(cached);
    }

    const expectedHash = this.committedStat(resolved)?.contentHash;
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

    if (this.statCache.get(resolved)?.stat === remoteStat) {
      this.cacheFileContent(resolved, bytes, Date.now());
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
    if (path.endsWith("/")) {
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
    if (path.endsWith("/")) {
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
    this.overlay.set(targetPath, {
      type: "file",
      content: existingBuffer,
      appendChunks: [newChunk],
      mode: existingMode ?? DEFAULT_FILE_MODE,
      mtime: new Date(),
      dirty,
    });
    this.overlayBytes += totalAdded;
    this.whiteouts.delete(targetPath);
    if (this.pendingRemoteDeletes.get(targetPath) === "file") {
      this.pendingRemoteDeletes.delete(targetPath);
    }
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    try {
      const resolved = await this.resolvePathComponents(path, {
        followFinal: false,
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
    );
    const targetPath = joinPath(parent, name);
    const existingRaw = await this.inspectRawEntry(targetPath);

    if (existingRaw) {
      if (!options?.recursive) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      const isSymlink =
        (existingRaw.source === "overlay" &&
          existingRaw.entry.type === "symlink") ||
        (existingRaw.source === "remote" &&
          existingRaw.stat.type === "symlink");
      if (isSymlink) {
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

  createExclusive(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    return this.serialize(() => this.createExclusiveUnlocked(path, options));
  }

  private async createExclusiveUnlocked(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    const syscall = options.directory ? "mkdir" : "open";
    validatePath(path, syscall);
    this.assertWritable(`${syscall} '${path}'`);
    if (!options.directory && path.endsWith("/")) {
      throw new Error(
        `EISDIR: illegal operation on a directory, ${syscall} '${path}'`,
      );
    }

    const { parent, name } = await this.resolveParentForCreate(
      path,
      syscall,
      false,
    );
    const targetPath = joinPath(parent, name);

    const existingRaw = await this.inspectRawEntry(targetPath);
    if (existingRaw) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    if (this.overlay.has(targetPath)) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    const now = new Date();
    if (options.directory) {
      this.insertOverlayDir(targetPath, options.mode, now);
    } else {
      this.insertOverlayFile(targetPath, new Uint8Array(0), options.mode, now);
    }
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

    if (
      !this.isBlockedFromRemote(resolved) &&
      this.toDrivePath(resolved) !== null
    ) {
      const committed = this.committedStat(resolved);
      const allowMissing =
        raw.source === "overlay" ||
        raw.source === "synthetic-root" ||
        !!committed;
      const remoteChildren = await this.getRemoteDirChildren(
        resolved,
        path,
        allowMissing,
      );
      // Keep the listing as a remote snapshot. Overlay confirmed direct
      // children at read time so each mutation expires on its own TTL.
      const names = new Set(
        committed?.replaced || this.belowReplacedDir(resolved)
          ? []
          : remoteChildren,
      );
      for (const [child, cached] of this.statCache) {
        if (
          !cached.committed ||
          child === resolved ||
          dirname(child) !== resolved ||
          !this.isCacheFresh(cached.fetchedAt)
        )
          continue;
        if (cached.stat) names.add(basename(child));
        else names.delete(basename(child));
      }
      for (const name of names) {
        const childPath = joinPath(resolved, name);
        if (this.whiteouts.has(childPath)) continue;
        const cached = this.statCache.get(childPath);
        let cachedStat = cached?.stat;
        if (withFileTypes && cached && !this.isCacheFresh(cached.fetchedAt)) {
          cachedStat = await this.getRemoteStat(childPath);
        }
        if (cachedStat) {
          entries.set(name, {
            name,
            isFile: cachedStat.type === "file",
            isDirectory: cachedStat.type === "dir",
            isSymbolicLink: cachedStat.type === "symlink",
          });
        } else {
          entries.set(name, {
            name,
            isFile: true,
            isDirectory: false,
            isSymbolicLink: false,
          });
        }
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
        isSymbolicLink: entry.type === "symlink",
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
    for (const key of Array.from(this.pendingRemoteDeletes.keys())) {
      if (isSameOrDescendantPath(target, key)) {
        this.pendingRemoteDeletes.delete(key);
      }
    }

    if (this.isUnderMount(target) && !this.hasBlockedAncestor(target)) {
      const remoteStat = await this.getRemoteStat(target);
      if (remoteStat) {
        this.whiteouts.add(target);
        this.pendingRemoteDeletes.set(target, remoteStat.type);
      }
    }

    for (const [source, destinations] of this.moves) {
      for (const destination of [...destinations]) {
        if (isSameOrDescendantPath(target, destination)) {
          destinations.delete(destination);
          if (movingTo !== undefined) {
            destinations.add(movingTo + destination.slice(target.length));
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
    if (movingTo !== undefined && this.pendingRemoteDeletes.has(target)) {
      const destinations = this.moves.get(target) ?? new Set<string>();
      destinations.add(movingTo);
      this.moves.set(target, destinations);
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
      this.resolveSymlinkEntryTarget(srcResolved, srcRaw, src, "cp");

      if (dest.endsWith("/")) {
        throw new Error(
          `EISDIR: illegal operation on a directory, cp '${dest}'`,
        );
      }
      const { parent, name } = await this.resolveParentForCreate(
        dest,
        "cp",
        true,
      );
      const destTarget = joinPath(parent, name);
      const existingDest = await this.inspectRawEntry(destTarget);
      if (existingDest) {
        const destIsDir =
          existingDest.source === "synthetic-root" ||
          (existingDest.source === "overlay" &&
            existingDest.entry.type === "directory") ||
          (existingDest.source === "remote" &&
            existingDest.stat.type === "dir");
        if (destIsDir) {
          throw new Error(
            `EISDIR: illegal operation on a directory, cp '${dest}'`,
          );
        }
        if (existingDest.source === "remote" && this.isUnderMount(destTarget)) {
          this.pendingRemoteDeletes.set(destTarget, existingDest.stat.type);
        }
      }

      const linkTarget = await this.readlink(srcResolved);
      this.setOverlayEntry(destTarget, {
        type: "symlink",
        target: linkTarget,
        mode: SYMLINK_MODE,
        mtime: new Date(),
        dirty: this.isUnderMount(destTarget),
      });
      this.whiteouts.delete(destTarget);
      return;
    }

    if (srcStat.isFile) {
      if (dest.endsWith("/")) {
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
      );
      const destTarget = joinPath(destParentInfo.parent, destParentInfo.name);
      if (isSameOrDescendantPath(srcResolved, destTarget)) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdirUnlocked(destTarget, { recursive: true });
      const dirOverlay = this.overlay.get(destTarget);
      if (dirOverlay?.type === "directory") {
        dirOverlay.mode = srcStat.mode;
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

    const destParentInfo = await this.resolveParentForCreate(dest, "mv", true);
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

    if (srcStat.isDirectory) {
      const destRaw = await this.inspectRawEntry(destResolved);
      if (destRaw) {
        const destIsDir =
          destRaw.source === "synthetic-root" ||
          (destRaw.source === "overlay" &&
            destRaw.entry.type === "directory") ||
          (destRaw.source === "remote" && destRaw.stat.type === "dir");
        if (!destIsDir) {
          throw new Error(`ENOTDIR: not a directory, mv '${dest}'`);
        }
      }
    }

    await this.cpUnlocked(srcResolved, destResolved, { recursive: true });
    await this.rmUnlocked(srcResolved, { recursive: true }, destResolved);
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
      if (this.isBlockedFromRemote(key)) continue;
      paths.add(key);
    }

    return Array.from(paths).sort(compareCodeUnits);
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.serialize(() => this.chmodUnlocked(path, mode));
  }

  private async chmodUnlocked(path: string, mode: number): Promise<void> {
    validatePath(path, "chmod");
    this.assertWritable(`chmod '${path}'`);
    const resolved = await this.resolvePathComponents(path, {
      followFinal: true,
      operation: "chmod",
    });

    const raw = await this.inspectRawEntry(resolved);
    if (!raw) {
      throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
    }

    if (raw.source === "overlay") {
      raw.entry.mode = mode;
      if (this.isUnderMount(resolved)) {
        raw.entry.dirty = true;
      }
      return;
    }

    if (raw.source === "synthetic-root") {
      this.insertOverlayDir(resolved, mode, this.createdAt);
      return;
    }

    if (raw.stat.type === "file") {
      const data = await this.readFileBuffer(resolved);
      this.insertOverlayFile(resolved, data, mode, new Date(raw.stat.mtime));
    } else if (raw.stat.type === "dir") {
      this.insertOverlayDir(resolved, mode, new Date(raw.stat.mtime));
    }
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

  symlink(target: string, linkPath: string): Promise<void> {
    return this.serialize(() => this.symlinkUnlocked(target, linkPath));
  }

  private async symlinkUnlocked(
    target: string,
    linkPath: string,
  ): Promise<void> {
    validatePath(target, "symlink");
    validatePath(linkPath, "symlink");
    if (!this.allowSymlinks) {
      throw new Error(`EACCES: symlinks are disabled, symlink '${linkPath}'`);
    }
    this.assertWritable(`symlink '${linkPath}'`);

    const { parent, name } = await this.resolveParentForCreate(
      linkPath,
      "symlink",
      true,
    );
    const dest = joinPath(parent, name);
    const existing = await this.inspectRawEntry(dest);
    if (existing) {
      throw new Error(`EEXIST: file already exists, symlink '${linkPath}'`);
    }

    this.setOverlayEntry(dest, {
      type: "symlink",
      target,
      mode: SYMLINK_MODE,
      mtime: new Date(),
      dirty: this.isUnderMount(dest),
    });
    this.whiteouts.delete(dest);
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

    if (raw.source === "overlay") {
      if (raw.entry.type !== "symlink") {
        throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
      }
      return raw.entry.target;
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

      const resolvedDrive = normalizePath(
        joinPath(dirname(symlinkDrivePath), rawTarget),
      );
      if (!isSameOrDescendantPath(this.root, resolvedDrive)) {
        return basename(resolvedDrive);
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

    const dirtyFiles: Array<{ virtualPath: string; entry: OverlayFileEntry }> =
      [];
    const dirtyDirs: Array<{ virtualPath: string; entry: OverlayDirEntry }> =
      [];

    for (const [vPath, entry] of this.overlay) {
      if (!entry.dirty) continue;
      if (!this.isUnderMount(vPath)) continue;
      if (entry.type === "symlink") {
        throw new Error(
          `ENOTSUP: remote drive does not support persisting symbolic links, flush '${vPath}'`,
        );
      }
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
          mode: entry.mode,
          mtime: entry.mtime,
          bytes,
        });
      } else {
        smallWrites.push({
          kind: "writeFile",
          virtualPath,
          mode: entry.mode,
          mtime: entry.mtime,
          bytes,
          op: {
            op: "writeFile",
            path: drivePath,
            data: bytes,
            mode: entry.mode,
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
      const coveredByAncestor = dedupedDeletes.some((ancestor) =>
        isSameOrDescendantPath(ancestor, candidate),
      );
      if (!coveredByAncestor) {
        dedupedDeletes.push(candidate);
      }
    }

    const rmOps: PlannedRmOp[] = [];
    for (const virtualPath of dedupedDeletes) {
      const drivePath = this.toDrivePath(virtualPath);
      if (drivePath === null) continue;
      rmOps.push({
        kind: "rm",
        virtualPath,
        op: { op: "rm", path: drivePath, recursive: true },
        rawBytes: 0,
        encodedBytes: estimateBatchOpEncodedBytes(drivePath, 0),
      });
    }

    const allFilePaths = dirtyFiles.map((item) => item.virtualPath);
    const mkdirOps: PlannedMkdirOp[] = [];

    for (const item of dirtyDirs) {
      const { virtualPath, entry } = item;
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
        mode: entry.mode,
        mtime: entry.mtime,
        op: {
          op: "mkdir",
          path: drivePath,
          recursive: true,
          mode: entry.mode,
        },
        rawBytes: 0,
        encodedBytes: estimateBatchOpEncodedBytes(drivePath, 0),
      });
    }

    const plannedOps: PlannedBatchOp[] = [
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
      this.commitPending = false;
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
            const chunk = chunks[i];
            const isFinalChunk =
              i === chunks.length - 1 && imports.length === 0;
            const ifRevision = nextIfRevision();
            const rawOps = toRawBatchOps(chunk);

            try {
              const res = await this.runDriveCall(async () =>
                this.driveFs.batch?.(rawOps, {
                  ifRevision,
                  flush: isFinalChunk,
                  signal,
                }),
              );
              this.commitPending = !isFinalChunk;
              for (const item of chunk) {
                this.markBatchOpApplied(item);
              }
              opsApplied += chunk.length;
              if (res && typeof res.revision === "string") {
                lastRevision = res.revision;
              }
            } catch (error) {
              rethrowFatalExecutionError(error);
              const { appliedOps, opIndex, revision } =
                getDriveErrorDetails(error);
              const confirmedCount = Math.min(
                Math.floor(appliedOps ?? opIndex ?? 0),
                chunk.length,
              );
              if (confirmedCount > 0)
                this.commitPending = revision === undefined;
              for (let k = 0; k < confirmedCount; k++) {
                this.markBatchOpApplied(chunk[k]);
              }
              throw error;
            }
          }
        } else {
          for (const item of batchOps) {
            const ifRevision = nextIfRevision();
            if (item.kind === "rm") {
              await this.runDriveCall(async () => {
                await this.driveFs.rm?.(item.op.path, {
                  recursive: true,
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
            this.commitPending = !!this.driveFs.flush;
            this.markBatchOpApplied(item);
            opsApplied++;
          }
        }
      }

      if (imports.length > 0) {
        const tarBytes = await packLargeFilesTar(imports);
        const ifRevision = nextIfRevision();
        const importRes = await this.runDriveCall(async () =>
          this.driveFs.import?.(tarBytes, {
            path: this.root,
            ifRevision,
            signal,
          }),
        );
        this.commitPending = false;
        for (const largeFile of imports) {
          this.markFileApplied(largeFile);
        }
        opsApplied += imports.length;
        importedFiles += imports.length;
        if (importRes && typeof importRes.revision === "string") {
          lastRevision = importRes.revision;
        }
      } else if (this.commitPending) {
        await commit();
      }
    };

    // A move can include locally edited files and imported children, so a
    // remote rename alone cannot reproduce it. Commit the destination first.
    // Keep a recreated source together with its prerequisite recursive rm.
    // Plan every stage before submitting any operation, so a cycle fails
    // without partially changing the drive.
    const deleteRoots = new Map(
      [...this.moves.keys()].map((source) => [
        source,
        dedupedDeletes.find((path) => isSameOrDescendantPath(path, source)),
      ]),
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

    const now = Date.now();
    if (this.root === "/" && this.overlay.get(this.mountPoint)?.dirty) {
      const rootEntry = this.overlay.get(this.mountPoint);
      if (rootEntry?.type === "directory") {
        this.promoteDirToCache(
          this.mountPoint,
          rootEntry.mode,
          rootEntry.mtime,
          now,
        );
        this.deleteOverlayEntry(this.mountPoint);
      }
    }

    return {
      revision: lastRevision,
      opsApplied,
      importedFiles,
    };
  }

  private markBatchOpApplied(item: PlannedBatchOp): void {
    const now = Date.now();
    if (item.kind === "rm") {
      const target = item.virtualPath;
      for (const key of Array.from(this.pendingRemoteDeletes.keys())) {
        if (isSameOrDescendantPath(target, key)) {
          this.pendingRemoteDeletes.delete(key);
        }
      }
      this.whiteouts.delete(target);

      for (const key of Array.from(this.statCache.keys())) {
        if (isSameOrDescendantPath(target, key)) {
          this.statCache.delete(key);
        }
      }
      for (const key of Array.from(this.dirCache.keys())) {
        if (isSameOrDescendantPath(target, key)) {
          this.dirCache.delete(key);
        }
      }
      for (const [key, cached] of Array.from(this.contentCache.entries())) {
        if (isSameOrDescendantPath(target, key)) {
          this.cachedContentBytes -= cached.data.byteLength;
          this.contentCache.delete(key);
        }
      }

      this.statCache.set(target, {
        stat: null,
        fetchedAt: now,
        committed: true,
      });
      return;
    }

    if (item.kind === "mkdir") {
      this.promoteDirToCache(item.virtualPath, item.mode, item.mtime, now);
      this.deleteOverlayEntry(item.virtualPath);
      this.ensureAncestorsCached(item.virtualPath, now);
      return;
    }

    this.markFileApplied(item);
  }

  private markFileApplied(file: PlannedLargeFile | PlannedWriteOp): void {
    const now = Date.now();
    this.deleteOverlayEntry(file.virtualPath);
    this.promoteFileToCache(
      file.virtualPath,
      file.bytes,
      file.mode,
      file.mtime,
      now,
    );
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
    this.ensureAncestorsCached(virtualPath, now);
  }

  private ensureAncestorsCached(virtualPath: string, now: number): void {
    let cur = virtualPath;
    while (cur !== this.mountPoint && cur !== "/") {
      const parent = dirname(cur);
      const entry = this.overlay.get(parent);
      // A confirmed child creates missing parents, even when the final
      // commit fails. Retrying must not emit mkdir for these directories.
      if (
        entry?.type === "directory" &&
        entry.dirty &&
        entry.mode === DEFAULT_DIR_MODE
      ) {
        this.promoteDirToCache(parent, entry.mode, entry.mtime, now);
        this.deleteOverlayEntry(parent);
      }

      if (parent === cur) break;
      cur = parent;
    }
  }
}
