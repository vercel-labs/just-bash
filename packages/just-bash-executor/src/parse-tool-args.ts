function toNullPrototype(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(toNullPrototype);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      out[key] = toNullPrototype(entry);
    }
    return out;
  }
  return value;
}

/**
 * Parse JSON tool arguments into null-prototype objects. Empty/missing string
 * yields undefined; malformed JSON throws so callers get a clear error.
 */
export function parseToolArgs(argsJson: string): unknown {
  if (!argsJson) return undefined;
  return toNullPrototype(JSON.parse(argsJson));
}
