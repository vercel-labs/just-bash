import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

// `"\\("` is a backslash followed by a parenthesis, not an interpolation.
describe("jq escaped backslash before a parenthesis", () => {
  async function jq(filter: string, input = '{"x":1,"s":"a (b)"}') {
    const bash = new Bash({ files: { "/in.json": input } });
    return bash.exec(`jq -c '${filter}' /in.json`);
  }

  it.each([
    [String.raw`.s | sub("\\(b\\)"; "X")`, String.raw`"a X"`],
    [String.raw`.s | test("\\(")`, "true"],
    [String.raw`"a\\(.x)"`, String.raw`"a\\(.x)"`],
    [String.raw`"\\("`, String.raw`"\\("`],
    [String.raw`"\\\\("`, String.raw`"\\\\("`],
    [String.raw`{"k\\(": 1}`, String.raw`{"k\\(":1}`],
  ])("reads %s as a literal", async (filter, expected) => {
    const result = await jq(filter);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`${expected}\n`);
    expect(result.exitCode).toBe(0);
  });

  it.each([
    [String.raw`"a\\\(.x)"`, String.raw`"a\\1"`],
    [String.raw`"\(.x)\\(.x)"`, String.raw`"1\\(.x)"`],
    [String.raw`"\\(\(.x)\\)"`, String.raw`"\\(1\\)"`],
    [String.raw`"\(.s | sub("\\("; "<"))"`, '"a <b)"'],
    [String.raw`"o \("i \(.x) \\(")"`, String.raw`"o i 1 \\("`],
  ])("still interpolates in %s", async (filter, expected) => {
    const result = await jq(filter);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`${expected}\n`);
    expect(result.exitCode).toBe(0);
  });
});
