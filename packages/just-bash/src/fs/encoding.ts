/**
 * Shared utilities for filesystem implementations
 */

import type {
  BufferEncoding,
  ReadFileOptions,
  WriteFileOptions,
} from "./interface.js";

export type FileContent = string | Uint8Array;

// Text encoder/decoder for encoding conversions
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Helper to convert content to Uint8Array
 */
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
    // Iterate UTF-16 code units (not Unicode code points) so surrogate pairs
    // produce consistent low-byte output at every string length.
    const result = new Uint8Array(content.length);
    for (let i = 0; i < content.length; i++) {
      result[i] = content.charCodeAt(i) & 0xff;
    }
    return result;
  }
  // Default to UTF-8 for text content
  return textEncoder.encode(content);
}

/**
 * Helper to convert Uint8Array to string with encoding
 */
export function fromBuffer(
  buffer: Uint8Array,
  encoding?: BufferEncoding | null,
): string {
  if (encoding === "base64") {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(buffer).toString("base64");
    }
    // Bound argument counts because engine limits depend on available stack space.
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
    // Use Buffer if available (Node.js) - much more efficient and avoids spread operator limits
    if (typeof Buffer !== "undefined") {
      return Buffer.from(buffer).toString(encoding);
    }

    // Bound argument counts because engine limits depend on available stack space.
    const chunkSize = 8192; // 8KB chunks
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
  // Default to UTF-8 for text content
  return textDecoder.decode(buffer);
}

/**
 * Helper to get encoding from options
 */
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
