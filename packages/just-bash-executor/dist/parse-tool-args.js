function toNullPrototype(value) {
    if (Array.isArray(value)) {
        return value.map(toNullPrototype);
    }
    if (value !== null && typeof value === "object") {
        const out = Object.create(null);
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
export function parseToolArgs(argsJson) {
    if (!argsJson)
        return undefined;
    return toNullPrototype(JSON.parse(argsJson));
}
