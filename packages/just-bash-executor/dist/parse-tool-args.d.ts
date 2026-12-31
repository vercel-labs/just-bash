/**
 * Parse a JSON string into null-prototype objects with iterative depth and
 * element bounds. Always returns `unknown` so callers validate the shape.
 */
export declare function safeJsonParse(rawJson: string): unknown;
/**
 * Parse a JSON string and require the root value to be a plain JSON object.
 * Returns null for primitives, null, and arrays.
 */
export declare function safeJsonParseObject(rawJson: string): Record<string, unknown> | null;
/**
 * Parse JSON tool arguments into null-prototype objects. Empty/missing string
 * yields undefined; malformed JSON throws so callers get a clear error.
 */
export declare function parseToolArgs(argsJson: string): unknown;
