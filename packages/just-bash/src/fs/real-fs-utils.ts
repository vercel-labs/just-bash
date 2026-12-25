/**
 * Shared utilities for real-filesystem-backed IFileSystem implementations
 * (OverlayFs and ReadWriteFs).
 *
 * Security-critical path validation logic lives here so both implementations
 * stay consistent.
 *
 * Pure path utilities (normalizePath, validatePath, dirname, resolvePath, etc.)
 * live in path-utils.ts (no node:fs dependency, browser-safe) and are
 * re-exported here for convenience.
 */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { rethrowFatalExecutionError } from "../fatal-execution-error.js";
import { sanitizeErrorMessage } from "./sanitize-error.js";

// Re-export path utilities used by callers that import from real-fs-utils.
export {
  isSameOrDescendantPath,
  normalizePath,
  validatePath,
} from "./path-utils.js";

/**
 * Check whether `resolved` is equal to, or a child of, `canonicalRoot`.
 * Uses a boundary-safe prefix check (appends `/`) so that `/data` does not
 * match `/datastore`.
 */
export function isPathWithinRoot(
  resolved: string,
  canonicalRoot: string,
): boolean {
  const pathApi = /^[A-Za-z]:[\\/]/.test(canonicalRoot)
    ? nodePath.win32
    : nodePath.posix;
  const relative = pathApi.relative(canonicalRoot, resolved);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${pathApi.sep}`) &&
      !pathApi.isAbsolute(relative))
  );
}

const MAX_SYMLINK_RESOLUTIONS = 40;
const MAX_PATH_RESOLUTION_STEPS = 4096;

/**
 * Use OS-native realpath(3) rather than Node's pure-JS `fs.realpathSync`,
 * which lexically collapses `symlink/..` segments before resolving symlinks
 * and can disagree with the kernel's path resolution on chained symlinks.
 */
export function nativeRealpathSync(filePath: string): string {
  return (fs.realpathSync.native ?? fs.realpathSync)(filePath);
}

/**
 * Canonicalize the deepest existing ancestor of `filePath` with OS-native
 * realpath and re-append any non-existent trailing segments. Only called on
 * `current` inside `resolvePathComponentsWithinRoot`, where all `..` segments
 * and existing symlinks have already been resolved.
 */
function canonicalizeExistingPrefix(filePath: string): string | null {
  const tail: string[] = [];
  let probe = filePath;
  while (true) {
    try {
      let canonical = nativeRealpathSync(probe);
      for (let i = tail.length - 1; i >= 0; i--) {
        canonical = nodePath.join(canonical, tail[i]);
      }
      return canonical;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return null;
      }
      const parent = nodePath.dirname(probe);
      if (parent === probe) {
        return null;
      }
      tail.push(nodePath.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Resolve a path component-by-component without lexically collapsing
 * `symlink/..` segments, enforcing bounded symlink/step counts and root
 * containment. Supports optional `mapLookupPath` so callers (such as pre-rename
 * `mv` validation) can evaluate a projected directory tree against its current
 * on-disk location.
 */
export function resolvePathComponentsWithinRoot(
  realPath: string,
  canonicalRoot: string,
  mapLookupPath?: (projectedPath: string) => string | null,
): string | null {
  if (!realPath) return null;
  const absolutePath = nodePath.isAbsolute(realPath)
    ? realPath
    : nodePath.resolve(realPath);
  const fsRoot = nodePath.parse(absolutePath).root;
  if (!fsRoot) return null;

  const sepRe = nodePath.sep === "\\" ? /[/\\]+/ : /\/+/;
  const stack: string[] = [];
  const pushParts = (p: string, rootLen: number): void => {
    if (
      p.length > rootLen &&
      (p.endsWith("/") || (nodePath.sep === "\\" && p.endsWith("\\")))
    ) {
      stack.push(".");
    }
    const parts = p.slice(rootLen).split(sepRe).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      stack.push(parts[i]);
    }
  };
  pushParts(absolutePath, fsRoot.length);

  let current = fsRoot;
  let currentIsNonDir = false;
  let missingDepth = 0;
  let symlinkCount = 0;
  let steps = 0;

  const canonicalizeUnmappedCurrent = (): boolean => {
    const currentLookup = mapLookupPath ? mapLookupPath(current) : current;
    if (currentLookup !== current) return true;
    const canonicalCurrent = canonicalizeExistingPrefix(current);
    if (canonicalCurrent === null) return false;
    current = canonicalCurrent;
    return true;
  };

  const advanceMissing = (seg: string): boolean => {
    if (missingDepth === 0 && !canonicalizeUnmappedCurrent()) {
      return false;
    }
    current = nodePath.join(current, seg);
    missingDepth++;
    return true;
  };

  while (stack.length > 0) {
    if (++steps > MAX_PATH_RESOLUTION_STEPS) {
      return null;
    }
    const seg = stack.pop();
    if (!seg) {
      continue;
    }
    // Traversing past a regular file or other non-directory (including `.` or `..`)
    // fails with ENOTDIR on the OS; fail closed here so preflight matches realpath.
    if (currentIsNonDir) {
      return null;
    }
    if (seg === ".") {
      continue;
    }
    if (seg === "..") {
      // On POSIX, traversing `..` out of a non-existent directory fails with
      // ENOENT rather than lexically collapsing to the parent. Fail closed so
      // broken symlinks such as `missing/../target` cannot resolve to `target`.
      if (missingDepth > 0) {
        return null;
      }
      current = nodePath.dirname(current);
      continue;
    }
    const next = nodePath.join(current, seg);
    const lookupPath = mapLookupPath ? mapLookupPath(next) : next;
    if (missingDepth > 0 && (!mapLookupPath || lookupPath === next)) {
      current = next;
      missingDepth++;
      continue;
    }
    if (lookupPath === null) {
      if (!advanceMissing(seg)) return null;
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(lookupPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        if (!advanceMissing(seg)) return null;
        continue;
      }
      return null;
    }
    missingDepth = 0;

    if (stat.isSymbolicLink()) {
      if (++symlinkCount > MAX_SYMLINK_RESOLUTIONS) {
        return null;
      }
      let target: string;
      try {
        target = fs.readlinkSync(lookupPath);
      } catch {
        return null;
      }
      if (nodePath.isAbsolute(target)) {
        const targetRoot = nodePath.parse(target).root;
        if (!targetRoot) return null;
        current = targetRoot;
        currentIsNonDir = false;
        missingDepth = 0;
        pushParts(target, targetRoot.length);
      } else {
        pushParts(target, 0);
      }
      continue;
    }

    current = next;
    currentIsNonDir = !stat.isDirectory();
  }

  if (missingDepth === 0 && !canonicalizeUnmappedCurrent()) {
    return null;
  }

  return isPathWithinRoot(current, canonicalRoot) ? current : null;
}

/** Errno codes ReadWriteFs reports for a path it cannot resolve, with their messages. */
export const UNRESOLVABLE_PATH_ERRORS = {
  ENOTDIR: "not a directory",
  EACCES: "permission denied",
  ELOOP: "too many symbolic links encountered",
} as const;

export type UnresolvablePathCode = keyof typeof UNRESOLVABLE_PATH_ERRORS;

/**
 * Explain why `realPath` could not be resolved, for a path that
 * `resolveCanonicalPath` rejected. Returns `ENOTDIR`, `EACCES` or `ELOOP` when
 * the OS refused the lookup and the failure can be shown without revealing
 * anything outside the sandbox: the requested path is inside `root`, and every
 * component up to the failure is a plain entry or (when `allowSymlinks`) a
 * symlink that stays inside `canonicalRoot`. Returns `null` otherwise, and the
 * caller keeps its fail-closed "resolves outside sandbox" error.
 */
export function classifyUnresolvablePath(
  realPath: string,
  root: string,
  canonicalRoot: string,
  allowSymlinks: boolean,
): UnresolvablePathCode | null {
  let code: unknown;
  try {
    nativeRealpathSync(realPath);
    return null; // resolves fine: it really does escape the root
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code;
  }
  if (code !== "ENOTDIR" && code !== "EACCES" && code !== "ELOOP") return null;

  const resolved = nodePath.resolve(realPath);
  if (!isPathWithinRoot(resolved, root)) return null;
  const sepRe = nodePath.sep === "\\" ? /[/\\]+/ : /\/+/;
  const pending = resolved
    .slice(root.length)
    .split(sepRe)
    .filter(Boolean)
    .reverse();
  let current = canonicalRoot;
  let currentIsNonDir = false;
  let hops = 0;
  while (pending.length > 0) {
    const segment = pending.pop() as string;
    // Like the kernel, nothing (not even "..") can follow a non-directory.
    if (currentIsNonDir) return code === "ENOTDIR" ? code : null;
    if (segment === ".") continue;
    if (segment === "..") {
      // `current` has no symlinks left in it, so its parent is its dirname.
      if (current === canonicalRoot) return null;
      current = nodePath.dirname(current);
      continue;
    }
    const next = nodePath.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== code) return null;
      // Recheck that no directory on the way was swapped for a symlink.
      try {
        return nativeRealpathSync(current) === current ? code : null;
      } catch {
        return null;
      }
    }
    if (!stat.isSymbolicLink()) {
      current = next;
      currentIsNonDir = !stat.isDirectory();
      continue;
    }
    if (!allowSymlinks) return null;
    if (++hops > MAX_SYMLINK_RESOLUTIONS) {
      return code === "ELOOP" ? "ELOOP" : null;
    }
    let target: string;
    try {
      target = fs.readlinkSync(next);
    } catch {
      return null;
    }
    // Follow the target one component at a time. Normalizing it first would
    // drop a ".." together with the symlink before it.
    if (nodePath.isAbsolute(target)) {
      // Compare as written: a normalizing check would hide a ".." in the target.
      if (!target.startsWith(canonicalRoot + nodePath.sep)) return null;
      target = target.slice(canonicalRoot.length);
      current = canonicalRoot;
    }
    pending.push(...target.split(sepRe).filter(Boolean).reverse());
  }
  return null;
}

/**
 * Validate that a real filesystem path stays within the sandbox root after
 * resolving all OS-level symlinks (including in parent components).
 *
 * Uses OS-native `realpathSync.native` with component-by-component fallback on
 * `ENOENT`. Returns `false` for any path that escapes the sandbox (fail-closed
 * on unexpected errors or symlink cycles).
 */
export function validateRealPath(
  realPath: string,
  canonicalRoot: string,
): boolean {
  return resolveCanonicalPath(realPath, canonicalRoot) !== null;
}

/**
 * Resolve a real filesystem path to its canonical form and verify it stays
 * within the sandbox root.  Returns the canonical path on success, or `null`
 * if the path escapes the root (fail-closed on unexpected errors).
 *
 * Unlike `validateRealPath` (which returns a boolean), this function returns
 * the canonical path so callers can use it for subsequent I/O, closing the
 * TOCTOU gap where the original (unresolved) path could be swapped between
 * validation and use.
 */
export function resolveCanonicalPath(
  realPath: string,
  canonicalRoot: string,
): string | null {
  try {
    const resolved = nativeRealpathSync(realPath);
    return isPathWithinRoot(resolved, canonicalRoot) ? resolved : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return resolvePathComponentsWithinRoot(realPath, canonicalRoot);
    }
    return null;
  }
}

/**
 * Resolve a real filesystem path to its canonical form, verify it stays
 * within the sandbox root, AND reject the path if any symlinks were
 * traversed.
 *
 * Detection: compare the relative path from `root` (unresolved) with the
 * relative path from `canonicalRoot` (resolved).  A mismatch means a
 * symlink was followed somewhere in the path (or case-only difference on
 * macOS/Windows, which is verified by checking each existing component with
 * `lstatSync` to ensure none is a symlink).
 */
export function resolveCanonicalPathNoSymlinks(
  realPath: string,
  root: string,
  canonicalRoot: string,
): string | null {
  const canonical = resolveCanonicalPath(realPath, canonicalRoot);
  if (canonical === null) return null;

  const resolvedReal = nodePath.resolve(realPath);
  const relFromRoot = resolvedReal.slice(root.length);
  const relFromCanonical = canonical.slice(canonicalRoot.length);

  if (relFromRoot !== relFromCanonical) {
    const isCaseInsensitivePlatform =
      process.platform === "darwin" || process.platform === "win32";
    if (
      !isCaseInsensitivePlatform ||
      relFromRoot.normalize("NFC").toLowerCase() !==
        relFromCanonical.normalize("NFC").toLowerCase()
    ) {
      return null; // symlink was traversed
    }
    // Verify no component along the relative path is a symlink (so a
    // case-differing symlink like `foo -> FOO` is still rejected).
    const sepRe = nodePath.sep === "\\" ? /[/\\]+/ : /\/+/;
    const parts = relFromRoot.split(sepRe).filter(Boolean);
    let walk = canonicalRoot;
    for (const part of parts) {
      walk = nodePath.join(walk, part);
      try {
        if (fs.lstatSync(walk).isSymbolicLink()) {
          return null;
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        return null;
      }
    }
  }

  // Defense-in-depth: detect broken symlinks at the leaf component.
  // resolveCanonicalPath's ENOENT fallback resolves dangling symlinks; if a
  // dangling symlink's target happens to share the same path spelling, an
  // explicit lstatSync still rejects it.
  try {
    const stat = fs.lstatSync(resolvedReal);
    if (stat.isSymbolicLink()) {
      return null; // broken symlink at the leaf
    }
  } catch {
    // ENOENT: path truly doesn't exist (not a symlink entry) — safe,
    // any subsequent write creates a new file within the sandbox.
  }

  return canonical;
}

/**
 * Validate that a root directory exists and is actually a directory.
 * Throws with a descriptive message including `fsName` (e.g. "OverlayFs",
 * "ReadWriteFs") on failure.  Does NOT include the real root path in the
 * error message to prevent information leakage.
 */
export function validateRootDirectory(root: string, fsName: string): void {
  if (!fs.existsSync(root)) {
    throw new Error(`${fsName} root does not exist`);
  }
  const stat = fs.statSync(root);
  if (!stat.isDirectory()) {
    throw new Error(`${fsName} root is not a directory`);
  }
}

// Re-export sanitizeErrorMessage from its own module (no node:fs dependency)
// so existing callers that import from real-fs-utils.ts continue to work.
export { sanitizeErrorMessage } from "./sanitize-error.js";

/**
 * Sanitize a raw OS symlink target so it does not leak real filesystem paths
 * outside the sandbox.
 *
 * - Relative targets are returned as-is (they don't leak real paths).
 * - Absolute targets that resolve within the canonical root are converted to
 *   a path relative to the root (the caller decides how to present it).
 * - Absolute targets outside the root are reduced to `basename` only.
 *
 * Returns `{ withinRoot: true, relativePath }` when the target is inside the
 * sandbox, or `{ withinRoot: false, safeName }` when it is outside.
 */
export function sanitizeSymlinkTarget(
  rawTarget: string,
  canonicalRoot: string,
):
  | { withinRoot: true; relativePath: string }
  | { withinRoot: false; safeName: string } {
  if (!nodePath.isAbsolute(rawTarget)) {
    // Relative targets don't leak real paths; treat as within-root
    return { withinRoot: true, relativePath: rawTarget };
  }

  // Absolute target: resolve and check if it's within root
  let resolved: string;
  try {
    resolved = nativeRealpathSync(rawTarget);
  } catch {
    resolved = nodePath.resolve(rawTarget);
  }

  if (isPathWithinRoot(resolved, canonicalRoot)) {
    const relativePath =
      resolved.slice(canonicalRoot.length).replace(/\\/g, "/") || "/";
    return { withinRoot: true, relativePath };
  }

  // Outside root - return just the basename to avoid leaking real paths
  return { withinRoot: false, safeName: nodePath.basename(rawTarget) };
}

/**
 * Sanitize an error thrown during real-FS operations to prevent leaking
 * real OS paths.  Node.js ErrnoException objects contain a `.path` property
 * with the real filesystem path — this must never reach the sandbox user.
 *
 * Errors whose `.path` is `undefined` are our own errors (constructed with
 * `new Error(...)`) rather than Node.js ErrnoExceptions.  If their message
 * contains one of `passthroughPatterns`, they are rethrown as-is (they
 * already contain safe virtual paths).  All other errors are replaced with
 * a generic `"CODE: operation 'virtualPath'"` message.
 */
export function sanitizeFsError(
  e: unknown,
  virtualPath: string,
  operation: string,
  passthroughPatterns: readonly string[],
): never {
  rethrowFatalExecutionError(e);
  // Only pass through plain Error instances constructed by our own FS gates
  // (never Node.js ErrnoExceptions, Error subclasses such as TypeError, or
  // non-Error values), and sanitize any real OS paths defensively.
  if (e instanceof Error) {
    const err = e as NodeJS.ErrnoException;
    if (
      Object.getPrototypeOf(e) === Error.prototype &&
      err.path === undefined &&
      err.code === undefined
    ) {
      for (const pat of passthroughPatterns) {
        if (err.message.includes(pat)) {
          const sanitized = sanitizeErrorMessage(err.message);
          if (sanitized !== err.message) {
            throw new Error(sanitized);
          }
          throw e;
        }
      }
    }
    const code = typeof err.code === "string" && err.code ? err.code : "EIO";
    throw new Error(`${code}: ${operation} '${virtualPath}'`);
  }
  const rawCode =
    typeof e === "object" && e !== null && "code" in e
      ? (e as { code?: unknown }).code
      : undefined;
  const code = typeof rawCode === "string" && rawCode ? rawCode : "EIO";
  throw new Error(`${code}: ${operation} '${virtualPath}'`);
}
