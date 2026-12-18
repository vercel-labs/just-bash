import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

async function jq(program: string, input: string): Promise<string> {
  const env = new Bash();
  const result = await env.exec(`echo '${input}' | jq -c '${program}'`);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  return result.stdout;
}

describe("jq ordering of group_by, unique, sort_by and friends", () => {
  it("group_by returns the groups ordered by key", async () => {
    expect(
      await jq("group_by(.a) | map(.[0].a)", '[{"a":2},{"a":1},{"a":2}]'),
    ).toBe("[1,2]\n");
  });

  it("group_by keeps the input order inside each group", async () => {
    expect(
      await jq(
        "group_by(.g) | map(map(.v))",
        '[{"g":2,"v":"a"},{"g":1,"v":"b"},{"g":2,"v":"c"},{"g":1,"v":"d"}]',
      ),
    ).toBe('[["b","d"],["a","c"]]\n');
  });

  it("group_by orders keys of different types the way jq does", async () => {
    expect(
      await jq("group_by(.) | map(.[0])", '[3,"a",null,true,1,[0],false]'),
    ).toBe('[null,false,true,1,3,"a",[0]]\n');
  });

  it("unique returns sorted values", async () => {
    expect(await jq("unique", "[3,1,2,1]")).toBe("[1,2,3]\n");
    expect(await jq("unique", '["b","a","b",null,2]')).toBe(
      '[null,2,"a","b"]\n',
    );
  });

  it("sort_by with several keys sorts by each in turn", async () => {
    expect(
      await jq(
        "sort_by(.a, .b) | map(.b)",
        '[{"a":1,"b":2},{"a":1,"b":1},{"a":0,"b":9}]',
      ),
    ).toBe("[9,1,2]\n");
  });

  it("group_by and unique_by accept several keys", async () => {
    const input = '[{"a":1,"b":2},{"a":1,"b":1},{"a":1,"b":2}]';
    expect(await jq("group_by(.a, .b) | map(length)", input)).toBe("[1,2]\n");
    expect(await jq("unique_by(.a, .b) | map(.b)", input)).toBe("[1,2]\n");
  });

  it("min_by and max_by use every key", async () => {
    const input = '[{"a":1,"b":2},{"a":1,"b":1},{"a":0,"b":5},{"a":0,"b":7}]';
    expect(await jq("min_by(.a, .b)", input)).toBe('{"a":0,"b":5}\n');
    expect(await jq("max_by(.a, .b)", input)).toBe('{"a":1,"b":2}\n');
  });

  it("matches the examples from the issue", async () => {
    expect(
      await jq("sort_by(.a, .b) | map(.b)", '[{"a":1,"b":2},{"a":1,"b":1}]'),
    ).toBe("[1,2]\n");
  });
});
