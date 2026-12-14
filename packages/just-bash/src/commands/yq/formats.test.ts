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

  it.each([
    "items: [red]",
    "items:\n  - red",
  ])("accepts a sequence at the depth limit: %s", (items) => {
    expect(parse(`name: it's fine\n${items}`)).toEqual({
      name: "it's fine",
      items: ["red"],
    });
  });

  it("counts additional block indicators on the same line", () => {
    expect(() => parse("name: it's fine\nitems:\n  - - red")).toThrow(
      "query input depth limit exceeded (2)",
    );
  });

  it("counts collections following a block scalar", () => {
    expect(() => parse("message: |-\n  text\nitems: [{id: 1}]")).toThrow(
      "query input depth limit exceeded (2)",
    );
  });
});
