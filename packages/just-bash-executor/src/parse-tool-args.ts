const DEFAULT_MAX_JSON_DEPTH = 200;
const DEFAULT_MAX_JSON_ELEMENTS = 100_000;

function toNullPrototype(
  root: unknown,
  maxDepth = DEFAULT_MAX_JSON_DEPTH,
  maxElements = DEFAULT_MAX_JSON_ELEMENTS,
): unknown {
  if (root === null || typeof root !== "object") {
    return root;
  }

  let elements = 0;
  const assertElement = (): void => {
    if (++elements > maxElements) {
      throw new RangeError(`JSON element limit exceeded (${maxElements})`);
    }
  };

  const makeTarget = (
    source: object,
    depth: number,
    pending: Array<{
      source: object;
      target: unknown[] | Record<string, unknown>;
      depth: number;
    }>,
  ): unknown[] | Record<string, unknown> => {
    if (depth > maxDepth) {
      throw new RangeError(`JSON nesting depth limit exceeded (${maxDepth})`);
    }
    const target: unknown[] | Record<string, unknown> = Array.isArray(source)
      ? []
      : (Object.create(null) as Record<string, unknown>);
    pending.push({ source, target, depth });
    return target;
  };

  const pending: Array<{
    source: object;
    target: unknown[] | Record<string, unknown>;
    depth: number;
  }> = [];
  const result = makeTarget(root, 0, pending);

  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) break;
    const { source, target, depth } = frame;
    if (Array.isArray(source) && Array.isArray(target)) {
      target.length = source.length;
      for (let i = 0; i < source.length; i++) {
        assertElement();
        const entry = source[i];
        target[i] =
          entry !== null && typeof entry === "object"
            ? makeTarget(entry, depth + 1, pending)
            : entry;
      }
      continue;
    }
    const targetRecord = target as Record<string, unknown>;
    for (const [key, entry] of Object.entries(source)) {
      assertElement();
      targetRecord[key] =
        entry !== null && typeof entry === "object"
          ? makeTarget(entry, depth + 1, pending)
          : entry;
    }
  }

  return result;
}

/**
 * Parse a JSON string into null-prototype objects with iterative depth and
 * element bounds. Always returns `unknown` so callers validate the shape.
 */
export function safeJsonParse(rawJson: string): unknown {
  const parsed: unknown = JSON.parse(rawJson);
  return toNullPrototype(parsed);
}

/**
 * Parse a JSON string and require the root value to be a plain JSON object.
 * Returns null for primitives, null, and arrays.
 */
export function safeJsonParseObject(
  rawJson: string,
): Record<string, unknown> | null {
  const parsed = safeJsonParse(rawJson);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parse JSON tool arguments into null-prototype objects. Empty/missing string
 * yields undefined; malformed JSON throws so callers get a clear error.
 */
export function parseToolArgs(argsJson: string): unknown {
  if (!argsJson) return undefined;
  return safeJsonParse(argsJson);
}
