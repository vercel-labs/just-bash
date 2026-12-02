import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { evaluate, parse } from "../query-engine/index.js";

describe("jq empty update results", () => {
  it.each([
    ["removes an object field", '{"a":1,"b":2}', ".a |= empty", '{"b":2}\n'],
    ["does not create missing parents", "{}", ".a.b |= empty", "{}\n"],
    ["preserves a null parent", '{"a":null}', ".a.b |= empty", '{"a":null}\n'],
    ["does not extend an array", '{"a":[]}', ".a[7] |= empty", '{"a":[]}\n'],
    ["removes the root", '{"a":1}', ". |= empty", "null\n"],
    [
      "removes array indices without shifting later selections",
      "[1,2,3,4]",
      ".[0,2] |= empty",
      "[2,4]\n",
    ],
    [
      "removes array indices in either order",
      "[1,2,3,4]",
      ".[2,0] |= empty",
      "[2,4]\n",
    ],
    [
      "applies repeated updates before deleting the selected indices",
      "[1,2,3,4]",
      ".[1,1,0] |= if . == 1 then empty else . + 1 end",
      "[4,3,4]\n",
    ],
    [
      "deletes a negative index resolved after an earlier extension",
      "[1,2,3]",
      ".[4,-1] |= if . == null then 9 else empty end",
      "[1,2,3,null]\n",
    ],
    [
      "mixes replacements and deletions while iterating",
      "[1,2,3]",
      ".[] |= if . % 2 == 0 then empty else . + 10 end",
      "[11,13]\n",
    ],
    [
      "deletes fields from each selected child",
      '{"rows":[{"a":1,"b":2},{"a":3,"b":4}]}',
      "(.rows[] | .a) |= empty",
      '{"rows":[{"b":2},{"b":4}]}\n',
    ],
    [
      "uses the first emitted value, including null",
      '{"a":1}',
      ".a |= (empty, null, 3)",
      '{"a":null}\n',
    ],
  ])("%s", async (_name, stdin, filter, stdout) => {
    const result = await new Bash().exec(`jq -c '${filter}'`, { stdin });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ["null", "null (null)"],
    ["1", "number (1)"],
    ["true", "boolean (true)"],
    ['"x"', 'string ("x")'],
  ])("rejects iterating over %s instead of treating it as an empty selection", async (stdin, description) => {
    const result = await new Bash().exec("jq -c '.[] |= 1'", { stdin });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `jq: parse error: Cannot iterate over ${description}\n`,
    );
    expect(result.exitCode).toBe(5);
  });

  it("deletes iterated prototype-sensitive keys without changing prototypes", async () => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const result = await new Bash().exec("jq -c '.[] |= empty'", {
      stdin:
        '{"__proto__":1,"constructor":2,"prototype":3,"hasOwnProperty":4,"toString":5,"valueOf":6}',
    });
    expect(result.stdout).toBe("{}\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
  });

  it("charges deletion traversal without mutating the input", () => {
    const input = Array.from({ length: 100 }, (_, index) => index);
    const budget = { operations: 0, callDepth: 0 };
    expect(() =>
      evaluate(input, parse(".[0,1,2] |= empty"), {
        budget,
        limits: { maxIterations: 40 },
      }),
    ).toThrow(ExecutionLimitError);
    expect(budget.callDepth).toBe(0);
    expect(input).toEqual(Array.from({ length: 100 }, (_, index) => index));
  });
});
