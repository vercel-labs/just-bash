import { rethrowFatalExecutionError } from "../fatal-execution-error.js";
import type { FileContent } from "./encoding.js";
import type { BufferEncoding, IFileSystem } from "./interface.js";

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
