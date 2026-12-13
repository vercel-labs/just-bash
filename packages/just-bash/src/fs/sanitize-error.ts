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

const hostRootProviders: WeakMap<object, () => readonly string[]> =
  new WeakMap();
const activeHostRootTraversals: Set<object> = new Set();

function isPathStopChar(code: number): boolean {
  // Whitespace (including ASCII controls <= 0x20) or path delimiters: ' " , ) } ] :
  return (
    code <= 0x20 ||
    code === 0x27 ||
    code === 0x22 ||
    code === 0x2c ||
    code === 0x29 ||
    code === 0x7d ||
    code === 0x5d ||
    code === 0x3a
  );
}

function redactHostRoot(input: string, root: string): string {
  let pos = input.indexOf(root);
  if (pos === -1) return input;
  let out = "";
  let last = 0;
  while (pos !== -1) {
    const afterRoot = pos + root.length;
    const nextCode =
      afterRoot < input.length ? input.charCodeAt(afterRoot) : -1;
    if (
      nextCode === -1 ||
      nextCode === 0x2f ||
      nextCode === 0x5c ||
      isPathStopChar(nextCode)
    ) {
      let end = afterRoot;
      if (nextCode === 0x2f || nextCode === 0x5c) {
        end++;
        while (end < input.length && !isPathStopChar(input.charCodeAt(end))) {
          end++;
        }
      }
      out += `${input.slice(last, pos)}<path>`;
      last = end;
      pos = input.indexOf(root, end);
    } else {
      pos = input.indexOf(root, pos + 1);
    }
  }
  return last === 0 ? input : out + input.slice(last);
}

function normalizeHostRoot(root: string): string {
  return root.replace(/[/\\]+$/, "");
}

/**
 * Register a callback returning real host filesystem root paths associated with
 * a filesystem instance so dispatch-boundary sanitization can scrub custom host
 * roots (e.g. `/srv/tenant-42/box` or `/tmp/host-secret-123`) without exposing
 * host paths on the public `IFileSystem` interface.
 */
export function registerHostRootProvider(
  fs: object,
  provider: () => readonly string[],
): void {
  hostRootProviders.set(fs, provider);
}

/**
 * Return deduplicated, normalized host root paths registered for `fs`, ordered
 * longest-first so more-specific roots are matched before shorter prefixes.
 * Returns `[]` for virtual/in-memory or unregistered filesystems.
 */
export function getHostRoots(fs: object | null | undefined): readonly string[] {
  if (!fs || typeof fs !== "object") {
    return [];
  }
  const provider = hostRootProviders.get(fs);
  if (!provider || activeHostRootTraversals.has(fs)) {
    return [];
  }
  activeHostRootTraversals.add(fs);
  try {
    const rawRoots = provider();
    const deduped = new Set<string>();
    for (const raw of rawRoots) {
      if (typeof raw !== "string") continue;
      const trimmed = normalizeHostRoot(raw);
      if (trimmed.length >= 2 && trimmed !== "/") {
        deduped.add(trimmed);
      }
    }
    return Array.from(deduped).sort((a, b) => b.length - a.length);
  } finally {
    activeHostRootTraversals.delete(fs);
  }
}

/**
 * Dispatch-boundary sanitizer for command stderr.
 *
 * Unlike sanitizeErrorMessage(), this preserves virtual bash paths (/tmp,
 * /home/user, /etc, /usr, /var) while scrubbing unambiguous host leaks:
 * JS stack frames, node:internal/ paths, file:// URLs, macOS/Linux/CI host
 * roots (/Users, /private, /Library, /System, /nix, /snap, /workspace,
 * /home/<non-default-user>), Windows drive paths, UNC paths, and any dynamic
 * host roots registered for the active filesystem.
 */
export function sanitizeLeakedHostDetails(
  message: string,
  hostRoots?: readonly string[],
): string {
  if (!message) {
    return message;
  }

  const hasFixedLeak = UNAMBIGUOUS_HOST_LEAK_RE.test(message);
  let matchedRoots: string[] | undefined;
  if (hostRoots && hostRoots.length > 0) {
    for (const raw of hostRoots) {
      const trimmed = normalizeHostRoot(raw);
      if (trimmed.length < 2 || trimmed === "/") continue;
      if (message.includes(trimmed)) {
        if (!matchedRoots) matchedRoots = [];
        matchedRoots.push(trimmed);
      }
      if (trimmed.includes("\\")) {
        const posixVariant = trimmed.replace(/\\/g, "/");
        if (posixVariant !== trimmed && message.includes(posixVariant)) {
          if (!matchedRoots) matchedRoots = [];
          matchedRoots.push(posixVariant);
        }
      }
    }
  }

  if (!hasFixedLeak && !matchedRoots) {
    return message;
  }

  let sanitized = message;
  if (hasFixedLeak) {
    sanitized = sanitized.replace(/\r?\n\s+at\s.*/g, "");
    sanitized = sanitized.replace(
      /\bfile:\/\/\/?(?:[A-Za-z]:)?[^\s'",)}\]:]+/gi,
      "<path>",
    );
  }

  if (matchedRoots) {
    matchedRoots.sort((a, b) => b.length - a.length);
    for (const root of matchedRoots) {
      sanitized = redactHostRoot(sanitized, root);
    }
  }

  if (hasFixedLeak) {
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
  }
  return sanitized;
}
