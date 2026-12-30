import type {
  BufferEncoding,
  FileContent,
  ReadFileOptions,
  WriteFileOptions,
} from "just-bash";
import { normalizePath } from "just-bash";

export {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  isFatalExecutionError,
  isSameOrDescendantPath,
  joinPath,
  MAX_SYMLINK_DEPTH,
  normalizePath,
  resolvePath,
  rethrowFatalExecutionError,
  validatePath,
} from "just-bash";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Extract the final basename segment of a normalized virtual path. */
export function basename(normalizedPath: string): string {
  if (normalizedPath === "/") return "";
  const idx = normalizedPath.lastIndexOf("/");
  return normalizedPath.slice(idx + 1);
}

/**
 * Split a virtual path into segments while preserving `..` (never lexically
 * collapsing `..` ahead of symlinks) and recording trailing-slash / `/.` semantics.
 */
export function splitRawPathSegments(path: string): {
  segments: string[];
  trailingSlash: boolean;
} {
  const normalizedInput = path.startsWith("/") ? path : `/${path}`;
  const rawParts = normalizedInput.split("/").filter((part) => part.length > 0);
  const trailingDot =
    rawParts.length > 0 && rawParts[rawParts.length - 1] === ".";
  const trailingSlash = (path.length > 1 && path.endsWith("/")) || trailingDot;
  const segments = rawParts.filter((part) => part !== ".");
  return { segments, trailingSlash };
}

/**
 * Compute a relative virtual path from `fromDir` to `toPath`, staying strictly
 * inside the virtual namespace (never disclosing any drive root prefix).
 */
export function relativeVirtualPath(fromDir: string, toPath: string): string {
  const fromParts = normalizePath(fromDir).split("/").filter(Boolean);
  const toParts = normalizePath(toPath).split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const up = new Array<string>(fromParts.length - common).fill("..");
  const down = toParts.slice(common);
  const rel = [...up, ...down].join("/");
  return rel.length > 0 ? rel : ".";
}

/**
 * Mask permission bits to `0..0o777` so `@vercel/drives`'s `formatMode()`
 * never throws `RangeError` on file-type or special bits (e.g. `0o100644` or `0o4755`).
 */
export function normalizePermissionMode(
  mode: number,
  fallback: number,
): number {
  if (!Number.isInteger(mode) || mode < 0) {
    return fallback & 0o777;
  }
  return mode & 0o777;
}

/** Code-unit ascending order matching POSIX/InMemoryFs/OverlayFs sorting. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Convert FileContent to Uint8Array using the requested encoding. */
export function toBuffer(
  content: FileContent,
  encoding?: BufferEncoding,
): Uint8Array {
  if (content instanceof Uint8Array) {
    return content;
  }

  if (encoding === "base64") {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(content, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const cleaned = content.replace(/[^A-Za-z0-9+/=]/g, "");
    return Uint8Array.from(atob(cleaned), (c) => c.charCodeAt(0));
  }
  if (encoding === "hex") {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(content, "hex");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const maxLen = Math.floor(content.length / 2);
    const bytes = new Uint8Array(maxLen);
    let written = 0;
    for (let i = 0; i + 1 < content.length; i += 2) {
      const pair = content.slice(i, i + 2);
      if (!/^[0-9a-fA-F]{2}$/.test(pair)) {
        break;
      }
      bytes[written++] = Number.parseInt(pair, 16);
    }
    return written === maxLen ? bytes : bytes.subarray(0, written);
  }
  if (encoding === "binary" || encoding === "latin1") {
    const result = new Uint8Array(content.length);
    for (let i = 0; i < content.length; i++) {
      result[i] = content.charCodeAt(i) & 0xff;
    }
    return result;
  }
  return textEncoder.encode(content);
}

/** Convert Uint8Array to string using the requested encoding. */
export function fromBuffer(
  buffer: Uint8Array,
  encoding?: BufferEncoding | null,
): string {
  if (encoding === "base64") {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(buffer).toString("base64");
    }
    const chunkSize = 8192;
    let binary = "";
    for (let i = 0; i < buffer.length; i += chunkSize) {
      const chunk = buffer.subarray(i, i + chunkSize);
      binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
  }
  if (encoding === "hex") {
    return Array.from(buffer)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  if (encoding === "binary" || encoding === "latin1") {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(buffer).toString(encoding);
    }
    const chunkSize = 8192;
    if (buffer.length <= chunkSize) {
      return String.fromCharCode(...buffer);
    }
    let result = "";
    for (let i = 0; i < buffer.length; i += chunkSize) {
      const chunk = buffer.subarray(i, i + chunkSize);
      result += String.fromCharCode(...chunk);
    }
    return result;
  }
  return textDecoder.decode(buffer);
}

/** Extract encoding option from either a string or options object. */
export function getEncoding(
  options?: ReadFileOptions | WriteFileOptions | BufferEncoding | string | null,
): BufferEncoding | undefined {
  if (options === null || options === undefined) {
    return undefined;
  }
  if (typeof options === "string") {
    return options as BufferEncoding;
  }
  return options.encoding ?? undefined;
}

export interface CombinedAbortSignal {
  signal: AbortSignal | undefined;
  cleanup(): void;
}

/**
 * Compose abort signals portably without relying on `AbortSignal.any()`.
 * All listeners are removable via `cleanup()` in a `finally` block.
 */
export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): CombinedAbortSignal {
  const uniqueSignals = [
    ...new Set(
      signals.filter((signal): signal is AbortSignal => signal !== undefined),
    ),
  ];
  if (uniqueSignals.length === 0) {
    return { signal: undefined, cleanup() {} };
  }
  if (uniqueSignals.length === 1) {
    return { signal: uniqueSignals[0], cleanup() {} };
  }

  const controller = new AbortController();
  for (const signal of uniqueSignals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return { signal: controller.signal, cleanup() {} };
    }
  }

  const listeners: Array<readonly [AbortSignal, () => void]> = [];
  for (const signal of uniqueSignals) {
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    listeners.push([signal, onAbort]);
  }

  return {
    signal: controller.signal,
    cleanup() {
      for (const [signal, listener] of listeners) {
        signal.removeEventListener("abort", listener);
      }
    },
  };
}
