import { describe, expect, it } from "vitest";
import { ExecutionLimitError } from "../interpreter/errors.js";
import {
  safeJsonParse,
  safeJsonParseArray,
  safeJsonParseObject,
} from "./json.js";

describe("safeJsonParse utilities", () => {
  it("converts parsed objects and nested objects to null-prototype objects", () => {
    const parsed = safeJsonParse(
      '{"__proto__":{"polluted":true},"nested":{"constructor":"safe"},"arr":[{"a":1}]}',
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.getPrototypeOf(parsed.nested)).toBeNull();
    expect(
      Object.getPrototypeOf((parsed.arr as Record<string, unknown>[])[0]),
    ).toBeNull();
    expect((Object.prototype as Record<string, unknown>).polluted).toBe(
      undefined,
    );
  });

  it("rejects fake array-like objects in safeJsonParseArray", () => {
    expect(safeJsonParseArray('{"length": 100000000}')).toBeNull();
    expect(safeJsonParseArray('{"length": 5, "0": "a"}')).toBeNull();
    expect(safeJsonParseArray('"hello"')).toBeNull();
    expect(safeJsonParseArray("123")).toBeNull();
    expect(safeJsonParseArray("null")).toBeNull();
    expect(safeJsonParseArray('["a", "b"]')).toEqual(["a", "b"]);
  });

  it("requires plain objects in safeJsonParseObject", () => {
    expect(safeJsonParseObject("[]")).toBeNull();
    expect(safeJsonParseObject("null")).toBeNull();
    expect(safeJsonParseObject('"str"')).toBeNull();
    expect(safeJsonParseObject("42")).toBeNull();
    const obj = safeJsonParseObject('{"k":"v"}');
    expect(obj).not.toBeNull();
    expect(Object.getPrototypeOf(obj)).toBeNull();
    expect(obj?.k).toBe("v");
  });

  it("enforces maxLength, maxDepth, and maxElements limits", () => {
    expect(() => safeJsonParse('{"a":"123456"}', { maxLength: 8 })).toThrow(
      ExecutionLimitError,
    );
    expect(() => safeJsonParse("[[[[1]]]]", { maxDepth: 2 })).toThrow(
      ExecutionLimitError,
    );
    expect(() => safeJsonParse("[1,2,3,4,5]", { maxElements: 3 })).toThrow(
      ExecutionLimitError,
    );
  });
});
