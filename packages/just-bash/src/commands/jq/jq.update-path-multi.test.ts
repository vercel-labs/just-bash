import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { type AstNode, evaluate, parse } from "../query-engine/index.js";

describe("jq update path selection", () => {
  it.each([
    [
      "keeps the original piped selection for duplicate paths",
      '{"a":[{"i":"i","y":1}]}',
      '(.a[0,0] | .[.i]) |= "y"',
      '{"a":[{"i":"y","y":1}]}\n',
    ],
    [
      "visits each outer index before its base paths",
      "[[0,1,2]]",
      ".[0,0][-1,5] |= . + 1",
      "[[0,1,4,null,null,2]]\n",
    ],
    [
      "keeps the original input for a nested dynamic base index",
      '{"a":{"x":{"idx":"x","v":0},"y":{"idx":"y","v":5}}}',
      '.a[.a.x.idx]["idx","v"] |= if type == "string" then "y" else . + 1 end',
      '{"a":{"x":{"idx":"y","v":1},"y":{"idx":"y","v":5}}}\n',
    ],
    [
      "uses the original input as the compound-assignment RHS",
      '{"a":{"x":1,"y":2},"n":10}',
      '(.a | .["x","y"]) += .n',
      '{"a":{"x":11,"y":12},"n":10}\n',
    ],
    [
      "emits a result for every compound-assignment RHS value",
      '{"a":1,"n":2}',
      ".a += (.n, .n + 1)",
      '{"a":3,"n":2}\n{"a":4,"n":2}\n',
    ],
    [
      "does not create a missing field for an empty index stream",
      "{}",
      ".missing[empty] = 1",
      "{}\n",
    ],
  ])("%s", async (_name, stdin, filter, stdout) => {
    const result = await new Bash().exec(`jq -c '${filter}'`, { stdin });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("rebuilds iterated objects with a null prototype", () => {
    const input = JSON.parse(
      '{"a":{"__proto__":1,"constructor":2,"prototype":3,"safe":4}}',
    );
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const [result] = evaluate(input, parse("(.a[] | .) |= .")) as [
      { a: Record<string, unknown> },
    ];
    expect(Object.getPrototypeOf(result.a)).toBe(null);
    expect(JSON.stringify(result)).toBe(
      '{"a":{"__proto__":1,"constructor":2,"prototype":3,"safe":4}}',
    );
    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
  });

  it("charges object iteration to the work limit", () => {
    const input = JSON.parse(
      `{${Array.from({ length: 20 }, (_, i) => `"k${i}":${i}`).join(",")}}`,
    );
    expect(() =>
      evaluate(input, parse(".[] = 1"), { limits: { maxIterations: 10 } }),
    ).toThrow("query evaluation: too many iterations (10)");
  });

  it("bounds nested index continuations before a native stack overflow", () => {
    let path: AstNode = { type: "Identity" };
    for (let i = 0; i < 1900; i++) {
      path = {
        type: "Index",
        base: path,
        index: { type: "Literal", value: 0 },
      };
    }
    const ast: AstNode = {
      type: "UpdateOp",
      op: "|=",
      path,
      value: { type: "Identity" },
    };
    const budget = { operations: 0, callDepth: 0 };
    expect(() =>
      evaluate(null, ast, {
        budget,
        limits: { maxDepth: 2000, maxIterations: 100_000 },
      }),
    ).toThrow(ExecutionLimitError);
    expect(budget.callDepth).toBe(0);
  });

  it("does not let try/catch suppress update-path depth limits", async () => {
    const env = new Bash({ executionLimits: { maxQueryDepth: 8 } });
    const result = await env.exec(
      `jq -n 'try (${".a".repeat(20)} = 1) catch "caught"'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("jq: query depth limit exceeded (8)\n");
    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
  });
});
