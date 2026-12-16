import { rethrowFatalExecutionError } from "../fatal-execution-error.js";
import type { FileContent } from "./encoding.js";
import type { BufferEncoding, IFileSystem } from "./interface.js";

export type AtomicSymlinkReplaceWriter = (
  path: string,
  content: FileContent,
  encoding?: BufferEncoding,
) => Promise<void>;

const atomicSymlinkReplaceWriters: WeakMap<object, AtomicSymlinkReplaceWriter> =
  new WeakMap();

/**
 * Register a backend-specific atomic symlink-replacing write implementation
 * (e.g. `ReadWriteFs` executing symlink check/unlink + write under a single
 * exclusive mutation lock) without extending the public `IFileSystem` interface.
 */
export function registerAtomicSymlinkReplaceWriter(
  fs: object,
  writer: AtomicSymlinkReplaceWriter,
): void {
  atomicSymlinkReplaceWriters.set(fs, writer);
}

/**
 * Preserve the internal capability when wrapping a filesystem, subject to
 * the same checks as the wrapper's other methods.
 */
export function wrapAtomicSymlinkReplaceWriter(
  fs: IFileSystem,
  wrappedFs: IFileSystem,
  wrap: (writer: AtomicSymlinkReplaceWriter) => AtomicSymlinkReplaceWriter,
): void {
  const writer = atomicSymlinkReplaceWriters.get(fs);
  if (writer) {
    registerAtomicSymlinkReplaceWriter(wrappedFs, wrap(writer));
  }
}

/**
 * Write a file while replacing any pre-existing symlink at `path` instead of
 * following it. Commands that materialize standalone output, extracted, or
 * in-place files use this helper so a pre-existing symlink at the destination
 * cannot redirect the write onto an unrelated target file.
 */
export async function writeFileReplacingSymlink(
  fs: IFileSystem,
  path: string,
  content: FileContent,
  encoding?: BufferEncoding,
): Promise<void> {
  const atomicWriter = atomicSymlinkReplaceWriters.get(fs);
  if (atomicWriter) {
    await atomicWriter(path, content, encoding);
    return;
  }

  try {
    const existing = await fs.lstat(path);
    if (existing.isSymbolicLink) {
      await fs.rm(path);
    }
  } catch (error) {
    rethrowFatalExecutionError(error);
    // Missing paths (ENOENT) and policy errors on lstat/rm are left to writeFile.
  }
  await fs.writeFile(path, content, encoding);
}
