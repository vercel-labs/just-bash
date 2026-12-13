import {
  type ByteString,
  unsafeBytesFromLatin1,
  utf8ByteLength,
} from "../../encoding.js";
import { DefenseInDepthBox } from "../../security/defense-in-depth-box.js";
import { fromBuffer, getEncoding, toBuffer } from "../encoding.js";
import { mergeFileWrite, registerEntryPathOperations } from "../entry-path.js";
import type {
  BufferEncoding,
  CpOptions,
  CreateExclusiveOptions,
  DirectoryEntry,
  DirentEntry,
  FileContent,
  FileEntry,
  FileInit,
  FsEntry,
  FsStat,
  IFileSystem,
  InitialFiles,
  LazyFileEntry,
  LazyFileProvider,
  MkdirOptions,
  ReadFileOptions,
  RmOptions,
  SymlinkEntry,
  WriteFileOptions,
} from "../interface.js";
import {
  type FileWriteHandle,
  type FileWriteOpenOptions,
  isOpenFileWrite,
  registerFileWriteOpener,
  VirtualFileWrites,
} from "../open-file-write.js";
import {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  isSameOrDescendantPath,
  joinPath,
  MAX_SYMLINK_DEPTH,
  normalizePath,
  resolvePath,
  resolveSymlinkTarget,
  SYMLINK_MODE,
  validatePath,
} from "../path-utils.js";
import { ReadPermissionError } from "../permission-utils.js";

// Re-export for backwards compatibility
export type {
  BufferEncoding,
  FileContent,
  FileEntry,
  LazyFileEntry,
  DirectoryEntry,
  SymlinkEntry,
  FsEntry,
  FsStat,
  IFileSystem,
};

export interface FsData {
  [path: string]: FsEntry;
}

export interface InMemoryFsOptions {
  /** Aggregate materialized file bytes retained by this filesystem. */
  maxTotalBytes?: number;
}

// Text encoder for legacy string content conversion
const textEncoder = new TextEncoder();

/**
 * Type guard to check if a value is a FileInit object
 */
function isFileInit(
  value: FileContent | FileInit | LazyFileProvider,
): value is FileInit {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    "content" in value
  );
}

export class InMemoryFs implements IFileSystem {
  private data: Map<string, FsEntry> = new Map();
  private entryIdentities = new WeakMap<FsEntry, string>();
  private nextEntryIdentity = 1;
  private readonly openWrites = new VirtualFileWrites();
  private readonly maxTotalBytes: number;
  private retainedBytes = 0;
  /** Number of directory entries retaining each hard-link-compatible buffer. */
  private contentReferences = new WeakMap<Uint8Array, number>();

  private materializedContent(entry: FsEntry | undefined): FileContent | null {
    return entry?.type === "file" && "content" in entry ? entry.content : null;
  }

  private storedByteLength(content: FileContent | null): number {
    if (content === null) return 0;
    return content instanceof Uint8Array
      ? content.byteLength
      : utf8ByteLength(content);
  }

  private wouldReleaseBytes(entry: FsEntry | undefined): number {
    const content = this.materializedContent(entry);
    if (content === null) return 0;
    if (!(content instanceof Uint8Array)) return this.storedByteLength(content);
    return this.contentReferences.get(content) === 1 ? content.byteLength : 0;
  }

  /**
   * Check a newly allocated, unique file body before creating its buffer.
   * Replacing the final reference to an old body credits those bytes.
   */
  private assertCanAllocate(path: string, prospectiveBytes: number): void {
    const releasedBytes = this.wouldReleaseBytes(this.data.get(path));
    this.assertCapacity(prospectiveBytes, releasedBytes);
  }

  private assertCapacity(
    prospectiveBytes: number,
    releasedBytes: number,
  ): void {
    if (
      !Number.isSafeInteger(prospectiveBytes) ||
      prospectiveBytes < 0 ||
      prospectiveBytes > this.maxTotalBytes - this.retainedBytes + releasedBytes
    ) {
      throw new Error(
        `ENOSPC: in-memory filesystem byte limit exceeded (${this.maxTotalBytes} bytes)`,
      );
    }
  }

  private detachOpenFile(path: string): void {
    if (!this.openWrites.has(path)) return;
    const content = this.materializedContent(this.data.get(path));
    const base = content === null ? new Uint8Array(0) : toBuffer(content);
    if (content instanceof Uint8Array && content.length) {
      this.contentReferences.set(
        content,
        (this.contentReferences.get(content) ?? 0) + 1,
      );
    } else {
      this.retainedBytes += base.length;
    }
    let original =
      content instanceof Uint8Array && content.length ? content : undefined;
    this.openWrites.unlink(path, {
      chunks: base.length ? [base] : [],
      size: base.length,
      resize: (added, released) => {
        const refs = original ? (this.contentReferences.get(original) ?? 0) : 0;
        const credit =
          released - (original && released && refs > 1 ? original.length : 0);
        this.assertCapacity(added, credit);
        if (original && released) {
          if (refs > 1) this.contentReferences.set(original, refs - 1);
          else this.contentReferences.delete(original);
          original = undefined;
        }
        this.retainedBytes += added - credit;
      },
    });
  }

  /** Replace one path while updating retained storage in constant time. */
  private setEntry(path: string, entry: FsEntry): void {
    const previous = this.data.get(path);
    const previousContent = this.materializedContent(previous);
    const nextContent = this.materializedContent(entry);

    if (previousContent === nextContent) {
      this.data.set(path, entry);
      return;
    }

    const releasedBytes = this.wouldReleaseBytes(previous);
    const addedBytes =
      nextContent instanceof Uint8Array
        ? this.contentReferences.has(nextContent)
          ? 0
          : nextContent.byteLength
        : this.storedByteLength(nextContent);
    if (addedBytes > this.maxTotalBytes - this.retainedBytes + releasedBytes) {
      throw new Error(
        `ENOSPC: in-memory filesystem byte limit exceeded (${this.maxTotalBytes} bytes)`,
      );
    }

    if (previousContent instanceof Uint8Array) {
      const references = this.contentReferences.get(previousContent) ?? 0;
      if (references <= 1) this.contentReferences.delete(previousContent);
      else this.contentReferences.set(previousContent, references - 1);
    }
    if (nextContent instanceof Uint8Array) {
      this.contentReferences.set(
        nextContent,
        (this.contentReferences.get(nextContent) ?? 0) + 1,
      );
    }
    this.retainedBytes += addedBytes - releasedBytes;
    this.data.set(path, entry);
  }

  private deleteEntry(path: string): boolean {
    const entry = this.data.get(path);
    if (!entry) return false;
    const content = this.materializedContent(entry);
    const releasedBytes = this.wouldReleaseBytes(entry);
    if (content instanceof Uint8Array) {
      const references = this.contentReferences.get(content) ?? 0;
      if (references <= 1) this.contentReferences.delete(content);
      else this.contentReferences.set(content, references - 1);
    }
    this.retainedBytes -= releasedBytes;
    return this.data.delete(path);
  }

  private contentByteLength(
    content: FileContent,
    encoding?: BufferEncoding,
  ): number {
    if (content instanceof Uint8Array) return content.byteLength;
    if (encoding === "hex") return Math.floor(content.length / 2);
    if (encoding === "base64") {
      const padding = content.endsWith("==")
        ? 2
        : content.endsWith("=")
          ? 1
          : 0;
      return Math.max(0, Math.floor((content.length * 3) / 4) - padding);
    }
    if (encoding === "binary" || encoding === "latin1") return content.length;
    return utf8ByteLength(content);
  }

  private identityFor(entry: FsEntry): string {
    let identity = this.entryIdentities.get(entry);
    if (!identity) {
      identity = `memfs:${this.nextEntryIdentity++}`;
      this.entryIdentities.set(entry, identity);
    }
    return identity;
  }

  constructor(initialFiles?: InitialFiles, options: InMemoryFsOptions = {}) {
    this.maxTotalBytes = options.maxTotalBytes ?? 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxTotalBytes) || this.maxTotalBytes < 0) {
      throw new Error("InMemoryFs: invalid maxTotalBytes");
    }
    // Create root directory
    this.data.set("/", {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });

    if (initialFiles) {
      for (const [path, value] of Object.entries(initialFiles)) {
        if (typeof value === "function") {
          // Lazy file - store provider function, called on first read
          this.writeFileLazy(path, value);
        } else if (isFileInit(value)) {
          // Extended init with metadata
          this.writeFileSync(path, value.content, undefined, {
            mode: value.mode,
            mtime: value.mtime,
          });
        } else {
          // Simple content
          this.writeFileSync(path, value);
        }
      }
    }
    registerFileWriteOpener(this, async (path, options) => {
      await options.prepare?.();
      return this.openFileWrite(path, options);
    });
    registerEntryPathOperations(this, {
      statForRead: (path) => this.statInternal(path, true),
      lstat: (path) =>
        this.lstat === InMemoryFs.prototype.lstat
          ? this.lstatInternal(path, false)
          : this.lstat(path),
      replaceRegularFile: (path, content, mode) => {
        const target = normalizePath(path);
        if (this.data.get(target)?.type !== "file") return false;
        if (this.openWrites.has(target)) {
          this.assertCapacity(content.length, 0);
          this.detachOpenFile(target);
        }
        this.writeFileSync(path, content, undefined, { mode });
        return true;
      },
      writeFileAt: (path, content, position) =>
        this.writeFileAt(path, content, position),
    });
  }

  private ensureParentDirs(path: string): void {
    const dir = dirname(path);
    if (dir === "/") return;

    if (!this.data.has(dir)) {
      this.ensureParentDirs(dir);
      this.data.set(dir, {
        type: "directory",
        mode: DEFAULT_DIR_MODE,
        mtime: new Date(),
      });
    }
  }

  // Sync method for writing files
  writeFileSync(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
    metadata?: { mode?: number; mtime?: Date },
  ): void {
    validatePath(path, "write");
    const normalized = normalizePath(path);
    this.ensureParentDirs(normalized);

    // Store content - convert to Uint8Array for internal storage
    const encoding = getEncoding(options);
    this.assertCanAllocate(
      normalized,
      this.contentByteLength(content, encoding),
    );
    const buffer = toBuffer(content, encoding);

    this.setEntry(normalized, {
      type: "file",
      content: buffer,
      mode: metadata?.mode ?? DEFAULT_FILE_MODE,
      mtime: metadata?.mtime ?? new Date(),
    });
  }

  /**
   * Store a lazy file entry whose content is provided by a function on first read.
   * Writing to the path replaces the lazy entry, so the function is never called.
   */
  writeFileLazy(
    path: string,
    lazy: () => string | Uint8Array | Promise<string | Uint8Array>,
    metadata?: { mode?: number; mtime?: Date },
  ): void {
    validatePath(path, "write");
    const normalized = normalizePath(path);
    this.ensureParentDirs(normalized);

    this.setEntry(normalized, {
      type: "file",
      lazy,
      mode: metadata?.mode ?? DEFAULT_FILE_MODE,
      mtime: metadata?.mtime ?? new Date(),
    });
  }

  /**
   * Materialize a lazy file entry, replacing it with a concrete FileEntry.
   * Returns the materialized FileEntry.
   */
  private async materializeLazy(
    path: string,
    entry: LazyFileEntry,
  ): Promise<FileEntry> {
    // Providers are host-supplied code; without the trusted scope, real
    // async I/O would trip the sandbox blocked-globals traps.
    const content = await DefenseInDepthBox.runTrustedAsync(async () =>
      entry.lazy(),
    );
    const buffer =
      typeof content === "string" ? textEncoder.encode(content) : content;
    const materialized: FileEntry = {
      type: "file",
      content: buffer,
      mode: entry.mode,
      mtime: entry.mtime,
    };
    this.assertCanAllocate(path, buffer.byteLength);
    this.setEntry(path, materialized);
    this.entryIdentities.set(materialized, this.identityFor(entry));
    return materialized;
  }

  // Async public API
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
    // Resolve all symlinks in the path (including intermediate components)
    const resolvedPath = this.resolvePathWithSymlinks(path);
    const entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }
    if (entry.type !== "file") {
      throw new Error(
        `EISDIR: illegal operation on a directory, read '${path}'`,
      );
    }
    if ((entry.mode & 0o400) === 0) {
      throw new Error(`EACCES: permission denied, open '${path}'`);
    }

    // Materialize lazy files on first read
    if ("lazy" in entry) {
      const materialized = await this.materializeLazy(resolvedPath, entry);
      return materialized.content instanceof Uint8Array
        ? materialized.content
        : textEncoder.encode(materialized.content);
    }

    // Return content as Uint8Array
    if (entry.content instanceof Uint8Array) {
      return entry.content;
    }
    // Legacy string content - convert to Uint8Array
    return textEncoder.encode(entry.content);
  }

  async writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "write");
    const resolvedPath = this.resolvePathWithSymlinks(path);
    const entry = this.data.get(resolvedPath);
    const identity =
      entry?.type === "file" ? this.identityFor(entry) : undefined;
    const opened = isOpenFileWrite(options, identity, path);
    if (!opened && entry?.type === "file" && (entry.mode & 0o200) === 0) {
      throw new Error(`EACCES: permission denied, open '${path}'`);
    }
    this.writeFileSync(
      path,
      content,
      options,
      entry?.type === "file" ? { mode: entry.mode } : undefined,
    );
    const replacement = this.data.get(resolvedPath);
    if (identity && replacement && resolvedPath === normalizePath(path)) {
      this.entryIdentities.set(replacement, identity);
    }
  }

  private async writeFileAt(
    path: string,
    content: Uint8Array,
    position: number,
  ): Promise<void> {
    validatePath(path, "write");
    const resolved = this.resolvePathWithSymlinks(path);
    let entry = this.data.get(resolved);
    if (entry?.type !== "file") {
      throw new Error(`EACCES: not a regular file, write '${path}'`);
    }
    if (!(entry.mode & 0o200)) {
      throw new Error(`EACCES: permission denied, open '${path}'`);
    }
    if ("lazy" in entry) entry = await this.materializeLazy(resolved, entry);
    const current = toBuffer(entry.content);
    this.assertCanAllocate(
      resolved,
      Math.max(current.length, position + content.length),
    );
    await this.writeFile(resolved, mergeFileWrite(current, content, position));
  }

  private async openFileWrite(
    path: string,
    { scope }: FileWriteOpenOptions,
  ): Promise<FileWriteHandle | undefined> {
    const resolved = this.resolvePathWithSymlinks(path);
    const entry = this.data.get(resolved);
    if (entry?.type !== "file") return undefined;
    if ((entry.mode & 0o200) === 0) {
      throw new Error(`EACCES: permission denied, open '${path}'`);
    }
    return this.openWrites.open(this, resolved, this.identityFor(entry), scope);
  }

  async appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "append");
    const normalized = normalizePath(path);
    const resolvedPath = this.resolvePathWithSymlinks(path);
    const resolvedEntry = this.data.get(resolvedPath);
    const identity =
      resolvedEntry?.type === "file"
        ? this.identityFor(resolvedEntry)
        : undefined;
    const opened = isOpenFileWrite(options, identity, path);
    if (
      !opened &&
      resolvedEntry?.type === "file" &&
      (resolvedEntry.mode & 0o200) === 0
    ) {
      throw new Error(`EACCES: permission denied, open '${path}'`);
    }
    const existing = this.data.get(normalized);

    if (existing && existing.type === "directory") {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }

    const encoding = getEncoding(options);
    const newByteLength = this.contentByteLength(content, encoding);

    if (existing?.type === "file") {
      // Materialize lazy files before appending
      let materialized = existing;
      if ("lazy" in materialized) {
        materialized = await this.materializeLazy(normalized, materialized);
      }

      // Get existing content as buffer
      const existingBuffer =
        "content" in materialized && materialized.content instanceof Uint8Array
          ? materialized.content
          : textEncoder.encode(
              "content" in materialized ? (materialized.content as string) : "",
            );

      this.assertCanAllocate(
        normalized,
        existingBuffer.byteLength + newByteLength,
      );
      const newBuffer = toBuffer(content, encoding);

      // Concatenate buffers
      const combined = new Uint8Array(existingBuffer.length + newBuffer.length);
      combined.set(existingBuffer);
      combined.set(newBuffer, existingBuffer.length);

      const appended: FileEntry = {
        type: "file",
        content: combined,
        mode: materialized.mode,
        mtime: new Date(),
      };
      this.setEntry(normalized, appended);
      this.entryIdentities.set(appended, this.identityFor(materialized));
    } else {
      this.writeFileSync(
        path,
        content,
        options,
        resolvedEntry?.type === "file"
          ? { mode: resolvedEntry.mode }
          : undefined,
      );
    }
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    try {
      const resolvedPath = this.resolvePathWithSymlinks(path);
      return this.data.has(resolvedPath);
    } catch {
      // Path resolution failed (e.g., broken symlink in path)
      return false;
    }
  }

  async stat(path: string): Promise<FsStat> {
    return this.statInternal(path, false);
  }

  private async statInternal(path: string, forRead: boolean): Promise<FsStat> {
    validatePath(path, "stat");
    // Resolve all symlinks in the path (including intermediate components)
    const resolvedPath = this.resolvePathWithSymlinks(path);
    let entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
    }

    // Materialize lazy files to get accurate size
    if (entry.type === "file" && "lazy" in entry) {
      if (forRead && !(entry.mode & 0o400)) throw new ReadPermissionError(path);
      entry = await this.materializeLazy(resolvedPath, entry);
    }

    // Calculate size: for files, it's the byte length; for directories, it's 0
    let size = 0;
    if (entry.type === "file" && "content" in entry && entry.content) {
      if (entry.content instanceof Uint8Array) {
        size = entry.content.length;
      } else {
        // Legacy string content - calculate byte length
        size = textEncoder.encode(entry.content).length;
      }
    }

    return {
      isFile: entry.type === "file",
      isDirectory: entry.type === "directory",
      isSymbolicLink: false, // stat follows symlinks, so this is always false
      mode: entry.mode,
      size,
      mtime: entry.mtime || new Date(),
      identity: this.identityFor(entry),
    };
  }

  async lstat(path: string): Promise<FsStat> {
    return this.lstatInternal(path, true);
  }

  private async lstatInternal(
    path: string,
    loadContent: boolean,
  ): Promise<FsStat> {
    validatePath(path, "lstat");
    // Resolve intermediate symlinks but NOT the final component
    const resolvedPath = this.resolveIntermediateSymlinks(path);
    let entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    }

    // For symlinks, return symlink info (don't follow)
    if (entry.type === "symlink") {
      return {
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
        mode: entry.mode,
        size: entry.target.length,
        mtime: entry.mtime || new Date(),
      };
    }

    // Materialize lazy files to get accurate size
    if (entry.type === "file" && "lazy" in entry && loadContent) {
      entry = await this.materializeLazy(resolvedPath, entry);
    }

    // Calculate size: for files, it's the byte length; for directories, it's 0
    let size = 0;
    if (entry.type === "file" && "content" in entry && entry.content) {
      if (entry.content instanceof Uint8Array) {
        size = entry.content.length;
      } else {
        // Legacy string content - calculate byte length
        size = textEncoder.encode(entry.content).length;
      }
    }

    return {
      isFile: entry.type === "file",
      isDirectory: entry.type === "directory",
      isSymbolicLink: false,
      mode: entry.mode,
      size,
      mtime: entry.mtime || new Date(),
      identity: this.identityFor(entry),
    };
  }

  /**
   * Resolve symlinks in intermediate path components only (not the final component).
   * Used by lstat which should not follow the final symlink.
   */
  private resolveIntermediateSymlinks(path: string): string {
    const normalized = normalizePath(path);
    if (normalized === "/") return "/";

    const parts = normalized.slice(1).split("/");
    if (parts.length <= 1) return normalized; // No intermediate components

    let resolvedPath = "";
    const seen = new Set<string>();

    // Process all but the last component
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      resolvedPath = `${resolvedPath}/${part}`;

      let entry = this.data.get(resolvedPath);
      let loopCount = 0;
      const maxLoops = MAX_SYMLINK_DEPTH;

      while (entry && entry.type === "symlink" && loopCount < maxLoops) {
        if (seen.has(resolvedPath)) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, lstat '${path}'`,
          );
        }
        seen.add(resolvedPath);
        resolvedPath = resolveSymlinkTarget(resolvedPath, entry.target);
        entry = this.data.get(resolvedPath);
        loopCount++;
      }

      if (loopCount >= maxLoops) {
        throw new Error(
          `ELOOP: too many levels of symbolic links, lstat '${path}'`,
        );
      }
    }

    // Append the final component without resolving
    return `${resolvedPath}/${parts[parts.length - 1]}`;
  }

  /**
   * Resolve all symlinks in a path, including intermediate components.
   * For example: /home/user/linkdir/file.txt where linkdir is a symlink to "subdir"
   * would resolve to /home/user/subdir/file.txt
   */
  private resolvePathWithSymlinks(path: string): string {
    const normalized = normalizePath(path);
    if (normalized === "/") return "/";

    const parts = normalized.slice(1).split("/");
    let resolvedPath = "";
    const seen = new Set<string>();

    for (const part of parts) {
      resolvedPath = `${resolvedPath}/${part}`;

      // Check if this path component is a symlink
      let entry = this.data.get(resolvedPath);
      let loopCount = 0;
      const maxLoops = MAX_SYMLINK_DEPTH; // Prevent infinite loops

      while (entry && entry.type === "symlink" && loopCount < maxLoops) {
        if (seen.has(resolvedPath)) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, open '${path}'`,
          );
        }
        seen.add(resolvedPath);

        // Resolve the symlink
        resolvedPath = resolveSymlinkTarget(resolvedPath, entry.target);
        entry = this.data.get(resolvedPath);
        loopCount++;
      }

      if (loopCount >= maxLoops) {
        throw new Error(
          `ELOOP: too many levels of symbolic links, open '${path}'`,
        );
      }
    }

    return resolvedPath;
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    this.mkdirSync(path, options);
  }

  /**
   * Atomically create a private file or directory that must not already
   * exist. Execution is single-threaded, so the existence check and the
   * insert cannot be interleaved; `this.data` is keyed by normalized path, so
   * a symlink occupying the name is seen as a collision rather than followed.
   */
  async createExclusive(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    const syscall = options.directory ? "mkdir" : "open";
    validatePath(path, options.directory ? "mkdir" : "write");
    const normalized = normalizePath(path);

    // Resolve symlinks in the parent, but never in the final component: a
    // symlinked temp directory must work, while a symlink occupying the name
    // itself is a collision rather than a target to create through. Storing
    // under the unresolved key would create an entry that every subsequent
    // lookup — which does resolve — could not find.
    const parent = dirname(normalized);
    const resolvedParent =
      parent === "/" ? "/" : this.resolvePathWithSymlinks(parent);
    const target = joinPath(
      resolvedParent,
      normalized.slice(normalized.lastIndexOf("/") + 1),
    );

    if (this.data.has(target)) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    if (resolvedParent !== "/") {
      const parentEntry = this.data.get(resolvedParent);
      if (!parentEntry) {
        throw new Error(
          `ENOENT: no such file or directory, ${syscall} '${path}'`,
        );
      }
      if (parentEntry.type !== "directory") {
        throw new Error(`ENOTDIR: not a directory, ${syscall} '${path}'`);
      }
    }

    if (options.directory) {
      this.setEntry(target, {
        type: "directory",
        mode: options.mode,
        mtime: new Date(),
      });
      return;
    }

    this.assertCanAllocate(target, 0);
    this.setEntry(target, {
      type: "file",
      content: new Uint8Array(0),
      mode: options.mode,
      mtime: new Date(),
    });
  }

  /**
   * Synchronous version of mkdir
   */
  mkdirSync(path: string, options?: MkdirOptions): void {
    validatePath(path, "mkdir");
    const normalized = normalizePath(path);

    if (this.data.has(normalized)) {
      const entry = this.data.get(normalized);
      if (entry?.type === "file") {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      // Directory already exists
      if (!options?.recursive) {
        throw new Error(`EEXIST: directory already exists, mkdir '${path}'`);
      }
      return; // With -p, silently succeed if directory exists
    }

    const parent = dirname(normalized);
    if (parent !== "/" && !this.data.has(parent)) {
      if (options?.recursive) {
        this.mkdirSync(parent, { recursive: true });
      } else {
        throw new Error(`ENOENT: no such file or directory, mkdir '${path}'`);
      }
    }

    this.data.set(normalized, {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });
  }

  async readdir(path: string): Promise<string[]> {
    const entries = await this.readdirWithFileTypes(path);
    return entries.map((e) => e.name);
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    validatePath(path, "scandir");
    let normalized = normalizePath(path);
    let entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }

    // Follow symlinks to get to the actual directory
    const seen = new Set<string>();
    while (entry && entry.type === "symlink") {
      if (seen.has(normalized)) {
        throw new Error(
          `ELOOP: too many levels of symbolic links, scandir '${path}'`,
        );
      }
      seen.add(normalized);
      normalized = resolveSymlinkTarget(normalized, entry.target);
      entry = this.data.get(normalized);
    }

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }
    if (entry.type !== "directory") {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }

    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const entriesMap = new Map<string, DirentEntry>();

    for (const [p, fsEntry] of this.data.entries()) {
      if (p === normalized) continue;
      if (p.startsWith(prefix)) {
        const rest = p.slice(prefix.length);
        const name = rest.split("/")[0];
        // Only add direct children (no nested paths)
        if (name && !rest.includes("/", name.length) && !entriesMap.has(name)) {
          entriesMap.set(name, {
            name,
            isFile: fsEntry.type === "file",
            isDirectory: fsEntry.type === "directory",
            isSymbolicLink: fsEntry.type === "symlink",
          });
        }
      }
    }

    // Sort using default string comparison (case-sensitive) to match readdir behavior
    return Array.from(entriesMap.values()).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    validatePath(path, "rm");
    const normalized = normalizePath(path);
    const entry = this.data.get(normalized);

    if (!entry) {
      if (options?.force) return;
      throw new Error(`ENOENT: no such file or directory, rm '${path}'`);
    }

    if (entry.type === "directory") {
      const children = await this.readdir(normalized);
      if (children.length > 0) {
        if (!options?.recursive) {
          throw new Error(`ENOTEMPTY: directory not empty, rm '${path}'`);
        }
        for (const child of children) {
          const childPath = joinPath(normalized, child);
          await this.rm(childPath, options);
        }
      }
    }

    this.detachOpenFile(normalized);
    this.deleteEntry(normalized);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    validatePath(src, "cp");
    validatePath(dest, "cp");
    const srcNorm = normalizePath(src);
    const destNorm = normalizePath(dest);
    const srcEntry = this.data.get(srcNorm);

    if (!srcEntry) {
      throw new Error(`ENOENT: no such file or directory, cp '${src}'`);
    }

    if (srcEntry.type === "file" && (srcEntry.mode & 0o400) === 0) {
      throw new ReadPermissionError(src);
    }

    if (srcEntry.type === "file") {
      const destEntry = this.data.get(this.resolvePathWithSymlinks(destNorm));
      if (destEntry?.type === "file" && (destEntry.mode & 0o200) === 0) {
        throw new Error(`EACCES: permission denied, open '${dest}'`);
      }
      this.ensureParentDirs(destNorm);
      const mode = destEntry?.type === "file" ? destEntry.mode : srcEntry.mode;
      let copy: FileEntry | LazyFileEntry;
      // Deep copy: create a new Uint8Array to avoid sharing the buffer reference
      if ("content" in srcEntry) {
        const sourceBytes =
          srcEntry.content instanceof Uint8Array
            ? srcEntry.content.byteLength
            : textEncoder.encode(srcEntry.content).byteLength;
        this.assertCanAllocate(destNorm, sourceBytes);
        const contentCopy =
          srcEntry.content instanceof Uint8Array
            ? new Uint8Array(srcEntry.content)
            : srcEntry.content;
        copy = { ...srcEntry, content: contentCopy, mode };
      } else {
        // Lazy file - copy the lazy reference (will be materialized on read)
        copy = { ...srcEntry, mode };
      }
      if (destEntry?.type === "file" && this.data.get(destNorm) === destEntry) {
        this.entryIdentities.set(copy, this.identityFor(destEntry));
      }
      this.setEntry(destNorm, copy);
    } else if (srcEntry.type === "symlink") {
      // Copy the symlink itself (not its target)
      this.ensureParentDirs(destNorm);
      this.detachOpenFile(destNorm);
      this.setEntry(destNorm, { ...srcEntry });
    } else if (srcEntry.type === "directory") {
      if (!options?.recursive) {
        throw new Error(`EISDIR: is a directory, cp '${src}'`);
      }
      if (isSameOrDescendantPath(srcNorm, destNorm)) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdir(destNorm, { recursive: true });
      const children = await this.readdir(srcNorm);
      for (const child of children) {
        const srcChild = joinPath(srcNorm, child);
        const destChild = joinPath(destNorm, child);
        await this.cp(srcChild, destChild, options);
      }
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    validatePath(src, "mv");
    validatePath(dest, "mv");
    const srcNorm = normalizePath(src);
    const destNorm = normalizePath(dest);
    if (srcNorm === destNorm) return;

    const source = this.data.get(srcNorm);
    if (!source) {
      throw new Error(`ENOENT: no such file or directory, mv '${src}'`);
    }
    if (
      source.type === "directory" &&
      isSameOrDescendantPath(srcNorm, destNorm)
    ) {
      throw new Error(`EINVAL: cannot move '${src}' into itself, '${dest}'`);
    }

    if (source.type === "directory") {
      await this.mkdir(destNorm, { recursive: true });
      const children = await this.readdir(srcNorm);
      for (const child of children) {
        await this.mv(joinPath(srcNorm, child), joinPath(destNorm, child));
      }
      this.deleteEntry(srcNorm);
      return;
    }

    this.ensureParentDirs(destNorm);
    this.detachOpenFile(destNorm);
    // Reuse the same body while the old path still retains it. The accounting
    // helper therefore sees an existing reference and a rename never needs
    // temporary capacity equal to the file size.
    this.setEntry(destNorm, source);
    this.deleteEntry(srcNorm);
    this.openWrites.rename(srcNorm, destNorm);
  }

  // Get all paths (useful for debugging/glob)
  getAllPaths(): string[] {
    return Array.from(this.data.keys());
  }

  resolvePath(base: string, path: string): string {
    return resolvePath(base, path);
  }

  // Change file/directory permissions
  async chmod(path: string, mode: number): Promise<void> {
    validatePath(path, "chmod");
    const normalized = normalizePath(path);
    const entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
    }

    entry.mode = mode;
  }

  // Create a symbolic link
  async symlink(target: string, linkPath: string): Promise<void> {
    validatePath(linkPath, "symlink");
    const normalized = normalizePath(linkPath);

    if (this.data.has(normalized)) {
      throw new Error(`EEXIST: file already exists, symlink '${linkPath}'`);
    }

    this.ensureParentDirs(normalized);
    this.data.set(normalized, {
      type: "symlink",
      target,
      mode: SYMLINK_MODE,
      mtime: new Date(),
    });
  }

  // Create a hard link
  async link(existingPath: string, newPath: string): Promise<void> {
    validatePath(existingPath, "link");
    validatePath(newPath, "link");
    const existingNorm = normalizePath(existingPath);
    const newNorm = normalizePath(newPath);

    const entry = this.data.get(existingNorm);
    if (!entry) {
      throw new Error(
        `ENOENT: no such file or directory, link '${existingPath}'`,
      );
    }

    if (entry.type !== "file") {
      throw new Error(`EPERM: operation not permitted, link '${existingPath}'`);
    }

    if (this.data.has(newNorm)) {
      throw new Error(`EEXIST: file already exists, link '${newPath}'`);
    }

    // Materialize lazy files before creating a hard link
    let resolved = entry;
    if ("lazy" in resolved) {
      resolved = await this.materializeLazy(existingNorm, resolved);
    }

    this.ensureParentDirs(newNorm);
    // For hard links, we create a copy (simulating inode sharing)
    // In a real fs, they'd share the same inode
    const linkedEntry: FileEntry = {
      type: "file",
      content: (resolved as FileEntry).content,
      mode: resolved.mode,
      mtime: resolved.mtime,
    };
    this.entryIdentities.set(linkedEntry, this.identityFor(resolved));
    this.setEntry(newNorm, linkedEntry);
  }

  // Read the target of a symbolic link
  async readlink(path: string): Promise<string> {
    validatePath(path, "readlink");
    const normalized = normalizePath(path);
    const entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, readlink '${path}'`);
    }

    if (entry.type !== "symlink") {
      throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
    }

    return entry.target;
  }

  /**
   * Resolve all symlinks in a path to get the canonical physical path.
   * This is equivalent to POSIX realpath().
   */
  async realpath(path: string): Promise<string> {
    validatePath(path, "realpath");
    // resolvePathWithSymlinks already resolves all symlinks
    const resolved = this.resolvePathWithSymlinks(path);

    // Verify the path exists
    if (!this.data.has(resolved)) {
      throw new Error(`ENOENT: no such file or directory, realpath '${path}'`);
    }

    return resolved;
  }

  /**
   * Set access and modification times of a file
   * @param path - The file path
   * @param _atime - Access time (ignored, kept for API compatibility)
   * @param mtime - Modification time
   */
  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    validatePath(path, "utimes");
    const normalized = normalizePath(path);
    const resolved = this.resolvePathWithSymlinks(normalized);
    const entry = this.data.get(resolved);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, utimes '${path}'`);
    }

    // Update mtime on the entry
    entry.mtime = mtime;
  }
}
