import { packTar, type TarEntry } from "modern-tar";
import type {
  DriveFsBatchOpLike,
  DriveFsLike,
  DriveFsReaddirResultLike,
  DriveFsStatLike,
} from "./types.js";
import { rethrowFatalExecutionError } from "./utils.js";

/** Maximum file size accepted by direct `writeFile` / `batch` ops (3.5 MiB). */
export const MAX_DIRECT_WRITE_BYTES: number = 3_670_016;

/** Maximum number of operations per `drive.fs.batch()` request. */
const MAX_BATCH_OPS: number = 50;

/** Conservative raw binary byte cap per `batch()` chunk (~10 MiB raw -> ~13.3 MiB base64). */
const MAX_BATCH_RAW_BYTES: number = 10 * 1024 * 1024;

/** Conservative JSON/base64 encoded body size cap per `batch()` chunk (under 16 MiB). */
const MAX_BATCH_ENCODED_BYTES: number = 14_500_000;

/** Default memory budget for overlay + clean remote content cache (64 MiB). */
export const DEFAULT_MAX_MEMORY_BYTES: number = 64 * 1024 * 1024;

export interface PlannedRmOp {
  kind: "rm";
  virtualPath: string;
  op: { op: "rm"; path: string; recursive?: true };
  rawBytes: 0;
  encodedBytes: number;
}

export interface PlannedMkdirOp {
  kind: "mkdir";
  virtualPath: string;
  op: { op: "mkdir"; path: string; recursive: true; mode: number };
  rawBytes: 0;
  encodedBytes: number;
}

export interface PlannedWriteOp {
  kind: "writeFile";
  virtualPath: string;
  op: { op: "writeFile"; path: string; data: Uint8Array; mode: number };
  rawBytes: number;
  encodedBytes: number;
}

export interface PlannedRenameOp {
  kind: "rename";
  virtualPath: string;
  oldVirtualPath: string;
  entryType: "file" | "dir";
  op: { op: "rename"; oldPath: string; newPath: string };
  rawBytes: 0;
  encodedBytes: number;
}

export type PlannedBatchOp =
  | PlannedRmOp
  | PlannedMkdirOp
  | PlannedWriteOp
  | PlannedRenameOp;

export interface PlannedLargeFile {
  virtualPath: string;
  tarEntryName: string;
  mode: number;
  mtime: Date;
  bytes: Uint8Array;
}

export interface DriveErrorDetails {
  code?: string;
  appliedOps?: number;
  opIndex?: number;
  entriesApplied?: number;
  revision?: string | null;
}

function hasDriveFsMethods(value: unknown): value is DriveFsLike {
  if (!value || typeof value !== "object") return false;
  const obj = value as {
    stat?: unknown;
    readdir?: unknown;
    readFile?: unknown;
  };
  return (
    typeof obj.stat === "function" &&
    typeof obj.readdir === "function" &&
    typeof obj.readFile === "function"
  );
}

/**
 * Accept a `DriveFsLike` client directly or in an `{ fs }` wrapper.
 */
export function unwrapDriveFs(drive: unknown): DriveFsLike {
  if (!drive || typeof drive !== "object") {
    throw new TypeError("VercelDriveFs: drive option must be an object");
  }

  if (hasDriveFsMethods(drive)) {
    return drive;
  }

  const maybeWrapper = drive as { fs?: unknown };
  if (maybeWrapper.fs !== undefined) {
    if (hasDriveFsMethods(maybeWrapper.fs)) {
      return maybeWrapper.fs;
    }
    throw new TypeError(
      "VercelDriveFs: drive.fs must implement stat(), readdir(), and readFile()",
    );
  }

  throw new TypeError(
    "VercelDriveFs: drive must implement stat(), readdir(), and readFile()",
  );
}

/**
 * Safely inspect `code`, `appliedOps`, `opIndex`, `entriesApplied`, and `revision`
 * on an error thrown by `drive.fs`.
 */
export function getDriveErrorDetails(error: unknown): DriveErrorDetails {
  if (!error || typeof error !== "object") {
    return {
      code: undefined,
      appliedOps: undefined,
      opIndex: undefined,
      entriesApplied: undefined,
      revision: undefined,
    };
  }
  const obj = error as {
    code?: unknown;
    appliedOps?: unknown;
    opIndex?: unknown;
    entriesApplied?: unknown;
    revision?: unknown;
  };
  return {
    code: typeof obj.code === "string" ? obj.code : undefined,
    revision:
      typeof obj.revision === "string" || obj.revision === null
        ? obj.revision
        : undefined,
    appliedOps:
      typeof obj.appliedOps === "number" && Number.isFinite(obj.appliedOps)
        ? obj.appliedOps
        : undefined,
    opIndex:
      typeof obj.opIndex === "number" && Number.isFinite(obj.opIndex)
        ? obj.opIndex
        : undefined,
    entriesApplied:
      typeof obj.entriesApplied === "number" &&
      Number.isFinite(obj.entriesApplied)
        ? obj.entriesApplied
        : undefined,
  };
}

/**
 * Normalize POSIX-coded `DriveFsError` errors into `just-bash` error message conventions,
 * while preserving fatal execution errors and non-POSIX API errors verbatim.
 */
export function normalizeDriveError(
  error: unknown,
  virtualPath: string,
  operation: string,
): never {
  rethrowFatalExecutionError(error);
  const { code } = getDriveErrorDetails(error);
  switch (code) {
    case "ENOENT":
      throw new Error(
        `ENOENT: no such file or directory, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "ENOTDIR":
      throw new Error(
        `ENOTDIR: not a directory, ${operation} '${virtualPath}'`,
        {
          cause: error,
        },
      );
    case "EISDIR":
      throw new Error(
        `EISDIR: illegal operation on a directory, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "EEXIST":
      throw new Error(
        `EEXIST: file already exists, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "ENOTEMPTY":
      throw new Error(
        `ENOTEMPTY: directory not empty, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "EACCES":
      throw new Error(
        `EACCES: permission denied, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "EROFS":
      throw new Error(
        `EROFS: read-only file system, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "EFBIG":
      throw new Error(`EFBIG: file too large, ${operation} '${virtualPath}'`, {
        cause: error,
      });
    case "ENOSPC":
      throw new Error(
        `ENOSPC: no space left on device, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    case "ENOTSUP":
      throw new Error(
        `ENOTSUP: operation not supported, ${operation} '${virtualPath}'`,
        { cause: error },
      );
    default:
      throw error;
  }
}

/**
 * Collect all entries from a paginated `DriveFsReaddirResultLike`.
 * Prefers `AsyncIterable` so every page is consumed, falling back to `toArray()` or `.entries`.
 */
export async function collectReaddirEntries(
  result: DriveFsReaddirResultLike,
): Promise<DriveFsStatLike[]> {
  if (
    Symbol.asyncIterator in result &&
    typeof result[Symbol.asyncIterator] === "function"
  ) {
    const items: DriveFsStatLike[] = [];
    for await (const entry of result) {
      items.push(entry);
    }
    return items;
  }
  if (typeof result.toArray === "function") {
    return await result.toArray();
  }
  if (Array.isArray(result.entries)) {
    return Array.from(result.entries);
  }
  return [];
}

/**
 * Estimate the serialized JSON/base64 size of a batch operation.
 */
export function estimateBatchOpEncodedBytes(
  path: string,
  rawByteLength: number,
): number {
  const base64Bytes = rawByteLength > 0 ? Math.ceil(rawByteLength / 3) * 4 : 0;
  return base64Bytes + path.length + 128;
}

/**
 * Partition planned batch operations into chunks respecting both the 50-op limit
 * and conservative raw/base64 body ceilings (< 16 MiB).
 */
export function chunkBatchOps(ops: PlannedBatchOp[]): PlannedBatchOp[][] {
  const chunks: PlannedBatchOp[][] = [];
  let current: PlannedBatchOp[] = [];
  let currentRaw = 0;
  let currentEncoded = 0;

  for (const op of ops) {
    const wouldExceedCount = current.length >= MAX_BATCH_OPS;
    const wouldExceedBytes =
      current.length > 0 &&
      (currentRaw + op.rawBytes > MAX_BATCH_RAW_BYTES ||
        currentEncoded + op.encodedBytes > MAX_BATCH_ENCODED_BYTES);

    if (wouldExceedCount || wouldExceedBytes) {
      chunks.push(current);
      current = [];
      currentRaw = 0;
      currentEncoded = 0;
    }

    current.push(op);
    currentRaw += op.rawBytes;
    currentEncoded += op.encodedBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Pack files exceeding `MAX_DIRECT_WRITE_BYTES` into a tar archive for `drive.fs.import()`.
 */
export async function packLargeFilesTar(
  files: PlannedLargeFile[],
): Promise<Uint8Array> {
  const entries: TarEntry[] = files.map((file) => ({
    header: {
      name: file.tarEntryName,
      mode: file.mode & 0o777,
      uid: 0,
      gid: 0,
      size: file.bytes.byteLength,
      mtime: file.mtime,
      type: "file",
      linkname: "",
      uname: "user",
      gname: "user",
    },
    body: file.bytes,
  }));
  return await packTar(entries);
}

/**
 * Extract the raw `DriveFsBatchOpLike[]` payload for a batch chunk.
 */
export function toRawBatchOps(chunk: PlannedBatchOp[]): DriveFsBatchOpLike[] {
  return chunk.map((item) => item.op);
}
