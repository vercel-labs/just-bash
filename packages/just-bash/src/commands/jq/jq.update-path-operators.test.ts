import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { evaluate, parse } from "../query-engine/index.js";

describe("jq compound path updates", () => {
  it.each([
    ["keeps a number when adding null", '{"a":1}', ".a += null", '{"a":1}\n'],
    ["subtracts arrays", '{"a":[1,2,3]}', ".a -= [2]", '{"a":[1,3]}\n'],
    [
      "recursively merges objects",
      '{"a":{"x":{"a":1}}}',
      '.a *= {"x":{"b":2}}',
      '{"a":{"x":{"a":1,"b":2}}}\n',
    ],
    ["repeats strings", '{"a":"ab"}', ".a *= 2", '{"a":"abab"}\n'],
    ["splits strings", '{"a":"a,b,c"}', '.a /= ","', '{"a":["a","b","c"]}\n'],
    [
      "splits Unicode code points",
      '{"a":"a😀b"}',
      '.a /= ""',
      '{"a":["a","😀","b"]}\n',
    ],
    ["splits an empty string", '{"a":""}', '.a /= ","', '{"a":[]}\n'],
    [
      "repeats a string from a number",
      '{"a":2}',
      '.a *= "xy"',
      '{"a":"xyxy"}\n',
    ],
    ["computes a remainder", '{"a":7}', ".a %= 4", '{"a":3}\n'],
    [
      "truncates fractional remainder operands",
      '{"a":-5.5}',
      ".a %= 2.9",
      '{"a":-1}\n',
    ],
  ])("%s using binary operator semantics", async (_name, stdin, filter, stdout) => {
    const result = await new Bash().exec(`jq -c '${filter}'`, { stdin });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ["/=", "cannot be divided because the divisor is zero"],
    ["%=", "cannot be divided (remainder) because the divisor is zero"],
  ])("reports %s zero as a catchable error", async (op, message) => {
    const env = new Bash();
    const filter = `.a ${op} 0`;
    const result = await env.exec(`jq -c '${filter}'`, {
      stdin: '{"a":7}',
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `jq: parse error: number (7) and number (0) ${message}\n`,
    );
    expect(result.exitCode).toBe(5);

    const caught = await env.exec(`jq -c 'try (${filter}) catch .'`, {
      stdin: '{"a":7}',
    });
    expect(caught.stdout).toBe(`"number (7) and number (0) ${message}"\n`);
    expect(caught.stderr).toBe("");
    expect(caught.exitCode).toBe(0);
  });

  it.each([
    ['.a += "x"', 'number (1) and string ("x") cannot be added'],
    ['.a /= "x"', 'number (1) and string ("x") cannot be divided'],
    ['.a %= "x"', 'number (1) and string ("x") cannot be divided (remainder)'],
    [
      ".a %= 0.5",
      "number (1) and number (0.5) cannot be divided (remainder) because the divisor is zero",
    ],
  ])("reports %s errors instead of replacing a value with null", async (filter, message) => {
    const env = new Bash();
    const result = await env.exec(`jq -c '${filter}'`, { stdin: '{"a":1}' });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`jq: parse error: ${message}\n`);
    expect(result.exitCode).toBe(5);

    const caught = await env.exec(`jq -c 'try (${filter}) catch .'`, {
      stdin: '{"a":1}',
    });
    expect(caught.stdout).toBe(`${JSON.stringify(message)}\n`);
    expect(caught.stderr).toBe("");
    expect(caught.exitCode).toBe(0);
  });

  it("bounds UTF-8 concatenation and repetition before allocating", () => {
    const plus = parse('.a += "é"');
    expect(
      evaluate({ a: "é" }, plus, { limits: { maxStringLength: 4 } }),
    ).toEqual([{ a: "éé" }]);
    expect(() =>
      evaluate({ a: "é" }, plus, { limits: { maxStringLength: 3 } }),
    ).toThrowError("string size limit exceeded (3 bytes)");
    expect(() =>
      evaluate("é", parse(". *= 2"), { limits: { maxStringLength: 3 } }),
    ).toThrowError("string size limit exceeded (3 bytes)");
    expect(() =>
      evaluate("é", parse('try (. += "é") catch "caught"'), {
        limits: { maxStringLength: 3 },
      }),
    ).toThrow(ExecutionLimitError);
  });

  it("charges each array copy in repeated-index updates", () => {
    const input = [Array.from({ length: 80 }, () => 1)];
    const limits = { maxIterations: 150 };
    expect(evaluate(input, parse(".[0] += [0]"), { limits })).toEqual([
      [[...input[0], 0]],
    ]);
    expect(() => evaluate(input, parse(".[0,0] += [0]"), { limits })).toThrow(
      "query evaluation: too many iterations (150)",
    );
    expect(input[0]).toHaveLength(80);
  });

  it("charges each object merge in repeated-index updates", () => {
    const object = JSON.parse(
      `{${Array.from({ length: 80 }, (_, i) => `"k${i}":${i}`).join(",")}}`,
    );
    const input = [object];
    const limits = { maxIterations: 150 };
    expect(evaluate(input, parse('.[0] += {"z":1}'), { limits })).toHaveLength(
      1,
    );
    expect(() =>
      evaluate(input, parse('.[0,0] += {"z":1}'), { limits }),
    ).toThrow("query evaluation: too many iterations (150)");
    expect(object).not.toHaveProperty("z");
  });

  it("charges array subtraction and nested object copies", () => {
    const array = Array.from({ length: 80 }, (_, i) => i);
    const object = JSON.parse(
      `{${Array.from({ length: 80 }, (_, i) => `"k${i}":${i}`).join(",")}}`,
    );
    const limits = { maxIterations: 30 };
    expect(() => evaluate(array, parse(". -= [0]"), { limits })).toThrow(
      "query evaluation: too many iterations (30)",
    );
    expect(() =>
      evaluate({ nested: object }, parse('. *= {"nested":{"k0":9}}'), {
        limits,
      }),
    ).toThrow("query evaluation: too many iterations (30)");
  });

  it("checks the work budget before copying array and object contents", () => {
    let iterated = false;
    const array = new Proxy(
      Array.from({ length: 80 }, () => 1),
      {
        get(target, key, receiver) {
          if (key === Symbol.iterator) iterated = true;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const limits = { maxIterations: 30 };
    expect(() => evaluate(array, parse(". += [0]"), { limits })).toThrow(
      ExecutionLimitError,
    );
    expect(iterated).toBe(false);

    let reads = 0;
    const object = Object.create(null) as Record<string, number>;
    for (let i = 0; i < 80; i++) {
      Object.defineProperty(object, `k${i}`, {
        enumerable: true,
        get: () => {
          reads++;
          return i;
        },
      });
    }
    expect(() => evaluate(object, parse('. += {"x":1}'), { limits })).toThrow(
      ExecutionLimitError,
    );
    expect(reads).toBe(0);
    expect(() =>
      evaluate({ nested: object }, parse('. *= {"nested":{"x":1}}'), {
        limits,
      }),
    ).toThrow(ExecutionLimitError);
    expect(reads).toBe(0);
  });

  it("checks result capacity before splitting a string", () => {
    expect(() =>
      evaluate("a,b,c", parse('. /= ","'), {
        limits: { maxArrayElements: 2 },
      }),
    ).toThrow("query result element limit exceeded (2)");
    expect(
      evaluate("a,b,c", parse('. /= ","'), {
        limits: { maxArrayElements: 3 },
      }),
    ).toEqual([["a", "b", "c"]]);
    expect(
      evaluate("a😀b", parse('. /= ""'), {
        limits: { maxArrayElements: 3 },
      }),
    ).toEqual([["a", "😀", "b"]]);
  });
});
