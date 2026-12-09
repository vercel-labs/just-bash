import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { evaluate, parse } from "../query-engine/index.js";

describe("yq update path navigation", () => {
  const input = '{"a":{"key":"x","replacement":42,"values":{"x":1,"y":2}}}';

  it.each([
    [
      "resolves an index relative to the piped value",
      input,
      "(.a.values | .[parent.key]) = 42",
      '{"a":{"key":"x","replacement":42,"values":{"x":42,"y":2}}}\n',
    ],
    [
      "carries the selected path into an update RHS",
      input,
      "(.a.values | .[parent.key]) |= parent(2).replacement",
      '{"a":{"key":"x","replacement":42,"values":{"x":42,"y":2}}}\n',
    ],
    [
      "tracks string-indexed parents",
      input,
      '(.a["values"] | .[parent.key]) = 42',
      '{"a":{"key":"x","replacement":42,"values":{"x":42,"y":2}}}\n',
    ],
    [
      "uses each iterated value's own parent",
      '{"rows":[{"which":0,"values":[1,2]},{"which":1,"values":[3,4]}]}',
      "(.rows[] | .values | .[parent.which]) = 42",
      '{"rows":[{"which":0,"values":[42,2]},{"which":1,"values":[3,42]}]}\n',
    ],
    [
      "normalizes a negative array index in the path",
      '{"rows":[{"which":0,"values":[1,2]},{"which":1,"values":[3,4]}]}',
      "(.rows[-1] | .values | .[parent.which]) = 42",
      '{"rows":[{"which":0,"values":[1,2]},{"which":1,"values":[3,42]}]}\n',
    ],
    [
      "retains an outer pipe's navigation context",
      `{"outer":${input}}`,
      ".outer | ((.a.values | .[parent.key]) = 42)",
      '{"a":{"key":"x","replacement":42,"values":{"x":42,"y":2}}}\n',
    ],
    [
      "evaluates a plain-assignment RHS at the input path",
      '{"key":7,"node":{"value":1}}',
      ".node | .value = parent.key",
      '{"value":7}\n',
    ],
    [
      "tracks each selected array element in an update RHS",
      '{"rows":[{"which":7,"values":[1,2]},{"which":8,"values":[3]}]}',
      "(.rows[] | .values[] | .) |= parent(2).which",
      '{"rows":[{"which":7,"values":[7,7]},{"which":8,"values":[8]}]}\n',
    ],
    [
      "tracks a parenthesized outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      "(.outer[1]) | (.value |= parent.key)",
      '{"value":8,"key":8}\n',
    ],
    [
      "normalizes a negative index in an outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[-1] | (.value |= parent.key)",
      '{"value":8,"key":8}\n',
    ],
    [
      "tracks a dynamic index in an outer pipe",
      '{"i":1,"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[.i] | (.value |= parent.key)",
      '{"value":8,"key":8}\n',
    ],
    [
      "tracks each iteration in an outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "tracks generated indices in an outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[0,1] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "normalizes each generated negative index",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[-1,0] | (.value |= parent.key)",
      '{"value":8,"key":8}\n{"value":7,"key":7}\n',
    ],
    [
      "tracks generated dynamic indices",
      '{"first":1,"last":0,"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[.first,.last] | (.value |= parent.key)",
      '{"value":8,"key":8}\n{"value":7,"key":7}\n',
    ],
    [
      "tracks generated indices from a function",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[range(0;2)] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "tracks generated indices from an input array",
      '{"indices":[1,0],"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer[.indices[]] | (.value |= parent.key)",
      '{"value":8,"key":8}\n{"value":7,"key":7}\n',
    ],
    [
      "tracks fields after generated indices",
      '{"outer":[{"node":{"value":1,"key":7}},{"node":{"value":2,"key":8}}]}',
      ".outer[0,1].node | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "tracks fields after iteration",
      '{"outer":[{"node":{"value":1,"key":7}},{"node":{"value":2,"key":8}}]}',
      ".outer[].node | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "tracks static suffix indices after generated indices",
      '{"outer":[[{"node":{"value":1,"key":7}}],[{"node":{"value":2,"key":8}}]]}',
      ".outer[0,1][0].node | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "tracks multiple generated indices in jq order",
      '{"outer":[[{"value":1,"key":7},{"value":2,"key":8}],[{"value":3,"key":9},{"value":4,"key":10}]]}',
      ".outer[0,1][0,1] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":9,"key":9}\n{"value":8,"key":8}\n{"value":10,"key":10}\n',
    ],
    [
      "tracks nested array iterations in base order",
      '{"outer":[[{"value":1,"key":7},{"value":2,"key":8}],[{"value":3,"key":9},{"value":4,"key":10}]]}',
      ".outer[0,1][] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n{"value":9,"key":9}\n{"value":10,"key":10}\n',
    ],
    [
      "tracks two nested iterations",
      '{"outer":[[{"value":1,"key":7},{"value":2,"key":8}],[{"value":3,"key":9},{"value":4,"key":10}]]}',
      ".outer[][] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n{"value":9,"key":9}\n{"value":10,"key":10}\n',
    ],
    [
      "tracks index generators after iteration",
      '{"outer":[[{"value":1,"key":7},{"value":2,"key":8}],[{"value":3,"key":9},{"value":4,"key":10}]]}',
      ".outer[][0,1] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":9,"key":9}\n{"value":8,"key":8}\n{"value":10,"key":10}\n',
    ],
    [
      "tracks nested object iteration keys",
      '{"outer":[{"x":{"value":1,"key":7},"y":{"value":2,"key":8}},{"z":{"value":3,"key":9}}]}',
      ".outer[0,1][] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n{"value":9,"key":9}\n',
    ],
    [
      "tracks prototype-sensitive object iteration keys",
      '{"groups":{"__proto__":{"value":1,"key":7},"constructor":{"value":2,"key":8},"prototype":{"value":3,"key":9}}}',
      ".groups[] | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n{"value":9,"key":9}\n',
    ],
    [
      "retains paths across successive pipes",
      '{"outer":[{"node":{"value":1,"key":7}},{"node":{"value":2,"key":8}}]}',
      ".outer[] | .node | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "retains paths through a parenthesized pipe",
      '{"outer":[{"node":{"value":1,"key":7}},{"node":{"value":2,"key":8}}]}',
      "(.outer[] | .node) | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "retains dynamic index paths through a pipe",
      '{"outer":[{"pick":"x","x":{"value":1,"key":7}},{"pick":"y","y":{"value":2,"key":8}}]}',
      "(.outer[] | .[.pick]) | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n',
    ],
    [
      "retains nested iteration paths through a pipe",
      '{"outer":[{"nodes":[{"value":1,"key":7},{"value":2,"key":8}]},{"nodes":[{"value":3,"key":9}]}]}',
      "(.outer[] | .nodes[]) | (.value |= parent.key)",
      '{"value":7,"key":7}\n{"value":8,"key":8}\n{"value":9,"key":9}\n',
    ],
    [
      "tracks first through an outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer | first | (.value |= parent.key)",
      '{"value":7,"key":7}\n',
    ],
    [
      "normalizes last through an outer pipe",
      '{"outer":[{"value":1,"key":7},{"value":2,"key":8}]}',
      ".outer | last | (.value |= parent.key)",
      '{"value":8,"key":8}\n',
    ],
    [
      "tracks parent navigation across an update RHS pipe",
      '{"a":{"value":{"child":1}},"rootValue":99}',
      "(.a.value | .child) |= (parent | parent(2).rootValue)",
      '{"a":{"value":{"child":99}},"rootValue":99}\n',
    ],
  ])("%s", async (_name, stdin, filter, stdout) => {
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    const result = await new Bash().exec(`yq -p json -o json -c '${filter}'`, {
      stdin,
    });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(before);
  });

  it("does not evaluate a dynamic index a second time for navigation", () => {
    let reads = 0;
    const input = {
      get i() {
        reads++;
        return reads === 1 ? 0 : 1;
      },
      outer: [
        { value: 1, key: 7 },
        { value: 2, key: 8 },
      ],
    };
    expect(
      evaluate(input, parse(".outer[.i] | (.value |= parent.key)")),
    ).toEqual([{ value: 7, key: 7 }]);
    expect(reads).toBe(1);
  });

  it("keeps navigation paths when the result limit is tight", () => {
    const input = {
      outer: [[{ value: 1, key: 7 }], [{ value: 2, key: 8 }]],
    };
    expect(
      evaluate(input, parse(".outer[0,1][] | (.value |= parent.key)"), {
        limits: { maxArrayElements: 2, maxIterations: 1000 },
      }),
    ).toEqual([
      { value: 7, key: 7 },
      { value: 8, key: 8 },
    ]);
  });

  it("charges generated navigation paths and unwinds the depth budget", () => {
    const input = { outer: Array.from({ length: 100 }, (_, index) => index) };
    const budget = { operations: 0, callDepth: 0 };
    expect(() =>
      evaluate(input, parse(".outer[] | ."), {
        budget,
        limits: { maxArrayElements: 100, maxIterations: 50 },
      }),
    ).toThrow(ExecutionLimitError);
    expect(budget.callDepth).toBe(0);
    expect(input.outer).toHaveLength(100);
  });
});
