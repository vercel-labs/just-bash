/**
 * OverlayFs - Copy-on-write filesystem backed by a real directory
 *
 * Reads come from the real filesystem, writes go to an in-memory layer.
 * Changes don't persist to disk and can't escape the root directory.
 *
 * Security: Symlinks are blocked by default (allowSymlinks: false).
 * All real-FS access goes through resolveRealPath_() / resolveRealPathParent_()
 * gates which detect symlink traversal via path comparison and return the
 * canonical path for I/O (closing the TOCTOU gap). New methods must use these
 * gates — never access the real FS directly.
 */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { type ByteString, unsafeBytesFromLatin1 } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import {
  type FileContent,
  fromBuffer,
  getEncoding,
  toBuffer,
} from "../encoding.js";
import type {
  CpOptions,
  CreateExclusiveOptions,
  DirentEntry,
  FsStat,
  IFileSystem,
  MkdirOptions,
  ReadFileOptions,
  RmOptions,
  WriteFileOptions,
} from "../interface.js";
import {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  joinPath,
  MAX_SYMLINK_DEPTH,
  modeAfterWrite,
  resolveSymlinkTarget,
  resolvePath as resolveVPath,
  SYMLINK_MODE,
} from "../path-utils.js";
import {
  isPathWithinRoot,
  isSameOrDescendantPath,
  nativeRealpathSync,
  normalizePath,
  resolveCanonicalPath,
  resolveCanonicalPathNoSymlinks,
  sanitizeFsError,
  sanitizeSymlinkTarget,
  validatePath,
  validateRootDirectory,
} from "../real-fs-utils.js";
import { registerHostRootProvider } from "../sanitize-error.js";

/** Error patterns that are safe to pass through (contain virtual paths, not real ones). */
const OVERLAY_PASSTHROUGH_ERRORS = [
  "ELOOP",
  "EFBIG",
  "EPERM",
  "EACCES",
  "EISDIR",
] as const;

interface MemoryFileEntry {
  type: "file";
  content: Uint8Array;
  /** Append segments retained without copying the complete file per append. */
  appendChunks?: Uint8Array[];
  mode: number;
  mtime: Date;
  identity?: string;
}

interface MemoryDirEntry {
  type: "directory";
  mode: number;
  mtime: Date;
  identity?: string;
}

interface MemorySymlinkEntry {
  type: "symlink";
  target: string;
  mode: number;
  mtime: Date;
}

type MemoryEntry = MemoryFileEntry | MemoryDirEntry | MemorySymlinkEntry;

/**
 * Mode for a body written over the entry already stored at a path. Truncating
 * a file never changes its permission bits, so an overwrite keeps the stored
 * mode instead of falling back to the default; a new path still gets the
 * default. Only a file entry carries over: a symlink or a directory name gets
 * the default rather than having its own mode copied onto the new file.
 */
function modeForOverwrite(entry: MemoryEntry | undefined): number {
  return entry?.type === "file"
    ? modeAfterWrite(entry.mode)
    : DEFAULT_FILE_MODE;
}

export interface OverlayFsOptions {
  /**
   * The root directory on the real filesystem.
   * All paths are relative to this root and cannot escape it.
   */
  root: string;

  /**
   * The virtual mount point where the root directory appears.
   * Defaults to "/home/user/project".
   */
  mountPoint?: string;

  /**
   * If true, all write operations will throw an error.
   * Useful for truly read-only access to the filesystem.
   * Defaults to false.
   */
  readOnly?: boolean;

  /**
   * Maximum file size in bytes that can be read from the real filesystem.
   * Files larger than this will throw an EFBIG error.
   * Defaults to 10MB (10485760).
   */
  maxFileReadSize?: number;

  /**
   * Maximum bytes retained by copy-on-write files in the memory layer.
   * Defaults to 1 GiB. Real backing files are not counted until copied.
   */
  maxMemoryBytes?: number;

  /**
   * Whether to allow following and creating symlinks on the real filesystem.
   * When false (default), any real-FS path traversing a symlink is rejected
   * and symlink() throws EPERM.
   */
  allowSymlinks?: boolean;
}

/** Default mount point for OverlayFs */
const DEFAULT_MOUNT_POINT = "/home/user/project";

let nextOverlayFsInstanceId = 1;

export class OverlayFs implements IFileSystem {
  private readonly fsInstanceId = nextOverlayFsInstanceId++;
  private readonly root: string;
  private readonly canonicalRoot: string;
  private readonly mountPoint: string;
  private readonly readOnly: boolean;
  private readonly maxFileReadSize: number;
  private readonly maxMemoryBytes: number;
  private readonly allowSymlinks: boolean;
  private readonly memory: Map<string, MemoryEntry> = new Map();
  private readonly deleted: Set<string> = new Set();
  /** Canonical real-FS paths hidden by whiteouts (normalized for case/Unicode on APFS/Windows). */
  private readonly deletedRealPaths: Set<string> = new Set();
  private nextMemoryIdentity = 1;
  private retainedMemoryBytes = 0;

  private canonicalRealKey(realPath: string): string {
    return process.platform === "darwin" || process.platform === "win32"
      ? realPath.normalize("NFC").toLowerCase()
      : realPath;
  }

  private isDeletedRealPath(canonical: string): boolean {
    if (this.deletedRealPaths.size === 0) return false;
    const key = this.canonicalRealKey(canonical);
    if (this.deletedRealPaths.has(key)) return true;
    const rootKey = this.canonicalRealKey(this.canonicalRoot);
    let cur = nodePath.dirname(key);
    while (cur.length > rootKey.length && cur !== nodePath.dirname(cur)) {
      if (this.deletedRealPaths.has(cur)) return true;
      cur = nodePath.dirname(cur);
    }
    return false;
  }

  private memoryEntryBytes(entry: MemoryEntry | undefined): number {
    if (!entry || entry.type !== "file") return 0;
    let bytes = entry.content.byteLength;
    for (const chunk of entry.appendChunks ?? []) bytes += chunk.byteLength;
    return bytes;
  }

  private assertMemoryCapacity(added: number, released = 0): void {
    if (
      !Number.isSafeInteger(added) ||
      added < 0 ||
      added > this.maxMemoryBytes - this.retainedMemoryBytes + released
    ) {
      throw new Error(
        `ENOSPC: overlay memory byte limit exceeded (${this.maxMemoryBytes} bytes)`,
      );
    }
  }

  private setMemoryEntry(path: string, entry: MemoryEntry): void {
    const released = this.memoryEntryBytes(this.memory.get(path));
    const added = this.memoryEntryBytes(entry);
    this.assertMemoryCapacity(added, released);
    this.memory.set(path, entry);
    this.retainedMemoryBytes += added - released;
  }

  private deleteMemoryEntry(path: string): void {
    const existing = this.memory.get(path);
    if (!existing) return;
    this.retainedMemoryBytes -= this.memoryEntryBytes(existing);
    this.memory.delete(path);
  }

  private identityFor(entry: MemoryEntry): string {
    if (entry.type === "symlink") return "";
    if (!entry.identity) {
      entry.identity = `overlay:${this.fsInstanceId}:${this.nextMemoryIdentity++}`;
    }
    return entry.identity;
  }

  constructor(options: OverlayFsOptions) {
    // Resolve to absolute path
    this.root = nodePath.resolve(options.root);

    // Normalize mount point (ensure it starts with / and has no trailing /)
    const mp = options.mountPoint ?? DEFAULT_MOUNT_POINT;
    this.mountPoint = mp === "/" ? "/" : mp.replace(/\/+$/, "");
    if (!this.mountPoint.startsWith("/")) {
      throw new Error(`Mount point must be an absolute path: ${mp}`);
    }

    // Set read-only mode
    this.readOnly = options.readOnly ?? false;

    // Set max file read size (default 10MB)
    this.maxFileReadSize = options.maxFileReadSize ?? 10485760;

    this.maxMemoryBytes = options.maxMemoryBytes ?? 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxMemoryBytes) || this.maxMemoryBytes < 0) {
      throw new Error("OverlayFs: invalid maxMemoryBytes");
    }

    // Set symlink policy
    this.allowSymlinks = options.allowSymlinks ?? false;

    // Verify root exists and is a directory
    validateRootDirectory(this.root, "OverlayFs");

    // Compute canonical root using OS-native realpath so casing (macOS APFS),
    // 8.3 short paths (Windows), and root symlinks (/var -> /private/var)
    // match resolveCanonicalPath().
    this.canonicalRoot = nativeRealpathSync(this.root);

    registerHostRootProvider(this, () => [this.canonicalRoot, this.root]);

    // Create mount point directory structure in memory layer
    this.createMountPointDirs();
  }

  /**
   * Throws an error if the filesystem is in read-only mode.
   */
  private assertWritable(operation: string): void {
    if (this.readOnly) {
      throw new Error(`EROFS: read-only file system, ${operation}`);
    }
  }

  /**
   * Create directory entries for the mount point path
   */
  private createMountPointDirs(): void {
    const parts = this.mountPoint.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current += `/${part}`;
      if (!this.memory.has(current)) {
        this.setMemoryEntry(current, {
          type: "directory",
          mode: DEFAULT_DIR_MODE,
          mtime: new Date(),
        });
      }
    }
    // Also ensure root exists
    if (!this.memory.has("/")) {
      this.setMemoryEntry("/", {
        type: "directory",
        mode: DEFAULT_DIR_MODE,
        mtime: new Date(),
      });
    }
  }

  /**
   * Get the mount point for this overlay
   */
  getMountPoint(): string {
    return this.mountPoint;
  }

  /**
   * Create a virtual directory in memory (sync, for initialization)
   */
  mkdirSync(path: string, _options?: MkdirOptions): void {
    const normalized = normalizePath(path);
    const parts = normalized.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current += `/${part}`;
      const existing = this.memory.get(current);
      if (existing) {
        if (existing.type === "file") {
          throw new Error(`ENOTDIR: not a directory, mkdir '${current}'`);
        }
      } else {
        this.setMemoryEntry(current, {
          type: "directory",
          mode: DEFAULT_DIR_MODE,
          mtime: new Date(),
        });
      }
      this.deleted.delete(current);
    }
  }

  /**
   * Create a virtual file in memory (sync, for initialization)
   */
  writeFileSync(path: string, content: string | Uint8Array): void {
    const normalized = normalizePath(path);
    const existing = this.memory.get(normalized);
    if (existing?.type === "directory") {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    // Ensure parent directories exist
    const parent = this.getDirname(normalized);
    if (parent !== "/") {
      this.mkdirSync(parent);
    }
    const buffer =
      content instanceof Uint8Array
        ? content
        : new TextEncoder().encode(content);
    this.setMemoryEntry(normalized, {
      type: "file",
      content: buffer,
      mode: modeForOverwrite(this.memory.get(normalized)),
      mtime: new Date(),
    });
    this.deleted.delete(normalized);
  }

  private getDirname(path: string): string {
    const lastSlash = path.lastIndexOf("/");
    return lastSlash === 0 ? "/" : path.slice(0, lastSlash);
  }

  /**
   * Check if a normalized virtual path is under the mount point.
   * Returns the relative path within the mount point, or null if not under it.
   */
  private getRelativeToMount(normalizedPath: string): string | null {
    if (this.mountPoint === "/") {
      // Mount at root - all paths are relative to mount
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

  /**
   * Convert a virtual path to a real filesystem path.
   * Returns null if the path is not under the mount point or would escape the root.
   */
  private toRealPath(virtualPath: string): string | null {
    const normalized = normalizePath(virtualPath);

    // Check if path is under the mount point
    const relativePath = this.getRelativeToMount(normalized);
    if (relativePath === null) {
      return null;
    }

    const realPath = nodePath.join(this.root, relativePath);

    // Security check: ensure path doesn't escape root
    const resolvedReal = nodePath.resolve(realPath);
    if (!isPathWithinRoot(resolvedReal, this.root)) {
      return null;
    }

    return resolvedReal;
  }

  /**
   * Resolve a real-FS path to its canonical form and validate it stays
   * within the sandbox.  Returns the canonical path for I/O, or null if
   * the path escapes the root or traverses a symlink (when !allowSymlinks).
   *
   * Callers MUST use the returned canonical path for subsequent I/O to
   * close the TOCTOU gap between validation and use.
   */
  private resolveRealPath_(realPath: string | null): string | null {
    if (!realPath) return null;
    if (!this.allowSymlinks) {
      return resolveCanonicalPathNoSymlinks(
        realPath,
        this.root,
        this.canonicalRoot,
      );
    }
    return resolveCanonicalPath(realPath, this.canonicalRoot);
  }

  /**
   * Resolve only the parent directory of a real-FS path, then join with
   * the original basename.  Used by lstat/readlink/existsInOverlay where
   * the final component may itself be a symlink we want to inspect (not
   * follow).  Returns the canonical parent + basename for I/O, or null.
   */
  private resolveRealPathParent_(realPath: string | null): string | null {
    if (!realPath) return null;
    const parent = nodePath.dirname(realPath);
    const canonicalParent = this.resolveRealPath_(parent);
    if (canonicalParent === null) return null;
    return nodePath.join(canonicalParent, nodePath.basename(realPath));
  }

  private sanitizeError(
    e: unknown,
    virtualPath: string,
    operation: string,
  ): never {
    sanitizeFsError(e, virtualPath, operation, OVERLAY_PASSTHROUGH_ERRORS);
  }

  private ensureParentDirs(path: string): void {
    const dir = dirname(path);
    if (dir === "/") return;

    const existingMem = this.memory.get(dir);
    if (existingMem) {
      if (existingMem.type === "file") {
        throw new Error(`ENOTDIR: not a directory, mkdir '${dir}'`);
      }
      this.deleted.delete(dir);
      return;
    }

    if (!this.deleted.has(dir)) {
      const canonical = this.resolveRealPathParent_(this.toRealPath(dir));
      if (canonical && !this.isDeletedRealPath(canonical)) {
        let isNonDir = false;
        try {
          const stat = fs.lstatSync(canonical);
          isNonDir = stat.isFile();
        } catch (e) {
          isNonDir = (e as NodeJS.ErrnoException).code === "ENOTDIR";
        }
        if (isNonDir) {
          throw new Error(`ENOTDIR: not a directory, mkdir '${dir}'`);
        }
      }
    }

    this.ensureParentDirs(dir);
    this.setMemoryEntry(dir, {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });
    // Remove from deleted set if it was there
    this.deleted.delete(dir);
  }

  /**
   * Check if a path exists in the overlay (memory + real fs - deleted)
   */
  private async existsInOverlay(virtualPath: string): Promise<boolean> {
    const normalized = normalizePath(virtualPath);

    // Deleted in memory layer?
    if (this.deleted.has(normalized)) {
      return false;
    }

    // Exists in memory layer?
    if (this.memory.has(normalized)) {
      return true;
    }

    // Check real filesystem using lstat to avoid following OS-level symlinks.
    // Using access() or stat() would follow symlinks and could leak existence
    // of files outside the sandbox.
    // Validate only the parent directory since lstat doesn't follow the final component.
    // Use the canonical path for I/O to close the TOCTOU gap.
    const canonical = this.resolveRealPathParent_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) {
      return false;
    }

    try {
      await fs.promises.lstat(canonical);
      return true;
    } catch (e) {
      rethrowFatalExecutionError(e);
      return false;
    }
  }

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

  async readFileBuffer(
    path: string,
    seen: Set<string> = new Set(),
  ): Promise<Uint8Array> {
    validatePath(path, "open");
    const normalized = normalizePath(path);

    // Detect symlink loops and enforce POSIX symlink depth limit
    if (seen.has(normalized) || seen.size >= MAX_SYMLINK_DEPTH) {
      throw new Error(
        `ELOOP: too many levels of symbolic links, open '${path}'`,
      );
    }
    seen.add(normalized);

    // Check if deleted
    if (this.deleted.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }

    // Check memory layer first
    const memEntry = this.memory.get(normalized);
    if (memEntry) {
      if (memEntry.type === "symlink") {
        const target = this.resolveSymlink(normalized, memEntry.target);
        return this.readFileBuffer(target, seen);
      }
      if (memEntry.type !== "file") {
        throw new Error(
          `EISDIR: illegal operation on a directory, read '${path}'`,
        );
      }
      if (!memEntry.appendChunks || memEntry.appendChunks.length === 0) {
        return memEntry.content;
      }
      const total = memEntry.appendChunks.reduce(
        (sum, chunk) => sum + chunk.byteLength,
        memEntry.content.byteLength,
      );
      if (!Number.isSafeInteger(total)) {
        throw new Error(`EFBIG: file too large, read '${path}'`);
      }
      const combined = new Uint8Array(total);
      combined.set(memEntry.content);
      let offset = memEntry.content.byteLength;
      for (const chunk of memEntry.appendChunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      memEntry.content = combined;
      memEntry.appendChunks = undefined;
      return combined;
    }

    // Fall back to real filesystem.  Use the canonical path for I/O to
    // close the TOCTOU gap between validation and use.
    const canonical = this.resolveRealPath_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) {
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }

    try {
      const stat = await fs.promises.lstat(canonical);
      if (stat.isSymbolicLink()) {
        if (!this.allowSymlinks) {
          throw new Error(`ENOENT: no such file or directory, open '${path}'`);
        }
        const rawTarget = await fs.promises.readlink(canonical);
        const virtualTarget = this.realTargetToVirtual(normalized, rawTarget);
        const resolvedTarget = this.resolveSymlink(normalized, virtualTarget);
        return this.readFileBuffer(resolvedTarget, seen);
      }
      if (stat.isDirectory()) {
        throw new Error(
          `EISDIR: illegal operation on a directory, read '${path}'`,
        );
      }
      if (!stat.isFile()) {
        throw new Error(`EACCES: cannot read special file '${path}'`);
      }
      if (this.maxFileReadSize > 0 && stat.size > this.maxFileReadSize) {
        throw new Error(
          `EFBIG: file too large, read '${path}' (${stat.size} bytes, max ${this.maxFileReadSize})`,
        );
      }
      // Use O_NOFOLLOW (when symlinks disabled) to prevent TOCTOU: if the
      // file at `canonical` is swapped for a symlink between lstat and read,
      // O_NOFOLLOW makes the open fail instead of following the symlink.
      // Use O_NONBLOCK so a FIFO/special file never blocks a libuv worker.
      const flags =
        fs.constants.O_RDONLY |
        (fs.constants.O_NONBLOCK ?? 0) |
        (this.allowSymlinks ? 0 : fs.constants.O_NOFOLLOW);
      const fh = await fs.promises.open(canonical, flags);
      try {
        const openedStat = await fh.stat();
        if (openedStat.isDirectory()) {
          throw new Error(
            `EISDIR: illegal operation on a directory, read '${path}'`,
          );
        }
        if (!openedStat.isFile()) {
          throw new Error(`EACCES: cannot read special file '${path}'`);
        }
        if (
          this.maxFileReadSize > 0 &&
          openedStat.size > this.maxFileReadSize
        ) {
          throw new Error(
            `EFBIG: file too large, read '${path}' (${openedStat.size} bytes, max ${this.maxFileReadSize})`,
          );
        }
        const content = await fh.readFile();
        return new Uint8Array(content);
      } finally {
        await fh.close();
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      }
      if (code === "ELOOP") {
        // O_NOFOLLOW caught a symlink swap (TOCTOU defense)
        throw new Error(`ENOENT: no such file or directory, open '${path}'`);
      }
      this.sanitizeError(e, path, "open");
    }
  }

  private async statOrNull(path: string): Promise<FsStat | null> {
    try {
      return await this.stat(path);
    } catch (error) {
      rethrowFatalExecutionError(error);
      return null;
    }
  }

  private async isExistingDirectory(normalized: string): Promise<boolean> {
    if (this.deleted.has(normalized)) return false;
    const memEntry = this.memory.get(normalized);
    if (memEntry) return memEntry.type === "directory";
    const canonical = this.resolveRealPathParent_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) return false;
    try {
      return (await fs.promises.lstat(canonical)).isDirectory();
    } catch (e) {
      rethrowFatalExecutionError(e);
      return false;
    }
  }

  async writeFile(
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
    const normalized = normalizePath(path);
    if (await this.isExistingDirectory(normalized)) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    const targetStat = await this.statOrNull(normalized);
    if (targetStat?.isDirectory) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    this.ensureParentDirs(normalized);

    const encoding = getEncoding(options);
    const buffer = toBuffer(content, encoding);

    this.setMemoryEntry(normalized, {
      type: "file",
      content: buffer,
      mode: await this.modeForOverwrite(normalized),
      mtime: new Date(),
    });
    this.deleted.delete(normalized);
  }

  /**
   * Mode for a body written over the file already visible at `normalized`,
   * consulting the memory layer first and the real lower layer second. The
   * real-FS lookup uses the same gate as `stat()`: resolveRealPath_() to
   * canonicalize and reject escapes and symlink traversal, then `lstat()` on
   * the path it returns so the I/O cannot be pointed elsewhere.
   */
  private async modeForOverwrite(normalized: string): Promise<number> {
    if (this.deleted.has(normalized)) return DEFAULT_FILE_MODE;
    const entry = this.memory.get(normalized);
    if (entry) return modeForOverwrite(entry);

    const canonical = this.resolveRealPath_(this.toRealPath(normalized));
    if (!canonical) return DEFAULT_FILE_MODE;
    try {
      const realStat = await fs.promises.lstat(canonical);
      return realStat.isFile()
        ? modeAfterWrite(realStat.mode)
        : DEFAULT_FILE_MODE;
    } catch {
      return DEFAULT_FILE_MODE;
    }
  }

  async appendFile(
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
    const normalized = normalizePath(path);
    if (await this.isExistingDirectory(normalized)) {
      throw new Error(
        `EISDIR: illegal operation on a directory, append '${path}'`,
      );
    }
    const encoding = getEncoding(options);
    const newBuffer = toBuffer(content, encoding);

    const existingEntry = this.memory.get(normalized);
    if (existingEntry?.type === "file") {
      this.assertMemoryCapacity(newBuffer.byteLength);
      if (!existingEntry.appendChunks) existingEntry.appendChunks = [];
      existingEntry.appendChunks.push(newBuffer);
      this.retainedMemoryBytes += newBuffer.byteLength;
      existingEntry.mode = modeAfterWrite(existingEntry.mode);
      existingEntry.mtime = new Date();
      this.deleted.delete(normalized);
      return;
    }

    // Try to read existing content
    let existingBuffer: Uint8Array;
    try {
      existingBuffer = await this.readFileBuffer(normalized);
    } catch (e) {
      rethrowFatalExecutionError(e);
      const msg = e instanceof Error ? e.message : String(e);
      if (
        msg.includes("EISDIR") ||
        msg.includes("EACCES") ||
        msg.includes("EFBIG") ||
        msg.includes("ELOOP")
      ) {
        throw e;
      }
      existingBuffer = new Uint8Array(0);
    }

    this.ensureParentDirs(normalized);
    this.setMemoryEntry(normalized, {
      type: "file",
      content: existingBuffer,
      appendChunks: [newBuffer],
      mode: await this.modeForOverwrite(normalized),
      mtime: new Date(),
    });
    this.deleted.delete(normalized);
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    return this.existsInOverlay(path);
  }

  async stat(path: string, seen: Set<string> = new Set()): Promise<FsStat> {
    validatePath(path, "stat");
    const normalized = normalizePath(path);

    // Detect symlink loops and enforce POSIX symlink depth limit
    if (seen.has(normalized) || seen.size >= MAX_SYMLINK_DEPTH) {
      throw new Error(
        `ELOOP: too many levels of symbolic links, stat '${path}'`,
      );
    }
    seen.add(normalized);

    if (this.deleted.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
    }

    // Check memory layer first
    const entry = this.memory.get(normalized);
    if (entry) {
      // Follow symlinks
      if (entry.type === "symlink") {
        const target = this.resolveSymlink(normalized, entry.target);
        return this.stat(target, seen);
      }

      let size = 0;
      if (entry.type === "file") {
        size =
          entry.content.length +
          (entry.appendChunks?.reduce(
            (sum, chunk) => sum + chunk.byteLength,
            0,
          ) ?? 0);
      }

      return {
        isFile: entry.type === "file",
        isDirectory: entry.type === "directory",
        isSymbolicLink: false,
        mode: entry.mode,
        size,
        mtime: entry.mtime,
        identity: this.identityFor(entry),
      };
    }

    // Fall back to real filesystem.  Use the canonical path for I/O to
    // close the TOCTOU gap between validation and use.
    const canonical = this.resolveRealPath_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) {
      throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
    }

    try {
      // Use lstat to avoid following OS-level symlinks directly.
      // If it's a symlink, resolve through the virtual layer to prevent
      // leaking metadata about files outside the sandbox.
      const lstatResult = await fs.promises.lstat(canonical);
      if (lstatResult.isSymbolicLink()) {
        if (!this.allowSymlinks) {
          throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
        }
        const rawTarget = await fs.promises.readlink(canonical);
        const virtualTarget = this.realTargetToVirtual(normalized, rawTarget);
        const resolvedTarget = this.resolveSymlink(normalized, virtualTarget);
        return this.stat(resolvedTarget, seen);
      }
      return {
        isFile: lstatResult.isFile(),
        isDirectory: lstatResult.isDirectory(),
        isSymbolicLink: false,
        mode: lstatResult.mode,
        size: lstatResult.size,
        mtime: lstatResult.mtime,
        dev: lstatResult.dev,
        ino: lstatResult.ino,
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
      }
      this.sanitizeError(e, path, "stat");
    }
  }

  async lstat(path: string): Promise<FsStat> {
    validatePath(path, "lstat");
    const normalized = normalizePath(path);

    if (this.deleted.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    }

    // Check memory layer first
    const entry = this.memory.get(normalized);
    if (entry) {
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

      let size = 0;
      if (entry.type === "file") {
        size =
          entry.content.length +
          (entry.appendChunks?.reduce(
            (sum, chunk) => sum + chunk.byteLength,
            0,
          ) ?? 0);
      }

      return {
        isFile: entry.type === "file",
        isDirectory: entry.type === "directory",
        isSymbolicLink: false,
        mode: entry.mode,
        size,
        mtime: entry.mtime,
        identity: this.identityFor(entry),
      };
    }

    // Fall back to real filesystem
    // For lstat, validate only the parent directory (lstat should not follow
    // the final component, so we only need the parent to be within sandbox).
    // Use the canonical path for I/O to close the TOCTOU gap.
    const canonical = this.resolveRealPathParent_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) {
      throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    }

    try {
      const stat = await fs.promises.lstat(canonical);
      return {
        isFile: stat.isFile(),
        isDirectory: stat.isDirectory(),
        isSymbolicLink: stat.isSymbolicLink(),
        mode: stat.mode,
        size: stat.size,
        mtime: stat.mtime,
        dev: stat.dev,
        ino: stat.ino,
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
      }
      this.sanitizeError(e, path, "lstat");
    }
  }

  private resolveSymlink(symlinkPath: string, target: string): string {
    return resolveSymlinkTarget(symlinkPath, target);
  }

  /**
   * Convert a real-fs symlink target to a virtual target suitable for resolveSymlink.
   * Handles absolute real-fs paths that point within the root by converting them
   * to virtual paths relative to the mount point.
   */
  private realTargetToVirtual(
    _symlinkVirtualPath: string,
    rawTarget: string,
  ): string {
    const result = sanitizeSymlinkTarget(rawTarget, this.canonicalRoot);

    if (result.withinRoot) {
      if (!nodePath.isAbsolute(rawTarget)) {
        // Relative targets work the same way in both real and virtual fs
        return rawTarget;
      }
      // Target is within root - convert to virtual path under mount point
      const relativePath = result.relativePath;
      if (this.mountPoint === "/") {
        return relativePath;
      }
      return `${this.mountPoint}${relativePath}`;
    }

    // Target is outside root - return sanitized basename
    return result.safeName;
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    validatePath(path, "mkdir");
    this.assertWritable(`mkdir '${path}'`);
    const normalized = normalizePath(path);

    // Check if it exists (in memory or real fs)
    const exists = await this.existsInOverlay(normalized);
    if (exists) {
      if (!options?.recursive) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      const existingStat = await this.statOrNull(normalized);
      if (!existingStat?.isDirectory) {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      return;
    }

    // Check parent exists and is a directory
    const parent = dirname(normalized);
    if (parent !== "/") {
      const parentExists = await this.existsInOverlay(parent);
      if (!parentExists) {
        if (options?.recursive) {
          await this.mkdir(parent, { recursive: true });
        } else {
          throw new Error(`ENOENT: no such file or directory, mkdir '${path}'`);
        }
      } else {
        const parentStat = await this.statOrNull(parent);
        if (!parentStat?.isDirectory) {
          throw new Error(`ENOTDIR: not a directory, mkdir '${path}'`);
        }
      }
    }

    this.setMemoryEntry(normalized, {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });
    this.deleted.delete(normalized);
  }

  /**
   * Core readdir implementation that returns entries with file types.
   * Both readdir and readdirWithFileTypes use this shared implementation.
   */
  private async readdirCore(
    path: string,
    normalized: string,
  ): Promise<Map<string, DirentEntry>> {
    if (this.deleted.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }

    const memEntry = this.memory.get(normalized);
    if (memEntry && memEntry.type !== "directory") {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }

    const entriesMap = new Map<string, DirentEntry>();
    const deletedChildren = new Set<string>();

    // Collect deleted entries that are direct children of this path
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    for (const deletedPath of this.deleted) {
      if (deletedPath.startsWith(prefix)) {
        const rest = deletedPath.slice(prefix.length);
        const name = rest.split("/")[0];
        if (name && !rest.includes("/", name.length)) {
          deletedChildren.add(name);
        }
      }
    }

    // Add entries from memory layer (with type info)
    for (const [memPath, entry] of this.memory) {
      if (memPath === normalized) continue;
      if (memPath.startsWith(prefix)) {
        const rest = memPath.slice(prefix.length);
        const name = rest.split("/")[0];
        if (name && !deletedChildren.has(name) && !rest.includes("/", 1)) {
          // Direct child
          entriesMap.set(name, {
            name,
            isFile: entry.type === "file",
            isDirectory: entry.type === "directory",
            isSymbolicLink: entry.type === "symlink",
          });
        }
      }
    }

    // Add entries from real filesystem with file types.
    // Use the canonical path for I/O to close the TOCTOU gap.
    const canonical = this.resolveRealPath_(this.toRealPath(normalized));
    if (canonical && this.isDeletedRealPath(canonical)) {
      if (!this.memory.has(normalized)) {
        throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
      }
      return entriesMap;
    }
    if (canonical) {
      try {
        // Defense-in-depth lstat check: if the directory at `canonical` was
        // replaced with a symlink between resolveRealPath_() and readdir,
        // lstat detects it.  Node.js has no fd-based readdir, so a tiny
        // TOCTOU window remains between this lstat and the readdir below.
        if (!this.allowSymlinks) {
          const dirStat = await fs.promises.lstat(canonical);
          if (dirStat.isSymbolicLink()) {
            // Treat as non-existent — don't leak real-FS entries
            if (!this.memory.has(normalized)) {
              throw new Error(
                `ENOENT: no such file or directory, scandir '${path}'`,
              );
            }
            return entriesMap;
          }
        }
        const realEntries = await fs.promises.readdir(canonical, {
          withFileTypes: true,
        });
        for (const dirent of realEntries) {
          const entryCanonical = nodePath.join(canonical, dirent.name);
          if (
            !deletedChildren.has(dirent.name) &&
            !this.isDeletedRealPath(entryCanonical) &&
            !entriesMap.has(dirent.name)
          ) {
            entriesMap.set(dirent.name, {
              name: dirent.name,
              isFile: dirent.isFile(),
              isDirectory: dirent.isDirectory(),
              isSymbolicLink: dirent.isSymbolicLink(),
            });
          }
        }
      } catch (e) {
        rethrowFatalExecutionError(e);
        // If it's ENOENT or ENOTDIR and we don't have a directory in memory, throw
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          if (!this.memory.has(normalized)) {
            throw new Error(
              `ENOENT: no such file or directory, scandir '${path}'`,
            );
          }
        } else if ((e as NodeJS.ErrnoException).code === "ENOTDIR") {
          if (!this.memory.has(normalized)) {
            throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
          }
        } else {
          this.sanitizeError(e, path, "scandir");
        }
      }
    }

    return entriesMap;
  }

  /**
   * Follow symlinks to resolve the final directory path.
   * Returns outsideOverlay: true if the symlink points outside the overlay or
   * the resolved target doesn't exist (security - broken symlinks return []).
   */
  private async resolveForReaddir(
    path: string,
    followedSymlink = false,
    seen: Set<string> = new Set(),
  ): Promise<{ normalized: string; outsideOverlay: boolean }> {
    let normalized = normalizePath(path);
    let didFollowSymlink = followedSymlink;

    // Check memory layer first
    let entry = this.memory.get(normalized);
    while (entry && entry.type === "symlink") {
      if (seen.has(normalized) || seen.size >= MAX_SYMLINK_DEPTH) {
        throw new Error(
          `ELOOP: too many levels of symbolic links, scandir '${path}'`,
        );
      }
      seen.add(normalized);
      didFollowSymlink = true;
      normalized = this.resolveSymlink(normalized, entry.target);
      entry = this.memory.get(normalized);
    }

    // If in memory and not a symlink, we're done
    if (entry) {
      return { normalized, outsideOverlay: false };
    }

    // Check if the resolved path is within the overlay's mount point
    const relativePath = this.getRelativeToMount(normalized);
    if (relativePath === null) {
      // Path is outside the overlay - return indicator for secure handling
      return { normalized, outsideOverlay: true };
    }

    // Check real filesystem.  Use the canonical path for I/O to close the
    // TOCTOU gap between validation and use.
    const canonical = this.resolveRealPath_(this.toRealPath(normalized));
    if (!canonical) {
      // Path doesn't map to real filesystem (security check failed)
      return { normalized, outsideOverlay: true };
    }
    if (this.isDeletedRealPath(canonical)) {
      return { normalized, outsideOverlay: didFollowSymlink };
    }

    try {
      const stat = await fs.promises.lstat(canonical);
      if (stat.isSymbolicLink()) {
        if (!this.allowSymlinks) {
          return { normalized, outsideOverlay: true };
        }
        if (seen.has(normalized) || seen.size >= MAX_SYMLINK_DEPTH) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, scandir '${path}'`,
          );
        }
        seen.add(normalized);
        const rawTarget = await fs.promises.readlink(canonical);
        const virtualTarget = this.realTargetToVirtual(normalized, rawTarget);
        const resolvedTarget = this.resolveSymlink(normalized, virtualTarget);
        return this.resolveForReaddir(resolvedTarget, true, seen);
      }
      // Path exists on real filesystem
      return { normalized, outsideOverlay: false };
    } catch (e) {
      rethrowFatalExecutionError(e);
      // Path doesn't exist on real fs
      if (didFollowSymlink) {
        // Followed a symlink but target doesn't exist - broken symlink, return []
        return { normalized, outsideOverlay: true };
      }
      // No symlink was followed, let readdirCore handle the ENOENT
      return { normalized, outsideOverlay: false };
    }
  }

  /**
   * Atomically create a private file or directory that must not already
   * exist. Overlay writes land in the in-memory layer, and JS execution is
   * single-threaded, so the existence check and the insert cannot interleave.
   * The new entry shadows anything on the real filesystem underneath, so a
   * symlink already occupying the name is never written through.
   */
  async createExclusive(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    const syscall = options.directory ? "mkdir" : "open";
    validatePath(path, syscall);
    this.assertWritable(`${syscall} '${path}'`);
    const normalized = normalizePath(path);

    if (await this.existsInOverlay(normalized)) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    // Resolve symlinks in the parent, but never in the final component, and
    // require the parent to be a directory. Storing under an unresolved key
    // would create an entry that later lookups — which do resolve — could not
    // find, and an unchecked parent would allow a child beneath a file.
    const parent = dirname(normalized);
    let target = normalized;
    if (parent !== "/") {
      let resolvedParent: string;
      try {
        resolvedParent = await this.realpath(parent);
      } catch (error) {
        rethrowFatalExecutionError(error);
        throw new Error(
          `ENOENT: no such file or directory, ${syscall} '${path}'`,
        );
      }
      const parentStat = await this.statOrNull(resolvedParent);
      if (!parentStat) {
        throw new Error(
          `ENOENT: no such file or directory, ${syscall} '${path}'`,
        );
      }
      if (!parentStat.isDirectory) {
        throw new Error(`ENOTDIR: not a directory, ${syscall} '${path}'`);
      }
      target = joinPath(
        resolvedParent,
        normalized.slice(normalized.lastIndexOf("/") + 1),
      );
      if (target !== normalized && (await this.existsInOverlay(target))) {
        throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
      }
    }

    // Everything from here down is synchronous. The awaits above yield, so
    // two concurrent calls can both observe absence; claiming the name
    // without an intervening await is what makes the create exclusive
    // between them.
    if (this.memory.has(target)) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    this.setMemoryEntry(
      target,
      options.directory
        ? { type: "directory", mode: options.mode, mtime: new Date() }
        : {
            type: "file",
            content: new Uint8Array(0),
            mode: options.mode,
            mtime: new Date(),
          },
    );
    // Clear any tombstone, as the adjacent mkdir/writeFile paths do. Without
    // this, recreating a path that was removed from the real layer succeeds
    // while staying invisible to stat/exists/readdir.
    this.deleted.delete(target);
  }

  async readdir(path: string): Promise<string[]> {
    validatePath(path, "scandir");
    const { normalized, outsideOverlay } = await this.resolveForReaddir(path);
    if (outsideOverlay) {
      // Security: symlink points outside overlay, return empty
      return [];
    }
    const entriesMap = await this.readdirCore(path, normalized);
    // Sort using case-sensitive comparison to match native behavior
    return Array.from(entriesMap.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    validatePath(path, "scandir");
    const { normalized, outsideOverlay } = await this.resolveForReaddir(path);
    if (outsideOverlay) {
      // Security: symlink points outside overlay, return empty
      return [];
    }
    const entriesMap = await this.readdirCore(path, normalized);
    // Sort using case-sensitive comparison to match native behavior
    return Array.from(entriesMap.values()).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    validatePath(path, "rm");
    this.assertWritable(`rm '${path}'`);
    const normalized = normalizePath(path);

    if (normalized === "/") {
      throw new Error(`EACCES: permission denied, rm '${path}'`);
    }

    const exists = await this.existsInOverlay(normalized);
    if (!exists) {
      if (options?.force) return;
      throw new Error(`ENOENT: no such file or directory, rm '${path}'`);
    }

    // Deletion is entry-oriented: inspect with lstat so symlinks to
    // directories are unlinked rather than followed and recursively emptied.
    try {
      const stat = await this.lstat(normalized);
      if (stat.isDirectory && !stat.isSymbolicLink) {
        const children = await this.readdir(normalized);
        if (children.length > 0) {
          if (!options?.recursive) {
            throw new Error(`ENOTEMPTY: directory not empty, rm '${path}'`);
          }
          for (const child of children) {
            const childPath =
              normalized === "/" ? `/${child}` : `${normalized}/${child}`;
            await this.rm(childPath, options);
          }
        }
      }
    } catch (e) {
      rethrowFatalExecutionError(e);
      // Re-throw ENOTEMPTY and other intentional errors.
      // Only swallow errors from lstat/readdir failing (e.g., ENOENT on real-fs).
      if (
        e instanceof Error &&
        (e.message.includes("ENOTEMPTY") || e.message.includes("EISDIR"))
      ) {
        throw e;
      }
      // If lstat fails, we'll just mark it as deleted
    }

    // Remove from memory layer
    this.deleteMemoryEntry(normalized);

    // Only add a tombstone when hiding a real-FS path.
    // For memory-only files there's nothing to hide, so skip the tombstone
    // to prevent unbounded growth of the deleted set.
    if (this.existsOnRealFs(normalized)) {
      this.deleted.add(normalized);
      const realCanonical = this.resolveRealPathParent_(
        this.toRealPath(normalized),
      );
      if (realCanonical) {
        this.deletedRealPaths.add(this.canonicalRealKey(realCanonical));
      }
    }
  }

  /**
   * Check (synchronously) whether a path exists on the real filesystem.
   * Used to decide whether a tombstone is needed after deletion.
   */
  private existsOnRealFs(virtualPath: string): boolean {
    const realPath = this.toRealPath(virtualPath);
    const canonical = this.resolveRealPathParent_(realPath);
    if (!canonical) return false;
    try {
      fs.lstatSync(canonical);
      return true;
    } catch {
      return false;
    }
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    validatePath(src, "cp");
    validatePath(dest, "cp");
    this.assertWritable(`cp '${dest}'`);
    const srcNorm = normalizePath(src);
    const destNorm = normalizePath(dest);

    const srcExists = await this.existsInOverlay(srcNorm);
    if (!srcExists) {
      throw new Error(`ENOENT: no such file or directory, cp '${src}'`);
    }
    if (srcNorm === destNorm) {
      throw new Error(`EINVAL: cannot copy '${src}' onto itself, '${dest}'`);
    }

    // Plain cp follows the source link in its original directory. Recursive
    // copies (including mv) preserve the directory entry itself.
    const srcStat =
      this.allowSymlinks && !options?.recursive
        ? await this.stat(srcNorm)
        : await this.lstat(srcNorm);

    if (srcStat.isSymbolicLink) {
      if (!this.allowSymlinks) {
        throw new Error(
          `EACCES: permission denied, cp '${src}' contains a symlink`,
        );
      }
      // Validate symlink target does not escape the real-FS sandbox before copying.
      const memEntry = this.memory.get(srcNorm);
      if (!memEntry) {
        const realPath = this.toRealPath(srcNorm);
        if (!this.resolveRealPath_(realPath)) {
          throw new Error(
            `EACCES: permission denied, cp '${src}' contains an unsafe symlink`,
          );
        }
      }
      if (await this.isExistingDirectory(destNorm)) {
        throw new Error(
          `EISDIR: illegal operation on a directory, cp '${dest}'`,
        );
      }
      const target = await this.readlink(srcNorm);
      this.ensureParentDirs(destNorm);
      this.setMemoryEntry(destNorm, {
        type: "symlink",
        target,
        mode: SYMLINK_MODE,
        mtime: new Date(),
      });
      this.deleted.delete(destNorm);
    } else if (srcStat.isFile) {
      const content = await this.readFileBuffer(srcNorm);
      await this.writeFile(destNorm, content);
    } else if (srcStat.isDirectory) {
      if (!options?.recursive) {
        throw new Error(`EISDIR: is a directory, cp '${src}'`);
      }
      if (isSameOrDescendantPath(srcNorm, destNorm)) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdir(destNorm, { recursive: true });
      const children = await this.readdir(srcNorm);
      for (const child of children) {
        const srcChild = srcNorm === "/" ? `/${child}` : `${srcNorm}/${child}`;
        const destChild =
          destNorm === "/" ? `/${child}` : `${destNorm}/${child}`;
        await this.cp(srcChild, destChild, options);
      }
    } else {
      throw new Error(`EINVAL: unsupported file type, cp '${src}'`);
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    validatePath(src, "mv");
    validatePath(dest, "mv");
    this.assertWritable(`mv '${dest}'`);
    const srcNorm = normalizePath(src);
    const destNorm = normalizePath(dest);
    const srcExists = await this.existsInOverlay(srcNorm);
    if (!srcExists) {
      throw new Error(`ENOENT: no such file or directory, mv '${src}'`);
    }
    if (srcNorm === destNorm) {
      return;
    }
    const srcStat = await this.lstat(srcNorm);
    if (srcStat.isDirectory && isSameOrDescendantPath(srcNorm, destNorm)) {
      throw new Error(`EINVAL: cannot move '${src}' into itself, '${dest}'`);
    }
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true });
  }

  resolvePath(base: string, rel: string): string {
    return resolveVPath(base, rel);
  }

  getAllPaths(): string[] {
    // This is expensive for overlay fs, but we can return what's in memory
    // plus scan the real filesystem
    const paths = new Set<string>(this.memory.keys());

    // Remove deleted paths
    for (const deleted of this.deleted) {
      paths.delete(deleted);
    }

    // Add paths from real filesystem (this is a sync operation, be careful)
    this.scanRealFs(this.mountPoint, paths);

    return Array.from(paths);
  }

  private scanRealFs(virtualDir: string, paths: Set<string>): void {
    if (this.deleted.has(virtualDir)) return;

    // Use the canonical path for I/O to close the TOCTOU gap.
    const canonical = this.resolveRealPath_(this.toRealPath(virtualDir));
    if (!canonical || this.isDeletedRealPath(canonical)) return;

    try {
      const entries = fs.readdirSync(canonical);
      for (const entry of entries) {
        const virtualPath =
          virtualDir === "/" ? `/${entry}` : `${virtualDir}/${entry}`;
        const entryPath = nodePath.join(canonical, entry);
        if (this.deleted.has(virtualPath) || this.isDeletedRealPath(entryPath))
          continue;
        paths.add(virtualPath);

        // Use lstatSync to avoid following OS symlinks that could point
        // outside the sandbox root. Symlinks are listed but not traversed.
        const stat = fs.lstatSync(entryPath);
        if (stat.isDirectory()) {
          this.scanRealFs(virtualPath, paths);
        }
      }
    } catch (e) {
      rethrowFatalExecutionError(e);
      // Ignore errors
    }
  }

  async chmod(path: string, mode: number): Promise<void> {
    validatePath(path, "chmod");
    this.assertWritable(`chmod '${path}'`);
    const normalized = normalizePath(path);

    const exists = await this.existsInOverlay(normalized);
    if (!exists) {
      throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
    }

    // Follow symlinks (POSIX chmod operates on the target and fails with ENOENT on broken symlinks)
    let targetPath = normalized;
    const rawEntry = this.memory.get(normalized);
    if (rawEntry?.type === "symlink") {
      try {
        targetPath = await this.realpath(normalized);
      } catch {
        throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
      }
    }

    // If in memory, update there
    const entry = this.memory.get(targetPath);
    if (entry) {
      entry.mode = mode;
      return;
    }

    // If from real fs, we need to copy to memory layer first
    const stat = await this.stat(targetPath);
    if (stat.isFile) {
      const content = await this.readFileBuffer(targetPath);
      this.setMemoryEntry(targetPath, {
        type: "file",
        content,
        mode,
        mtime: new Date(),
      });
    } else if (stat.isDirectory) {
      this.setMemoryEntry(targetPath, {
        type: "directory",
        mode,
        mtime: new Date(),
      });
    }
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    if (!this.allowSymlinks) {
      throw new Error(`EPERM: operation not permitted, symlink '${linkPath}'`);
    }
    validatePath(target, "symlink");
    validatePath(linkPath, "symlink");
    this.assertWritable(`symlink '${linkPath}'`);
    const normalized = normalizePath(linkPath);

    const exists = await this.existsInOverlay(normalized);
    if (exists) {
      throw new Error(`EEXIST: file already exists, symlink '${linkPath}'`);
    }

    this.ensureParentDirs(normalized);
    this.setMemoryEntry(normalized, {
      type: "symlink",
      target,
      mode: SYMLINK_MODE,
      mtime: new Date(),
    });
    this.deleted.delete(normalized);
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    validatePath(existingPath, "link");
    validatePath(newPath, "link");
    this.assertWritable(`link '${newPath}'`);
    const existingNorm = normalizePath(existingPath);
    const newNorm = normalizePath(newPath);

    const existingExists = await this.existsInOverlay(existingNorm);
    if (!existingExists) {
      throw new Error(
        `ENOENT: no such file or directory, link '${existingPath}'`,
      );
    }

    const existingStat = await this.stat(existingNorm);
    if (!existingStat.isFile) {
      throw new Error(`EPERM: operation not permitted, link '${existingPath}'`);
    }

    const newExists = await this.existsInOverlay(newNorm);
    if (newExists) {
      throw new Error(`EEXIST: file already exists, link '${newPath}'`);
    }

    // Copy content to new location
    const content = await this.readFileBuffer(existingNorm);
    this.ensureParentDirs(newNorm);
    this.setMemoryEntry(newNorm, {
      type: "file",
      content,
      mode: existingStat.mode,
      mtime: new Date(),
      identity:
        existingStat.identity ??
        `overlay:${this.fsInstanceId}:${this.nextMemoryIdentity++}`,
    });
    this.deleted.delete(newNorm);
  }

  async readlink(path: string): Promise<string> {
    validatePath(path, "readlink");
    const normalized = normalizePath(path);

    if (this.deleted.has(normalized)) {
      throw new Error(`ENOENT: no such file or directory, readlink '${path}'`);
    }

    // Check memory layer first
    const entry = this.memory.get(normalized);
    if (entry) {
      if (entry.type !== "symlink") {
        throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
      }
      return entry.target;
    }

    // Fall back to real filesystem
    // For readlink, validate only the parent directory (readlink reads the
    // symlink itself, it doesn't follow it - same pattern as lstat).
    // Use the canonical path for I/O to close the TOCTOU gap.
    const canonical = this.resolveRealPathParent_(this.toRealPath(normalized));
    if (!canonical || this.isDeletedRealPath(canonical)) {
      throw new Error(`ENOENT: no such file or directory, readlink '${path}'`);
    }

    try {
      const rawTarget = await fs.promises.readlink(canonical);

      // For relative targets, verify the resolved target stays within root.
      // sanitizeSymlinkTarget treats all relative targets as "within root"
      // without resolving them, so a target like "../../../etc/passwd" would
      // be returned as-is, leaking sandbox structure information.
      if (!nodePath.isAbsolute(rawTarget)) {
        if (resolveCanonicalPath(canonical, this.canonicalRoot) === null) {
          return nodePath.basename(rawTarget);
        }
      }

      return this.realTargetToVirtual(normalized, rawTarget);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `ENOENT: no such file or directory, readlink '${path}'`,
        );
      }
      if ((e as NodeJS.ErrnoException).code === "EINVAL") {
        throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
      }
      this.sanitizeError(e, path, "readlink");
    }
  }

  /**
   * Resolve all symlinks in a path to get the canonical physical path.
   * This is equivalent to POSIX realpath().
   */
  async realpath(path: string): Promise<string> {
    validatePath(path, "realpath");
    const normalized = normalizePath(path);
    const seen = new Set<string>();
    let totalHops = 0;

    // Helper to resolve symlinks iteratively
    const resolveAll = async (p: string): Promise<string> => {
      const parts = p === "/" ? [] : p.slice(1).split("/");
      let resolved = "";

      for (const part of parts) {
        resolved = `${resolved}/${part}`;

        // Check for loops
        if (seen.has(resolved)) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, realpath '${path}'`,
          );
        }

        // Check if deleted
        if (this.deleted.has(resolved)) {
          throw new Error(
            `ENOENT: no such file or directory, realpath '${path}'`,
          );
        }

        // Check memory layer first
        let entry = this.memory.get(resolved);
        const maxLoops = MAX_SYMLINK_DEPTH;

        while (entry && entry.type === "symlink" && totalHops < maxLoops) {
          seen.add(resolved);
          resolved = this.resolveSymlink(resolved, entry.target);
          totalHops++;

          if (seen.has(resolved)) {
            throw new Error(
              `ELOOP: too many levels of symbolic links, realpath '${path}'`,
            );
          }

          if (this.deleted.has(resolved)) {
            throw new Error(
              `ENOENT: no such file or directory, realpath '${path}'`,
            );
          }

          entry = this.memory.get(resolved);
        }

        if (totalHops >= maxLoops) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, realpath '${path}'`,
          );
        }

        // If not in memory, check real filesystem.
        // Use canonical paths for I/O to close the TOCTOU gap.
        if (!entry) {
          const realPath = this.toRealPath(resolved);
          const canonical = this.resolveRealPath_(realPath);
          if (canonical) {
            try {
              const stat = await fs.promises.lstat(canonical);
              if (stat.isSymbolicLink()) {
                if (!this.allowSymlinks) {
                  throw new Error(
                    `ENOENT: no such file or directory, realpath '${path}'`,
                  );
                }
                if (++totalHops > maxLoops) {
                  throw new Error(
                    `ELOOP: too many levels of symbolic links, realpath '${path}'`,
                  );
                }
                const rawTarget = await fs.promises.readlink(canonical);
                const virtualTarget = this.realTargetToVirtual(
                  resolved,
                  rawTarget,
                );
                seen.add(resolved);
                resolved = this.resolveSymlink(resolved, virtualTarget);

                // Continue resolving from the new path
                // We need to restart from this point to handle nested symlinks
                return resolveAll(resolved);
              }
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                throw new Error(
                  `ENOENT: no such file or directory, realpath '${path}'`,
                );
              }
              this.sanitizeError(e, path, "realpath");
            }
          } else if (!this.allowSymlinks) {
            // resolveRealPath_ rejected this path (symlink traversal
            // detected). Use parent validation + lstat to check whether
            // this specific component is a symlink and throw ENOENT.
            const canonicalWithBase = this.resolveRealPathParent_(realPath);
            if (canonicalWithBase) {
              try {
                const stat = await fs.promises.lstat(canonicalWithBase);
                if (stat.isSymbolicLink()) {
                  throw new Error(
                    `ENOENT: no such file or directory, realpath '${path}'`,
                  );
                }
              } catch (e) {
                if (
                  (e as Error).message?.includes("ENOENT") ||
                  (e as Error).message?.includes("ELOOP")
                ) {
                  throw new Error(
                    `ENOENT: no such file or directory, realpath '${path}'`,
                  );
                }
                this.sanitizeError(e, path, "realpath");
              }
            }
          }
        }
      }

      return resolved || "/";
    };

    const result = await resolveAll(normalized);

    // Verify the final path exists
    const exists = await this.existsInOverlay(result);
    if (!exists) {
      throw new Error(`ENOENT: no such file or directory, realpath '${path}'`);
    }

    return result;
  }

  /**
   * Set access and modification times of a file
   * @param path - The file path
   * @param _atime - Access time (ignored, kept for API compatibility)
   * @param mtime - Modification time
   */
  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    validatePath(path, "utimes");
    this.assertWritable(`utimes '${path}'`);
    const normalized = normalizePath(path);

    const exists = await this.existsInOverlay(normalized);
    if (!exists) {
      throw new Error(`ENOENT: no such file or directory, utimes '${path}'`);
    }

    // Follow symlinks (POSIX utimes operates on the target and fails with ENOENT on broken symlinks)
    let targetPath = normalized;
    const rawEntry = this.memory.get(normalized);
    if (rawEntry?.type === "symlink") {
      try {
        targetPath = await this.realpath(normalized);
      } catch {
        throw new Error(`ENOENT: no such file or directory, utimes '${path}'`);
      }
    }

    // If in memory, update there
    const entry = this.memory.get(targetPath);
    if (entry) {
      entry.mtime = mtime;
      return;
    }

    // If from real fs, we need to copy to memory layer first
    const stat = await this.stat(targetPath);
    if (stat.isFile) {
      const content = await this.readFileBuffer(targetPath);
      this.setMemoryEntry(targetPath, {
        type: "file",
        content,
        mode: stat.mode,
        mtime,
      });
    } else if (stat.isDirectory) {
      this.setMemoryEntry(targetPath, {
        type: "directory",
        mode: stat.mode,
        mtime,
      });
    }
  }
}
