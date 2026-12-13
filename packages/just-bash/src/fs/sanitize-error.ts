/**
 * Error message sanitization utility.
 *
 * This module has NO Node.js dependencies (no `node:fs`, etc.) so it can
 * safely be imported in browser bundles.
 */

function sanitizeWithUnixPrefixes(
  message: string,
  includeHostRuntimePrefixes: boolean,
  includeFileUrls: boolean,
): string {
  if (!message) return message;

  // Strip stack trace lines (lines starting with whitespace + "at ")
  let sanitized = message.replace(/\r?\n\s+at\s.*/g, "");

  if (includeFileUrls) {
    sanitized = sanitized.replace(
      /\bfile:\/\/\/?(?:[A-Za-z]:)?[^\s'",)}\]:]+/gi,
      "<path>",
    );
  }

  // Replace real OS paths with <path>
  sanitized = sanitized.replace(
    includeHostRuntimePrefixes
      ? /(?:\/(?:Users|home|private|var|opt|Library|System|usr|etc|tmp|nix|snap|workspace|root|srv|mnt|app))\b[^\s'",)}\]:]*/g
      : /(?:\/(?:Users|home|private|var|opt|Library|System|usr|etc|tmp|nix|snap))\b[^\s'",)}\]:]*/g,
    "<path>",
  );

  // Strip Node.js internal module paths (e.g., "node:internal/modules/cjs/loader")
  sanitized = sanitized.replace(
    /node:internal\/[^\s'",)}\]:]+/gi,
    "<internal>",
  );

  // Match Windows-style absolute paths (C:\, c:\, C:/, D:/, etc.)
  sanitized = sanitized.replace(/\b[A-Za-z]:[/\\][^\s'",)}\]:]+/g, "<path>");

  // Match UNC-style Windows network paths (\\server\share\...).
  sanitized = sanitized.replace(/\\\\[^\s\\]+\\[^\s'",)}\]:]+/g, "<path>");

  return sanitized;
}

/**
 * Sanitize an error message to strip common real OS paths and stack traces.
 *
 * Preserves virtual paths that don't match the common host prefixes used by
 * the default runtime.
 */
export function sanitizeErrorMessage(message: string): string {
  return sanitizeWithUnixPrefixes(message, false, true);
}

/**
 * Aggressive sanitizer for host-originated errors such as worker/bootstrap
 * failures. This also scrubs file:// URLs and additional runtime roots that
 * are common in hosted environments.
 */
export function sanitizeHostErrorMessage(message: string): string {
  return sanitizeWithUnixPrefixes(message, true, true);
}

// Fast zero-allocation pre-check for unambiguous host leak patterns that never
// appear in normal virtual bash stderr (preserves virtual /tmp, /home/user,
// /etc, /usr, /var paths untouched).
const UNAMBIGUOUS_HOST_LEAK_RE =
  /\r?\n\s+at\s|node:internal\/|\bfile:\/\/\/?|\/(?:Users|private|Library|System|nix|snap|workspace)\b|\/home\/(?!user(?:[/\s'",)}\]:]|$))|\b[A-Za-z]:[/\\]|\\\\[^\s\\]+\\[^\s'",)}\]:]+/i;

/**
 * Dispatch-boundary sanitizer for command stderr.
 *
 * Unlike sanitizeErrorMessage(), this preserves virtual bash paths (/tmp,
 * /home/user, /etc, /usr, /var) while scrubbing unambiguous host leaks:
 * JS stack frames, node:internal/ paths, file:// URLs, macOS/Linux/CI host
 * roots (/Users, /private, /Library, /System, /nix, /snap, /workspace,
 * /home/<non-default-user>), Windows drive paths, and UNC paths.
 */
export function sanitizeLeakedHostDetails(message: string): string {
  if (!message || !UNAMBIGUOUS_HOST_LEAK_RE.test(message)) {
    return message;
  }
  let sanitized = message.replace(/\r?\n\s+at\s.*/g, "");
  sanitized = sanitized.replace(
    /\bfile:\/\/\/?(?:[A-Za-z]:)?[^\s'",)}\]:]+/gi,
    "<path>",
  );
  sanitized = sanitized.replace(
    /(?:\/(?:Users|private|Library|System|nix|snap|workspace))\b[^\s'",)}\]:]*/g,
    "<path>",
  );
  sanitized = sanitized.replace(
    /\/home\/(?!user(?:[/\s'",)}\]:]|$))[^\s'",)}\]:]+/g,
    "<path>",
  );
  sanitized = sanitized.replace(
    /node:internal\/[^\s'",)}\]:]+/gi,
    "<internal>",
  );
  sanitized = sanitized.replace(/\b[A-Za-z]:[/\\][^\s'",)}\]:]+/g, "<path>");
  sanitized = sanitized.replace(/\\\\[^\s\\]+\\[^\s'",)}\]:]+/g, "<path>");
  return sanitized;
}
