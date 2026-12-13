/**
 * Format-related jq builtins (@ prefixed)
 *
 * Handles encoding/formatting functions like @base64, @uri, @csv, @json, etc.
 */

import { BoundedStringBuilder } from "../../../bounded-builder.js";
import { utf8ByteLength } from "../../../encoding.js";
import { ExecutionLimitError } from "../../../interpreter/errors.js";
import { coerceStringBounded, formatJsonValue } from "../json-output.js";
import type { QueryValue } from "../value-operations.js";
import { getValueDepth } from "../value-operations.js";

// Default max depth for nested structures
const DEFAULT_MAX_JQ_DEPTH = 2000;
const DEFAULT_MAX_STRING_BYTES = 10 * 1024 * 1024;

function createFormatBuilder(maxBytes: number): BoundedStringBuilder {
  return new BoundedStringBuilder(
    maxBytes,
    "query format output",
    () =>
      new ExecutionLimitError(
        `query string size limit exceeded (${maxBytes} bytes)`,
        "string_length",
      ),
  );
}

function assertFormatBytes(bytes: number, maxBytes: number): void {
  if (bytes > maxBytes) {
    throw new ExecutionLimitError(
      `query string size limit exceeded (${maxBytes} bytes)`,
      "string_length",
    );
  }
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    let chunk = "";
    for (let i = offset; i < end; i++) {
      chunk += String.fromCharCode(bytes[i]);
    }
    chunks.push(chunk);
  }
  return chunks.join("");
}

function binaryStringToBytes(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Handle format builtins (those starting with @).
 * Returns null if the builtin name is not a format builtin handled here.
 */
export function evalFormatBuiltin(
  value: QueryValue,
  name: string,
  maxDepth?: number,
  maxBytes?: number,
): QueryValue[] | null {
  const effectiveMaxBytes = maxBytes ?? DEFAULT_MAX_STRING_BYTES;
  switch (name) {
    case "@base64":
      if (typeof value === "string") {
        const encodedLen = Math.ceil(utf8ByteLength(value) / 3) * 4;
        assertFormatBytes(encodedLen, effectiveMaxBytes);
        // Use Buffer for Node.js, btoa for browser
        if (typeof Buffer !== "undefined") {
          return [Buffer.from(value, "utf-8").toString("base64")];
        }
        const bytes = new TextEncoder().encode(value);
        return [btoa(bytesToBinaryString(bytes))];
      }
      return [null];

    case "@base64d":
      if (typeof value === "string") {
        // Use Buffer for Node.js, atob for browser
        let decoded: string;
        if (typeof Buffer !== "undefined") {
          decoded = Buffer.from(value, "base64").toString("utf-8");
        } else {
          const bytes = binaryStringToBytes(atob(value));
          decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        }
        assertFormatBytes(utf8ByteLength(decoded), effectiveMaxBytes);
        return [decoded];
      }
      return [null];

    case "@uri":
      if (typeof value === "string") {
        const out = createFormatBuilder(effectiveMaxBytes);
        // Chunk encoding so huge strings fail before allocating 3x-9x output
        const chunkSize = 4096;
        for (let i = 0; i < value.length; ) {
          let end = Math.min(i + chunkSize, value.length);
          // Avoid splitting a surrogate pair across chunks
          if (
            end < value.length &&
            value.charCodeAt(end - 1) >= 0xd800 &&
            value.charCodeAt(end - 1) <= 0xdbff
          ) {
            end++;
          }
          // encodeURIComponent doesn't encode !'()*~ but jq encodes !'()*
          const encoded = encodeURIComponent(value.slice(i, end))
            .replace(/!/g, "%21")
            .replace(/'/g, "%27")
            .replace(/\(/g, "%28")
            .replace(/\)/g, "%29")
            .replace(/\*/g, "%2A");
          out.append(encoded);
          i = end;
        }
        return [out.build()];
      }
      return [null];

    case "@urid":
      if (typeof value === "string") {
        const decoded = decodeURIComponent(value);
        assertFormatBytes(utf8ByteLength(decoded), effectiveMaxBytes);
        return [decoded];
      }
      return [null];

    case "@csv": {
      if (!Array.isArray(value)) return [null];
      const out = createFormatBuilder(effectiveMaxBytes);
      for (let i = 0; i < value.length; i++) {
        if (i > 0) out.append(",");
        const v = value[i];
        if (v === null) continue;
        if (typeof v === "boolean") {
          out.append(v ? "true" : "false");
          continue;
        }
        if (typeof v === "number") {
          out.append(String(v));
          continue;
        }
        // Only quote strings that contain special characters (comma, quote, newline)
        const s = coerceStringBounded(v, out.remainingBytes);
        if (
          s.includes(",") ||
          s.includes('"') ||
          s.includes("\n") ||
          s.includes("\r")
        ) {
          out.append('"');
          let start = 0;
          for (let j = 0; j < s.length; j++) {
            if (s[j] === '"') {
              if (j > start) out.append(s.slice(start, j));
              out.append('""');
              start = j + 1;
            }
          }
          if (start < s.length) out.append(s.slice(start));
          out.append('"');
        } else {
          out.append(s);
        }
      }
      return [out.build()];
    }

    case "@tsv": {
      if (!Array.isArray(value)) return [null];
      const out = createFormatBuilder(effectiveMaxBytes);
      for (let i = 0; i < value.length; i++) {
        if (i > 0) out.append("\t");
        const s = coerceStringBounded(value[i] ?? "", out.remainingBytes);
        let start = 0;
        for (let j = 0; j < s.length; j++) {
          const ch = s[j];
          if (ch === "\t" || ch === "\n") {
            if (j > start) out.append(s.slice(start, j));
            out.append(ch === "\t" ? "\\t" : "\\n");
            start = j + 1;
          }
        }
        if (start < s.length) out.append(s.slice(start));
      }
      return [out.build()];
    }

    case "@json": {
      // Check depth and serialize via bounded JSON formatter to prevent
      // stack overflow and exponential DAG serialization bombs.
      const effectiveMaxDepth = maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      if (getValueDepth(value, effectiveMaxDepth + 1) > effectiveMaxDepth) {
        return [null];
      }
      return [
        formatJsonValue(value, effectiveMaxBytes, {
          compact: true,
          limitKind: "string_length",
        }),
      ];
    }

    case "@html":
      if (typeof value === "string") {
        const out = createFormatBuilder(effectiveMaxBytes);
        let start = 0;
        for (let i = 0; i < value.length; i++) {
          let esc = "";
          const ch = value[i];
          if (ch === "&") esc = "&amp;";
          else if (ch === "<") esc = "&lt;";
          else if (ch === ">") esc = "&gt;";
          else if (ch === "'") esc = "&apos;";
          else if (ch === '"') esc = "&quot;";
          if (esc) {
            if (i > start) out.append(value.slice(start, i));
            out.append(esc);
            start = i + 1;
          }
        }
        if (start < value.length) out.append(value.slice(start));
        return [out.build()];
      }
      return [null];

    case "@sh":
      if (typeof value === "string") {
        // Shell escape: wrap in single quotes, escape any single quotes
        const out = createFormatBuilder(effectiveMaxBytes);
        out.append("'");
        let start = 0;
        for (let i = 0; i < value.length; i++) {
          if (value[i] === "'") {
            if (i > start) out.append(value.slice(start, i));
            out.append("'\\''");
            start = i + 1;
          }
        }
        if (start < value.length) out.append(value.slice(start));
        out.append("'");
        return [out.build()];
      }
      return [null];

    case "@text": {
      if (typeof value === "string") {
        assertFormatBytes(utf8ByteLength(value), effectiveMaxBytes);
        return [value];
      }
      if (value === null || value === undefined) return [""];
      const text = coerceStringBounded(value, effectiveMaxBytes);
      assertFormatBytes(utf8ByteLength(text), effectiveMaxBytes);
      return [text];
    }

    default:
      return null;
  }
}
