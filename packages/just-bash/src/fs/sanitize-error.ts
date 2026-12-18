/**
 * Error message sanitization utility.
 *
 * This module has NO Node.js dependencies (no `node:fs`, etc.) so it can
 * safely be imported in browser bundles.
 */

import { utf8ByteLength } from "../encoding.js";
import type { ExecResult } from "../types.js";

function isHorizontalSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function isStackFrameAt(text: string, lineStart: number): boolean {
  let p = lineStart;
  while (p < text.length && isHorizontalSpace(text.charCodeAt(p))) {
    p++;
  }
  return (
    p > lineStart &&
    p + 2 < text.length &&
    text.charCodeAt(p) === 0x61 && // 'a'
    text.charCodeAt(p + 1) === 0x74 && // 't'
    isHorizontalSpace(text.charCodeAt(p + 2))
  );
}

/**
 * Linear-time single-pass detector for JS stack-frame lines (`\n[ \t]+at[ \t]`).
 * Never lets whitespace matching span across newlines.
 */
function hasStackFrameLine(text: string): boolean {
  let nl = text.indexOf("\n");
  while (nl !== -1) {
    if (isStackFrameAt(text, nl + 1)) {
      return true;
    }
    nl = text.indexOf("\n", nl + 1);
  }
  return false;
}

/**
 * Linear-time single-pass stripper for JS stack-frame lines (`\r?\n[ \t]+at[ \t].*`).
 */
function stripStackFrameLines(text: string): string {
  if (!hasStackFrameLine(text)) {
    return text;
  }
  let out = "";
  let last = 0;
  let nl = text.indexOf("\n");
  while (nl !== -1) {
    const lineStart = nl + 1;
    if (isStackFrameAt(text, lineStart)) {
      const dropStart =
        nl > last && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
      out += text.slice(last, dropStart);
      const nextNl = text.indexOf("\n", lineStart);
      if (nextNl === -1) {
        return out;
      }
      // Drop any trailing \r belonging to this stack frame line.
      last = nextNl;
      nl = nextNl;
    } else {
      nl = text.indexOf("\n", lineStart);
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

function sanitizeWithUnixPrefixes(
  message: string,
  includeHostRuntimePrefixes: boolean,
  includeFileUrls: boolean,
): string {
  if (!message) return message;

  // Strip stack trace lines (lines starting with horizontal whitespace + "at ")
  let sanitized = stripStackFrameLines(message);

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
// /etc, /usr, /var paths untouched). Stack-frame lines are checked separately
// by linear-time `hasStackFrameLine` to prevent newline backtracking.
const UNAMBIGUOUS_HOST_LEAK_RE =
  /node:internal\/|\bfile:\/\/\/?|\/(?:Users|private|Library|System|nix|snap|workspace)\b|\/home\/(?!user(?:[/\s'",)}\]:]|$))|\b[A-Za-z]:[/\\]|\\\\[^\s\\]+\\[^\s'",)}\]:]+/i;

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

  const hasStackFrame = hasStackFrameLine(message);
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

  if (!hasStackFrame && !hasFixedLeak && !matchedRoots) {
    return message;
  }

  let sanitized = hasStackFrame ? stripStackFrameLines(message) : message;
  if (hasFixedLeak) {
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

/**
 * Applies sanitizeLeakedHostDetails() to a command result's stderr. The result
 * is copied first and only the copy is read, so a stderr getter cannot return
 * one value to the scrubber and another to the caller. A command may already
 * have charged its stderr to the output budget; when scrubbing shortens
 * stderr, that charge is capped at the new length so the accounting never
 * claims more bytes than the result carries.
 */
export function sanitizeResultStderr<T extends ExecResult>(
  result: T,
  hostRoots?: readonly string[],
): T {
  const copy = { ...result };
  const stderr = sanitizeLeakedHostDetails(copy.stderr, hostRoots);
  if (stderr === copy.stderr) return copy;
  copy.stderr = stderr;
  const accounting = copy.internalOutputAccounting;
  if (accounting) {
    copy.internalOutputAccounting = {
      stdout: accounting.stdout,
      stderr: Math.min(accounting.stderr, utf8ByteLength(stderr)),
    };
  }
  return copy;
}
