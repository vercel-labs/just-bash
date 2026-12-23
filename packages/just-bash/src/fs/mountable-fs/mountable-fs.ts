import { type ByteString, readBytesFrom } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { ExclusiveCreateUnsupportedError } from "../create-exclusive.js";
import { InMemoryFs } from "../in-memory-fs/in-memory-fs.js";
import type {
  BufferEncoding,
  CpOptions,
  CreateExclusiveOptions,
  DirentEntry,
  FileContent,
  FsStat,
  IFileSystem,
  MkdirOptions,
  ReadFileOptions,
  RmOptions,
  WriteFileOptions,
} from "../interface.js";
import {
  DEFAULT_DIR_MODE,
  dirname,
  isSameOrDescendantPath,
  joinPath,
  normalizePath,
  resolvePath,
  validatePath,
} from "../path-utils.js";
import {
  registerAtomicSymlinkReplaceWriter,
  writeFileReplacingSymlink,
} from "../safe-write.js";
import { getHostRoots, registerHostRootProvider } from "../sanitize-error.js";

/**
 * How many entries a failed cross-mount copy names in its error. Only these
 * are kept while the walk runs; the rest are counted, so a tree with thousands
 * of symlinks the destination refuses (a node_modules) costs one error rather
 * than one the size of the tree, in memory as well as in the message.
 */
const CROSS_MOUNT_COPY_FAILURES_REPORTED = 10;

/** What a cross-mount copy could not copy: how many entries, and the first few. */
interface CrossMountCopyFailures {
  count: number;
  named: string[];
}

/**
 * Configuration for a mount point
 */
export interface MountConfig {
  /** Virtual path where the filesystem is mounted */
  mountPoint: string;
  /** The filesystem to mount at this path */
  filesystem: IFileSystem;
}

/**
 * Options for creating a MountableFs
 */
export interface MountableFsOptions {
  /** Base filesystem used for unmounted paths (defaults to InMemoryFs) */
  base?: IFileSystem;
  /** Initial mounts to configure */
  mounts?: MountConfig[];
}

// Sync writes that InMemoryFs and OverlayFs add to IFileSystem
type SyncWrites = Partial<{
  mkdirSync(path: string, options?: MkdirOptions): void;
  writeFileSync(path: string, content: string | Uint8Array): void;
}>;

/**
 * A filesystem that supports mounting other filesystems at specific paths.
 *
 * This allows combining multiple filesystem backends into a unified namespace.
 * For example, mounting a read-only knowledge base at /mnt/knowledge and a
 * read-write workspace at /home/agent.
 *
 * @example
 * ```typescript
 * const fs = new MountableFs({ base: new InMemoryFs() });
 * fs.mount('/mnt/knowledge', new OverlayFs({ root: "/path/to/knowledge", readOnly: true }));
 * fs.mount('/home/agent', new ReadWriteFs({ root: "/path/to/workspace" }));
 * ```
 */
export class MountableFs implements IFileSystem {
  private baseFs: IFileSystem;
  private mounts: Map<string, IFileSystem> = new Map();

  constructor(options?: MountableFsOptions) {
    this.baseFs = options?.base ?? new InMemoryFs();

    // Add initial mounts
    if (options?.mounts) {
      for (const { mountPoint, filesystem } of options.mounts) {
        this.mount(mountPoint, filesystem);
      }
    }

    registerHostRootProvider(this, () => {
      const roots: string[] = [];
      for (const r of getHostRoots(this.baseFs)) {
        roots.push(r);
      }
      for (const mounted of this.mounts.values()) {
        for (const r of getHostRoots(mounted)) {
          roots.push(r);
        }
      }
      return roots;
    });

    registerAtomicSymlinkReplaceWriter(
      this,
      async (path, content, encoding) => {
        validatePath(path, "write");
        if (path.endsWith("/")) {
          throw new Error(
            `EISDIR: illegal operation on a directory, write '${path}'`,
          );
        }
        const normalized = normalizePath(path);
        if (
          this.mounts.has(normalized) ||
          this.getChildMountPoints(normalized).length > 0
        ) {
          throw new Error(
            `EISDIR: illegal operation on a directory, write '${path}'`,
          );
        }
        const { fs: targetFs, relativePath } = this.routePath(path);
        await writeFileReplacingSymlink(
          targetFs,
          relativePath,
          content,
          encoding,
        );
      },
    );
  }

  /**
   * Mount a filesystem at the specified virtual path.
   *
   * @param mountPoint - The virtual path where the filesystem will be accessible
   * @param filesystem - The filesystem to mount
   * @throws Error if mounting at root '/' or inside an existing mount
   */
  mount(mountPoint: string, filesystem: IFileSystem): void {
    // Validate original path first (before normalization)
    this.validateMountPath(mountPoint);

    const normalized = normalizePath(mountPoint);

    // Validate mount point constraints
    this.validateMount(normalized);

    this.mounts.set(normalized, filesystem);
  }

  /**
   * Unmount the filesystem at the specified path.
   *
   * @param mountPoint - The virtual path to unmount
   * @throws Error if no filesystem is mounted at this path
   */
  unmount(mountPoint: string): void {
    const normalized = normalizePath(mountPoint);

    if (!this.mounts.has(normalized)) {
      throw new Error(`No filesystem mounted at '${mountPoint}'`);
    }

    this.mounts.delete(normalized);
  }

  /**
   * Get all current mounts.
   */
  getMounts(): ReadonlyArray<{ mountPoint: string; filesystem: IFileSystem }> {
    return Array.from(this.mounts, ([mountPoint, filesystem]) => ({
      mountPoint,
      filesystem,
    }));
  }

  /**
   * Check if a path is exactly a mount point.
   */
  isMountPoint(path: string): boolean {
    const normalized = normalizePath(path);
    return this.mounts.has(normalized);
  }

  /**
   * Validate mount path format before normalization.
   * Rejects paths containing . or .. segments.
   */
  private validateMountPath(mountPoint: string): void {
    validatePath(mountPoint, "mount");
    const segments = mountPoint.split("/");
    for (const segment of segments) {
      if (segment === "." || segment === "..") {
        throw new Error(
          `Invalid mount point '${mountPoint}': contains '.' or '..' segments`,
        );
      }
    }
  }

  /**
   * Validate that a mount point is allowed.
   */
  private validateMount(mountPoint: string): void {
    // Cannot mount at root
    if (mountPoint === "/") {
      throw new Error("Cannot mount at root '/'");
    }

    // Check for nested mounts (but allow remounting at same path)
    for (const existingMount of this.mounts.keys()) {
      if (existingMount === mountPoint) {
        // Remounting at same path is allowed (will replace)
        continue;
      }

      // Check if new mount is inside existing mount
      if (mountPoint.startsWith(`${existingMount}/`)) {
        throw new Error(
          `Cannot mount at '${mountPoint}': inside existing mount '${existingMount}'`,
        );
      }

      // Check if existing mount is inside new mount
      if (existingMount.startsWith(`${mountPoint}/`)) {
        throw new Error(
          `Cannot mount at '${mountPoint}': would contain existing mount '${existingMount}'`,
        );
      }
    }
  }

  /**
   * Route a path to the appropriate filesystem.
   * Returns the filesystem and the relative path within that filesystem.
   */
  private routePath(path: string): { fs: IFileSystem; relativePath: string } {
    validatePath(path, "access");
    const normalized = normalizePath(path);

    // Mount points cannot be nested, so at most one can match.
    for (const [mountPoint, filesystem] of this.mounts) {
      if (normalized === mountPoint) {
        return { fs: filesystem, relativePath: "/" };
      }
      if (normalized.startsWith(`${mountPoint}/`)) {
        return {
          fs: filesystem,
          relativePath: normalized.slice(mountPoint.length),
        };
      }
    }

    // No mount found - use base filesystem
    return { fs: this.baseFs, relativePath: normalized };
  }

  /**
   * Get mount points that are immediate children of a directory.
   */
  private getChildMountPoints(dirPath: string): string[] {
    const normalized = normalizePath(dirPath);
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const children: string[] = [];

    for (const mountPoint of this.mounts.keys()) {
      if (mountPoint.startsWith(prefix)) {
        const remainder = mountPoint.slice(prefix.length);
        const childName = remainder.split("/")[0];
        if (childName && !children.includes(childName)) {
          children.push(childName);
        }
      }
    }

    return children;
  }

  // ==================== IFileSystem Implementation ====================

  async readFile(
    path: string,
    options?: ReadFileOptions | BufferEncoding,
  ): Promise<string> {
    const { fs, relativePath } = this.routePath(path);
    return fs.readFile(relativePath, options);
  }

  async readFileBytes(path: string): Promise<ByteString> {
    const { fs, relativePath } = this.routePath(path);
    // Mounted filesystem may be a user-supplied IFileSystem that predates
    // readFileBytes; fall through to readBytesFrom which handles both.
    return readBytesFrom(fs, relativePath);
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const { fs, relativePath } = this.routePath(path);
    return fs.readFileBuffer(relativePath);
  }

  async writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "write");
    if (path.endsWith("/")) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    const normalized = normalizePath(path);
    if (
      this.mounts.has(normalized) ||
      this.getChildMountPoints(normalized).length > 0
    ) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    const { fs, relativePath } = this.routePath(path);
    return fs.writeFile(relativePath, content, options);
  }

  async appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "append");
    if (path.endsWith("/")) {
      throw new Error(
        `EISDIR: illegal operation on a directory, append '${path}'`,
      );
    }
    const normalized = normalizePath(path);
    if (
      this.mounts.has(normalized) ||
      this.getChildMountPoints(normalized).length > 0
    ) {
      throw new Error(
        `EISDIR: illegal operation on a directory, append '${path}'`,
      );
    }
    const { fs, relativePath } = this.routePath(path);
    return fs.appendFile(relativePath, content, options);
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    const normalized = normalizePath(path);

    // Check if this is exactly a mount point
    if (this.mounts.has(normalized)) {
      return true;
    }

    // Check if there are child mount points (making this a virtual directory)
    const childMounts = this.getChildMountPoints(normalized);
    if (childMounts.length > 0) {
      return true;
    }

    // Route to the appropriate filesystem
    const { fs, relativePath } = this.routePath(path);
    return fs.exists(relativePath);
  }

  async stat(path: string): Promise<FsStat> {
    const normalized = normalizePath(path);

    // Check if this is exactly a mount point
    const filesystem = this.mounts.get(normalized);
    if (filesystem) {
      // Return stats from the root of the mounted filesystem
      try {
        return await filesystem.stat("/");
      } catch (error) {
        rethrowFatalExecutionError(error);
        // Fallback to synthetic directory stats
        return {
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          mode: DEFAULT_DIR_MODE,
          size: 0,
          mtime: new Date(),
        };
      }
    }

    // Check if there are child mount points (making this a virtual directory)
    const childMounts = this.getChildMountPoints(normalized);
    if (childMounts.length > 0) {
      // Check if directory also exists in base fs
      try {
        const baseStat = await this.baseFs.stat(normalized);
        return baseStat;
      } catch (error) {
        rethrowFatalExecutionError(error);
        // Virtual directory from mount points only
        return {
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          mode: DEFAULT_DIR_MODE,
          size: 0,
          mtime: new Date(),
        };
      }
    }

    // Route to the appropriate filesystem
    const { fs, relativePath } = this.routePath(path);
    return fs.stat(relativePath);
  }

  async lstat(path: string): Promise<FsStat> {
    const normalized = normalizePath(path);

    // Check if this is exactly a mount point
    const filesystem = this.mounts.get(normalized);
    if (filesystem) {
      // Return stats from the root of the mounted filesystem
      try {
        return await filesystem.lstat("/");
      } catch (error) {
        rethrowFatalExecutionError(error);
        // Fallback to synthetic directory stats
        return {
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          mode: DEFAULT_DIR_MODE,
          size: 0,
          mtime: new Date(),
        };
      }
    }

    // Check if there are child mount points (making this a virtual directory)
    const childMounts = this.getChildMountPoints(normalized);
    if (childMounts.length > 0) {
      try {
        return await this.baseFs.lstat(normalized);
      } catch (error) {
        rethrowFatalExecutionError(error);
        return {
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          mode: DEFAULT_DIR_MODE,
          size: 0,
          mtime: new Date(),
        };
      }
    }

    // Route to the appropriate filesystem
    const { fs, relativePath } = this.routePath(path);
    return fs.lstat(relativePath);
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const normalized = normalizePath(path);

    // Cannot create directory at mount point
    if (this.mounts.has(normalized)) {
      if (options?.recursive) {
        return; // Silently succeed like mkdir -p
      }
      throw new Error(`EEXIST: directory already exists, mkdir '${path}'`);
    }

    // Check if this would be a parent of a mount point
    const childMounts = this.getChildMountPoints(normalized);
    if (childMounts.length > 0) {
      if (options?.recursive) {
        // Virtual parent directory of mounts - consider it exists
        return;
      }
      throw new Error(`EEXIST: directory already exists, mkdir '${path}'`);
    }

    const { fs, relativePath } = this.routePath(path);
    return fs.mkdir(relativePath, options);
  }

  /**
   * Atomically create a private file or directory on the owning filesystem.
   * Mount points are existing directories, so a create targeting one is a
   * collision. Delegated exclusivity is only as strong as the target
   * filesystem provides; an external implementation predating
   * `createExclusive` reports ENOSYS so callers can pick a fallback rather
   * than silently getting non-exclusive creation.
   */
  async createExclusive(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    const normalized = normalizePath(path);
    const syscall = options.directory ? "mkdir" : "open";

    if (
      this.mounts.has(normalized) ||
      this.getChildMountPoints(normalized).length > 0
    ) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    const { fs, relativePath } = this.routePath(path);
    if (!fs.createExclusive) {
      throw new ExclusiveCreateUnsupportedError(path, syscall);
    }

    // A directory that exists only because a child is mounted under it is
    // real to every reader — stat reports it, and writeFile creates through
    // it because backends make parents on write. An exclusive create refuses
    // a missing parent, so materialize the synthetic one first; otherwise
    // `mktemp -p /mnt` fails on a path `stat` calls a directory.
    const parent = dirname(relativePath);
    if (
      parent !== "/" &&
      this.getChildMountPoints(dirname(normalized)).length > 0 &&
      !(await fs.exists(parent))
    ) {
      await fs.mkdir(parent, { recursive: true });
    }

    return fs.createExclusive(relativePath, options);
  }

  /**
   * Synchronous mkdir, routed to the filesystem that owns the path.
   * @throws Error if that filesystem has no synchronous writes
   */
  mkdirSync(path: string, options?: MkdirOptions): void {
    const { fs, relativePath } = this.routePath(path);
    const target = fs as SyncWrites;
    if (!target.mkdirSync) {
      throw new Error(`ENOSYS: function not implemented, mkdir '${path}'`);
    }
    target.mkdirSync(relativePath, options);
  }

  /**
   * Synchronous writeFile, routed to the filesystem that owns the path.
   * @throws Error if that filesystem has no synchronous writes
   */
  writeFileSync(path: string, content: string | Uint8Array): void {
    const { fs, relativePath } = this.routePath(path);
    const target = fs as SyncWrites;
    if (!target.writeFileSync) {
      throw new Error(`ENOSYS: function not implemented, write '${path}'`);
    }
    target.writeFileSync(relativePath, content);
  }

  async readdir(path: string): Promise<string[]> {
    const normalized = normalizePath(path);
    const entries = new Set<string>();
    let readdirError: Error | null = null;

    // Get entries from the owning filesystem
    const { fs, relativePath } = this.routePath(path);
    try {
      const fsEntries = await fs.readdir(relativePath);
      for (const entry of fsEntries) {
        entries.add(entry);
      }
    } catch (err) {
      rethrowFatalExecutionError(err);
      // Path might not exist in base FS if only mount points are there
      const code = (err as { code?: string }).code;
      const message = (err as { message?: string }).message || "";

      if (code !== "ENOENT" && !message.includes("ENOENT")) {
        throw err;
      }
      // Save error to throw later if no mount points provide entries
      readdirError = err as Error;
    }

    // Add mount points that are immediate children
    const childMounts = this.getChildMountPoints(normalized);
    for (const child of childMounts) {
      entries.add(child);
    }

    // If no entries found and we had an error, throw the original error
    if (entries.size === 0 && readdirError && !this.mounts.has(normalized)) {
      throw readdirError;
    }

    return Array.from(entries).sort();
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    validatePath(path, "scandir");
    const normalized = normalizePath(path);
    const entries = new Map<string, DirentEntry>();
    let readdirError: Error | null = null;

    // Get entries from the owning filesystem
    const { fs, relativePath } = this.routePath(path);
    try {
      if (fs.readdirWithFileTypes) {
        const fsEntries = await fs.readdirWithFileTypes(relativePath);
        for (const entry of fsEntries) {
          entries.set(entry.name, {
            name: entry.name,
            isFile: entry.isFile && !entry.isSymbolicLink,
            isDirectory: entry.isDirectory && !entry.isSymbolicLink,
            isSymbolicLink: entry.isSymbolicLink,
          });
        }
      } else {
        // Fallback: readdir + lstat (never stat, so symlinks are never followed)
        const names = await fs.readdir(relativePath);
        for (const name of names) {
          const childRel =
            relativePath === "/" ? `/${name}` : `${relativePath}/${name}`;
          try {
            const st = await fs.lstat(childRel);
            entries.set(name, {
              name,
              isFile: st.isFile && !st.isSymbolicLink,
              isDirectory: st.isDirectory && !st.isSymbolicLink,
              isSymbolicLink: st.isSymbolicLink,
            });
          } catch (lstatErr) {
            rethrowFatalExecutionError(lstatErr);
            // Entry vanished concurrently or unreadable — skip
          }
        }
      }
    } catch (err) {
      rethrowFatalExecutionError(err);
      // Path might not exist in base FS if only mount points are there
      const code = (err as { code?: string }).code;
      const message = (err as { message?: string }).message || "";

      if (code !== "ENOENT" && !message.includes("ENOENT")) {
        throw err;
      }
      readdirError = err as Error;
    }

    // Add mount points that are immediate children (taking precedence over shadowed base entries)
    const childMounts = this.getChildMountPoints(normalized);
    for (const child of childMounts) {
      entries.set(child, {
        name: child,
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
      });
    }

    // If no entries found and we had an error, throw the original error
    if (entries.size === 0 && readdirError && !this.mounts.has(normalized)) {
      throw readdirError;
    }

    return Array.from(entries.values()).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    const normalized = normalizePath(path);

    // Cannot remove mount points
    if (this.mounts.has(normalized)) {
      throw new Error(`EBUSY: mount point, cannot remove '${path}'`);
    }

    // Check if this contains mount points
    const childMounts = this.getChildMountPoints(normalized);
    if (childMounts.length > 0) {
      throw new Error(`EBUSY: contains mount points, cannot remove '${path}'`);
    }

    const { fs, relativePath } = this.routePath(path);
    return fs.rm(relativePath, options);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    validatePath(src, "cp");
    validatePath(dest, "cp");
    const srcStat = await this.lstat(src);
    if (srcStat.isDirectory && isSameOrDescendantPath(src, dest)) {
      throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
    }
    const normalizedDest = normalizePath(dest);
    if (
      !srcStat.isDirectory &&
      (this.mounts.has(normalizedDest) ||
        this.getChildMountPoints(normalizedDest).length > 0)
    ) {
      throw new Error(`EISDIR: illegal operation on a directory, cp '${dest}'`);
    }
    const srcRoute = this.routePath(src);
    const destRoute = this.routePath(dest);

    // If same filesystem and source does not contain nested mount points, delegate directly
    if (
      srcRoute.fs === destRoute.fs &&
      this.getChildMountPoints(src).length === 0
    ) {
      return srcRoute.fs.cp(
        srcRoute.relativePath,
        destRoute.relativePath,
        options,
      );
    }

    // Cross-mount copy (or directory containing mount points)
    return this.crossMountCopy(src, dest, options);
  }

  async mv(src: string, dest: string): Promise<void> {
    validatePath(src, "mv");
    validatePath(dest, "mv");
    const normalized = normalizePath(src);
    const normalizedDest = normalizePath(dest);

    // Cannot move mount points or directories containing mount points
    if (this.mounts.has(normalized)) {
      throw new Error(`EBUSY: mount point, cannot move '${src}'`);
    }
    if (this.getChildMountPoints(normalized).length > 0) {
      throw new Error(`EBUSY: contains mount points, cannot move '${src}'`);
    }
    if (
      this.mounts.has(normalizedDest) ||
      this.getChildMountPoints(normalizedDest).length > 0
    ) {
      throw new Error(`EBUSY: mount point, cannot overwrite '${dest}'`);
    }

    const srcStat = await this.lstat(src);
    if (srcStat.isDirectory && isSameOrDescendantPath(src, dest)) {
      throw new Error(`EINVAL: cannot move '${src}' into itself, '${dest}'`);
    }

    const srcRoute = this.routePath(src);
    const destRoute = this.routePath(dest);

    // If same filesystem, delegate directly
    if (srcRoute.fs === destRoute.fs) {
      return srcRoute.fs.mv(srcRoute.relativePath, destRoute.relativePath);
    }

    // Cross-mount move: copy then delete
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true });
  }

  resolvePath(base: string, path: string): string {
    return resolvePath(base, path);
  }

  getAllPaths(): string[] {
    const allPaths = new Set<string>();

    // Get paths from base filesystem
    for (const p of this.baseFs.getAllPaths()) {
      allPaths.add(p);
    }

    // Add mount point directories and their parent paths
    for (const [mountPoint, filesystem] of this.mounts) {
      // Add all parent directories of the mount point
      const parts = mountPoint.split("/").filter(Boolean);
      let current = "";
      for (const part of parts) {
        current = `${current}/${part}`;
        allPaths.add(current);
      }

      // Get paths from mounted filesystem, prefixed with mount point
      for (const p of filesystem.getAllPaths()) {
        if (p === "/") {
          allPaths.add(mountPoint);
        } else {
          allPaths.add(`${mountPoint}${p}`);
        }
      }
    }

    return Array.from(allPaths).sort();
  }

  async chmod(path: string, mode: number): Promise<void> {
    const normalized = normalizePath(path);

    // Cannot chmod mount points directly
    const filesystem = this.mounts.get(normalized);
    if (filesystem) {
      return filesystem.chmod("/", mode);
    }

    const { fs, relativePath } = this.routePath(path);
    return fs.chmod(relativePath, mode);
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    validatePath(target, "symlink");
    validatePath(linkPath, "symlink");
    const normalized = normalizePath(linkPath);
    if (
      this.mounts.has(normalized) ||
      this.getChildMountPoints(normalized).length > 0
    ) {
      throw new Error(`EEXIST: file already exists, symlink '${linkPath}'`);
    }
    const { fs, relativePath } = this.routePath(linkPath);
    return fs.symlink(target, relativePath);
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    validatePath(existingPath, "link");
    validatePath(newPath, "link");
    const newNorm = normalizePath(newPath);
    if (
      this.mounts.has(newNorm) ||
      this.getChildMountPoints(newNorm).length > 0
    ) {
      throw new Error(`EEXIST: file already exists, link '${newPath}'`);
    }
    const existingRoute = this.routePath(existingPath);
    const newRoute = this.routePath(newPath);

    // Hard links must be within the same filesystem
    if (existingRoute.fs !== newRoute.fs) {
      throw new Error(
        `EXDEV: cross-device link not permitted, link '${existingPath}' -> '${newPath}'`,
      );
    }

    return existingRoute.fs.link(
      existingRoute.relativePath,
      newRoute.relativePath,
    );
  }

  async readlink(path: string): Promise<string> {
    const { fs, relativePath } = this.routePath(path);
    return fs.readlink(relativePath);
  }

  /**
   * Resolve all symlinks in a path to get the canonical physical path.
   * This is equivalent to POSIX realpath().
   */
  async realpath(path: string): Promise<string> {
    validatePath(path, "realpath");
    const normalized = normalizePath(path);

    // Check if this is exactly a mount point
    if (this.mounts.has(normalized)) {
      // Mount point itself - return the mount point path
      return normalized;
    }

    // Check if this is a virtual parent directory of mount points
    if (this.getChildMountPoints(normalized).length > 0) {
      try {
        return await this.baseFs.realpath(normalized);
      } catch (error) {
        rethrowFatalExecutionError(error);
        return normalized;
      }
    }

    // Route to the appropriate filesystem
    const { fs, relativePath } = this.routePath(path);

    // Get realpath from the underlying filesystem
    const resolvedRelative = await fs.realpath(relativePath);

    // Find the mount point for this path
    for (const mp of this.mounts.keys()) {
      if (normalized === mp || normalized.startsWith(`${mp}/`)) {
        // Path is within this mount - reconstruct full path
        if (resolvedRelative === "/") {
          return mp;
        }
        return `${mp}${resolvedRelative}`;
      }
    }

    // Path is in the base filesystem
    return resolvedRelative;
  }

  /**
   * Perform a cross-mount copy operation.
   *
   * A directory is copied entry by entry, and an entry that cannot be copied
   * (a symlink the destination refuses to create, a file it refuses to write)
   * does not end the walk: every other entry is still copied, and the failures
   * are thrown together once the tree is done, the way GNU cp reports each
   * entry it could not copy and exits 1 at the end. A directory that fails
   * before its children are reached is one entry whose contents are missing
   * with it, and is reported as such.
   */
  private async crossMountCopy(
    src: string,
    dest: string,
    options?: CpOptions,
  ): Promise<void> {
    const failures: CrossMountCopyFailures = { count: 0, named: [] };
    const srcStat = await this.lstat(src);
    await this.crossMountCopyEntry(src, dest, srcStat, options, failures);
    if (failures.count > 0) {
      const unnamed = failures.count - failures.named.length;
      throw new Error(
        `copied all but ${failures.count} ${failures.count === 1 ? "entry" : "entries"}: ${failures.named.join("; ")}${unnamed > 0 ? `; and ${unnamed} more` : ""}`,
      );
    }
  }

  private async crossMountCopyEntry(
    src: string,
    dest: string,
    srcStat: FsStat,
    options: CpOptions | undefined,
    failures: CrossMountCopyFailures,
  ): Promise<void> {
    if (srcStat.isFile) {
      const content = await this.readFileBuffer(src);
      await this.writeFile(dest, content);
      await this.chmod(dest, srcStat.mode);
    } else if (srcStat.isDirectory) {
      if (!options?.recursive) {
        throw new Error(`cp: ${src} is a directory (not copied)`);
      }
      await this.mkdir(dest, { recursive: true });
      const children = await this.readdir(src);
      for (const child of children) {
        const srcChild = joinPath(src, child);
        const destChild = joinPath(dest, child);
        let childStat: FsStat | undefined;
        try {
          childStat = await this.lstat(srcChild);
          await this.crossMountCopyEntry(
            srcChild,
            destChild,
            childStat,
            options,
            failures,
          );
        } catch (error) {
          // A limit, an abort, or a security violation ends the copy rather
          // than being recorded as one entry that could not be copied.
          rethrowFatalExecutionError(error);
          const message =
            error instanceof Error ? error.message : String(error);
          const entry = childStat?.isDirectory
            ? `${srcChild} and everything in it`
            : srcChild;
          failures.count++;
          if (failures.named.length < CROSS_MOUNT_COPY_FAILURES_REPORTED) {
            failures.named.push(`${entry}: ${message}`);
          }
        }
      }
    } else if (srcStat.isSymbolicLink) {
      const target = await this.readlink(src);
      await this.symlink(target, dest);
    }
  }

  /**
   * Set access and modification times of a file
   * @param path - The file path
   * @param atime - Access time
   * @param mtime - Modification time
   */
  async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
    const { fs, relativePath } = this.routePath(path);
    return fs.utimes(relativePath, atime, mtime);
  }
}
