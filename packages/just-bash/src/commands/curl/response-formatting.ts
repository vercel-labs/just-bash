/**
 * Utility functions for curl command
 */

/**
 * Format response headers for output
 */
function formatHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\r\n");
}

/**
 * Status line + headers + trailing blank line, matching `-i` / `-D` layout.
 */
export function formatHeaderBlock(
  status: number,
  statusText: string,
  headers: Record<string, string>,
): string {
  return `HTTP/1.1 ${status} ${statusText}\r\n${formatHeaders(headers)}\r\n\r\n`;
}

/**
 * Extract filename from URL for -O option
 */
export function extractFilename(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    const filename = pathname.split("/").pop();
    if (
      !filename ||
      filename === "." ||
      filename === ".." ||
      filename.includes("/") ||
      filename.includes("\\")
    ) {
      return "index.html";
    }
    return filename;
  } catch {
    return "index.html";
  }
}

/**
 * Apply write-out format string replacements in a single pass so values from
 * HTTP response headers or effective URLs cannot trigger nested placeholder
 * expansion or JavaScript replacement-string (`$'`, `$&`) amplification.
 */
export function applyWriteOut(
  format: string,
  result: {
    status: number;
    headers: Record<string, string>;
    url: string;
    bodyLength: number;
  },
): string {
  return format.replace(
    /%\{(http_code|content_type|url_effective|size_download)\}|\\n/g,
    (match, key?: string) => {
      if (match === "\\n") {
        return "\n";
      }
      switch (key) {
        case "http_code":
          return String(result.status);
        case "content_type":
          return result.headers["content-type"] || "";
        case "url_effective":
          return result.url;
        case "size_download":
          return String(result.bodyLength);
        default:
          return match;
      }
    },
  );
}
