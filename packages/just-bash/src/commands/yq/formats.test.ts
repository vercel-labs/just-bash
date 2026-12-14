import { describe, expect, it } from "vitest";
import { defaultFormatOptions, parseInput } from "./formats.js";

describe("YAML input depth", () => {
  const parse = (input: string) =>
    parseInput(input, defaultFormatOptions, { maxDepth: 2 });

  it.each([
    ["text [[{{", "text [[{{"],
    ["|-\n  [[{{", "[[{{"],
    [">-\n  {{[[", "{{[["],
  ])("ignores collection markers in scalar %s", (source, value) => {
    expect(parse(`message: ${source}`)).toEqual({ message: value });
  });

  it("counts collections following a block scalar", () => {
    expect(() => parse("message: |-\n  text\nitems: [{id: 1}]")).toThrow(
      "query input depth limit exceeded (2)",
    );
  });
});
