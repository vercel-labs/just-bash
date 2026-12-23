/**
 * File reading utilities for command implementations.
 *
 * Provides common patterns for reading from files or stdin,
 * including parallel batch reading for performance.
 */

import { type ByteString, EMPTY_BYTES, readBytesFrom } from "../encoding.js";
import { ExecutionLimitError } from "../interpreter/errors.js";
import { describeFsError } from "../interpreter/helpers/errors.js";
import type { ExecResult, RuntimeCommandContext } from "../types.js";
import { DEFAULT_BATCH_SIZE } from "./constants.js";

export interface ReadFilesOptions {
  /** Command name for error messages */
  cmdName: string;
  /** If true, "-" in file list means stdin */
  allowStdinMarker?: boolean;
  /** If true, stop on first error. If false, collect errors and continue */
  stopOnError?: boolean;
  /** Number of files to read in parallel (default: 100). Set to 1 for sequential. */
  batchSize?: number;
}

export interface FileContent {
  /** File name (or "-" for stdin, or "" if stdin with no files) */
  filename: string;
  /**
   * File content as a byte buffer (latin1-shaped). Decode with
   * `decodeBytesToUtf8` before regex/parsing/char-position math; pass through
   * `latin1FromBytes` if forwarding bytes unchanged.
   */
  content: ByteString;
}

export interface ReadFilesResult {
  /** Successfully read files */
  files: FileContent[];
  /** Error messages (e.g., "cmd: file: No such file or directory\n") */
  stderr: string;
  /** 0 if all files read successfully, 1 if any errors */
  exitCode: number;
}

/** Charge bytes read from a file to the execution-wide input budget. */
export function accountFileInput(
  ctx: RuntimeCommandContext,
  bytes: number,
  site: string,
): void {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    bytes > ctx.limits.maxInputBytes
  ) {
    throw new ExecutionLimitError(
      `${site}: input size limit exceeded (${ctx.limits.maxInputBytes} bytes)`,
      "string_length",
    );
  }
  ctx.executionScope?.consumeInput(bytes, site);
}

/**
 * Read content from files or stdin.
 *
 * If files array is empty, reads from stdin.
 * If files contains "-", reads stdin at that position.
 *
 * @example
 * const result = await readFiles(ctx, files, { cmdName: "cat" });
 * if (result.exitCode !== 0 && options.stopOnError) {
 *   return { stdout: "", stderr: result.stderr, exitCode: result.exitCode };
 * }
 * for (const { filename, content } of result.files) {
 *   // process content
 * }
 */
export async function readFiles(
  ctx: RuntimeCommandContext,
  files: string[],
  options: ReadFilesOptions,
): Promise<ReadFilesResult> {
  const {
    cmdName,
    allowStdinMarker = true,
    stopOnError = false,
    batchSize = DEFAULT_BATCH_SIZE,
  } = options;

  // No files - read from stdin
  if (files.length === 0) {
    return {
      files: [{ filename: "", content: ctx.stdin }],
      stderr: "",
      exitCode: 0,
    };
  }

  const result: FileContent[] = [];
  let stderr = "";
  let exitCode = 0;

  // Process files in parallel batches for better performance
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async (file) => {
        if (allowStdinMarker && file === "-") {
          return {
            filename: "-",
            content: ctx.stdin,
            error: null as string | null,
          };
        }
        try {
          const filePath = resolveFileOperand(ctx, file);
          // Use binary encoding to preserve all bytes (including non-UTF-8).
          // This is important for piping binary data through commands like cat.
          // Text-processing commands must explicitly call `decodeBytesToUtf8`
          // on the content before regex / parsing.
          const content = await readBytesFrom(ctx.fs, filePath);
          return { filename: file, content, error: null as string | null };
        } catch (error) {
          return {
            filename: file,
            content: EMPTY_BYTES,
            error: `${cmdName}: ${file}: ${describeFsError(error)}\n`,
          };
        }
      }),
    );

    // Process results in order
    for (const r of batchResults) {
      if (r.error) {
        stderr += r.error;
        exitCode = 1;
        if (stopOnError) {
          return { files: result, stderr, exitCode };
        }
      } else {
        result.push({ filename: r.filename, content: r.content });
      }
    }
  }

  return { files: result, stderr, exitCode };
}

/**
 * Read and concatenate all files into a single byte buffer.
 *
 * Useful for commands like sort and uniq that process all input together.
 * Callers must `decodeBytesToUtf8` (text processing) or `latin1FromBytes`
 * (byte passthrough) before using the content.
 *
 * @example
 * const result = await readAndConcat(ctx, files, { cmdName: "sort" });
 * if (!result.ok) return result.error;
 * const lines = decodeBytesToUtf8(result.content).split("\n");
 */
export async function readAndConcat(
  ctx: RuntimeCommandContext,
  files: string[],
  options: { cmdName: string; allowStdinMarker?: boolean },
): Promise<
  { ok: true; content: ByteString } | { ok: false; error: ExecResult }
> {
  const result = await readFiles(ctx, files, {
    ...options,
    stopOnError: true,
  });

  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: { stdout: "", stderr: result.stderr, exitCode: result.exitCode },
    };
  }

  // Concatenate the latin1 byte buffers — joining strings byte-wise is fine
  // since each char is one byte. Keep it branded.
  const joined = result.files
    .map((f) => f.content as unknown as string)
    .join("");
  return { ok: true, content: joined as unknown as ByteString };
}

/**
 * The absolute path of a file operand. An empty operand names no file, where
 * resolving it would give the working directory.
 */
export function resolveFileOperand(
  ctx: Pick<RuntimeCommandContext, "cwd" | "fs">,
  file: string,
): string {
  if (file === "") {
    throw new Error("ENOENT: no such file or directory, open ''");
  }
  return ctx.fs.resolvePath(ctx.cwd, file);
}
