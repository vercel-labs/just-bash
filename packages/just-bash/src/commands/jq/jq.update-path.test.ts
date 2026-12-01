import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { type AstNode, evaluate, parse } from "../query-engine/index.js";

describe("jq assignment through parenthesized paths", () => {
  const input = '{"rows":[{"id":"a","s":"x"},{"id":"b","s":"x"}]}';

  it("assigns through a parenthesized pipe of static paths", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows | .[0]).s = "y"'`,
    );
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"x"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });
  it("assigns through a parenthesized pipe of field paths", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '{"a":{"b":0}}' | jq -c '(.a | .b) = 1'`,
    );
    expect(result.stdout).toBe('{"a":{"b":1}}\n');
    expect(result.exitCode).toBe(0);
  });
  it("updates each element through a parenthesized pipe", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | .s) = "y"'`,
    );
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"y"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });
  it("fails instead of writing to the root for select() assignment (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")).s = "y"'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });
  it("fails instead of writing to the root for select() update-assign (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")) |= (.s = "y")'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });
  it("fails instead of writing null to the root for select() |= (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")).s |= ascii_upcase'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("fails for getpath() in update position", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c 'getpath(["rows",0,"s"]) |= ascii_upcase'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function getpath is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("reports the error to try/catch instead of replacing the input", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '[{"a":1},{"a":2}]' | jq -c 'try ((map(select(.a == 1))[].b) = 10) catch .'`,
    );
    expect(result.stdout).toBe(
      '"Invalid path expression in assignment: function map is not supported"\n',
    );
    expect(result.exitCode).toBe(0);
  });

  it("leaves plain nested assignment working", async () => {
    const env = new Bash();
    const result = await env.exec(`echo '${input}' | jq -c '.rows[0].s = "y"'`);
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"x"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });

  it.each([
    [
      "evaluates a piped index on the piped value",
      '{"i":"bad","a":{"i":"good","good":1,"bad":5}}',
      "(.a | .[.i]) |= . + 1",
      '{"i":"bad","a":{"i":"good","good":2,"bad":5}}\n',
    ],
    [
      "evaluates a non-piped index on the input, not its base",
      '{"i":"bad","a":{"i":"good","good":1,"bad":5}}',
      ".a[.i] |= . + 1",
      '{"i":"bad","a":{"i":"good","good":1,"bad":6}}\n',
    ],
    [
      "evaluates nested indices on their own piped input",
      '{"i":"bad","a":{"i":"good","b":{"good":1}}}',
      "(.a | .b[.i]) |= . + 1",
      '{"i":"bad","a":{"i":"good","b":{"good":2}}}\n',
    ],
    [
      "evaluates an index separately for every piped value",
      '{"a":[{"k":"x","x":1},{"k":"y","y":10}]}',
      "(.a[] | .[.k]) |= . + 1",
      '{"a":[{"k":"x","x":2},{"k":"y","y":11}]}\n',
    ],
    [
      "applies assignment to every generated index",
      '{"a":[0,1,2]}',
      "(.a | .[0,1]) = 42",
      '{"a":[42,42,2]}\n',
    ],
    [
      "applies duplicate generated indices in order",
      '{"a":[0,1,2]}',
      "(.a | .[0,0]) |= . + 1",
      '{"a":[2,1,2]}\n',
    ],
    [
      "does not update an empty index stream",
      '{"a":[1]}',
      ".a[empty] = 42",
      '{"a":[1]}\n',
    ],
    [
      "creates an object for a null field base",
      '{"a":null}',
      "(.a | .b) = 1",
      '{"a":{"b":1}}\n',
    ],
    [
      "creates missing nested field containers",
      "{}",
      ".a.b = 1",
      '{"a":{"b":1}}\n',
    ],
    [
      "creates an object for a null string index",
      '{"a":null}',
      '.a["b"] = 1',
      '{"a":{"b":1}}\n',
    ],
    [
      "creates an array for a null numeric index",
      '{"a":null}',
      ".a[0] = 1",
      '{"a":[1]}\n',
    ],
    [
      "emits a document for each plain-assignment RHS value",
      '{"rows":[{"v":1},{"v":2}],"x":7}',
      "(.rows[] | .v) = (.x, .x + 1)",
      '{"rows":[{"v":7},{"v":7}],"x":7}\n{"rows":[{"v":8},{"v":8}],"x":7}\n',
    ],
    [
      "emits no document for an empty assignment RHS",
      '{"a":0}',
      ".a = empty",
      "",
    ],
    [
      "evaluates update-assignment RHS per selected value",
      '{"rows":[{"v":1},{"v":2}],"x":7}',
      "(.rows[] | .v) |= . + 1",
      '{"rows":[{"v":2},{"v":3}],"x":7}\n',
    ],
  ])("%s", async (_name, stdin, filter, stdout) => {
    const result = await new Bash().exec(`jq -c '${filter}'`, { stdin });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it.each([
    "=",
    "+=",
  ])("evaluates the %s RHS even when no paths are selected", async (op) => {
    const result = await new Bash().exec(
      `jq -c '(.rows[] | .s) ${op} error("rhs")'`,
      { stdin: '{"rows":[]}' },
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("jq: parse error: rhs\n");
    expect(result.exitCode).toBe(5);
  });

  it("does not evaluate the |= RHS when no paths are selected", async () => {
    const result = await new Bash().exec(
      `jq -c '(.rows[] | .s) |= error("rhs")'`,
      { stdin: '{"rows":[]}' },
    );
    expect(result.stdout).toBe('{"rows":[]}\n');
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("rejects field updates through non-object values", async () => {
    const result = await new Bash().exec(`jq -c '(.a[] | .b) = 1'`, {
      stdin: '{"a":[{"b":0},5]}',
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      'jq: parse error: Cannot index number with string "b"\n',
    );
    expect(result.exitCode).toBe(5);
  });

  it("updates every existing object key without polluting prototypes", async () => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const result = await new Bash().exec(`jq -c '(.a[] | .) |= . + 1'`, {
      stdin:
        '{"a":{"constructor":1,"__proto__":2,"prototype":3,"hasOwnProperty":4,"toString":5,"valueOf":6,"safe":7}}',
    });
    expect(result.stdout).toBe(
      '{"a":{"constructor":2,"__proto__":3,"prototype":4,"hasOwnProperty":5,"toString":6,"valueOf":7,"safe":8}}\n',
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
  });

  it.each([
    ["(.a[0], .a[1]) = 1", "Comma"],
    ["(.a[]?) = 1", "Optional"],
    ["(.a[0:1]) = 1", "Slice"],
  ])("rejects unsupported path %s", async (filter, type) => {
    const result = await new Bash().exec(`jq -c '${filter}'`, {
      stdin: '{"a":[1,2]}',
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `jq: parse error: Invalid path expression in assignment: a ${type} expression is not supported\n`,
    );
    expect(result.exitCode).toBe(5);
  });

  it.each([
    "Paren",
    "Pipe",
    "Field",
    "Index",
    "Iterate",
  ] as const)("bounds %s update-path recursion and work", (type) => {
    let path: AstNode = { type: "Identity" };
    for (let i = 0; i < 2500; i++) {
      if (type === "Paren") path = { type, expr: path };
      if (type === "Pipe")
        path = { type, left: path, right: { type: "Identity" } };
      if (type === "Field") path = { type, base: path, name: "a" };
      if (type === "Index")
        path = { type, base: path, index: { type: "Literal", value: 0 } };
      if (type === "Iterate") path = { type, base: path };
    }
    const ast: AstNode = {
      type: "UpdateOp",
      op: "|=",
      path,
      value: { type: "Identity" },
    };
    const budget = { operations: 0, callDepth: 0 };
    expect(() =>
      evaluate(null, ast, { budget, limits: { maxDepth: 8 } }),
    ).toThrow(ExecutionLimitError);
    expect(budget.callDepth).toBe(0);
    expect(() => evaluate(null, ast)).toThrow(ExecutionLimitError);
    expect(() =>
      evaluate(null, ast, { limits: { maxDepth: 100, maxIterations: 8 } }),
    ).toThrow(ExecutionLimitError);
  });

  it("allows update paths within the depth and work limits", () => {
    expect(
      evaluate({ a: 1 }, parse("(((.a | .))) |= . + 1"), {
        limits: { maxDepth: 32, maxIterations: 100 },
      }),
    ).toEqual([{ a: 2 }]);
  });
});
