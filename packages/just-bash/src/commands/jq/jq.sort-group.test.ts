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

describe("jq ordering details", () => {
  it("orders strings by code point, not by locale", async () => {
    expect(await jq("unique", '["a","B","a","Z"]')).toBe('["B","Z","a"]\n');
    expect(await jq("sort", '["b","A","a"]')).toBe('["A","a","b"]\n');
    // U+FF21 comes before U+1F600, although its UTF-16 code unit is larger.
    expect(await jq("sort", '["\\ud83d\\ude00","\\uff21"]')).toBe(
      '["\uff21","\ud83d\ude00"]\n',
    );
  });

  it("treats objects with the same members as equal", async () => {
    const input = '[{"a":1,"b":2},{"b":2,"a":1}]';
    expect(await jq("unique | length", input)).toBe("1\n");
    expect(await jq("group_by(.) | length", input)).toBe("1\n");
    expect(await jq("unique_by(.) | length", input)).toBe("1\n");
  });

  it("evaluates the key even for a single item", async () => {
    const env = new Bash();
    const result = await env.exec(`echo '[1]' | jq 'sort_by(error("boom"))'`);
    expect(result.stderr).toContain("boom");
    expect(result.exitCode).not.toBe(0);
  });

  it("min_by takes the first of equal keys and max_by the last", async () => {
    const input = '[{"k":1,"v":"x"},{"k":1,"v":"y"}]';
    expect(await jq("min_by(.k) | .v", input)).toBe('"x"\n');
    expect(await jq("max_by(.k) | .v", input)).toBe('"y"\n');
  });
});

describe("jq ordering of nan and unpaired surrogates", () => {
  const nans = '["1","nan","0","1"]';

  it("orders nan before numbers so that equal keys stay adjacent", async () => {
    expect(await jq("map(fromjson) | unique", nans)).toBe("[null,0,1]\n");
    expect(await jq("map(fromjson) | unique_by(.)", nans)).toBe("[null,0,1]\n");
    expect(await jq("map(fromjson) | group_by(.)", nans)).toBe(
      "[[null],[0],[1,1]]\n",
    );
    expect(await jq("map(fromjson) | min_by(.)", nans)).toBe("null\n");
    expect(await jq("map(fromjson) | max_by(.)", nans)).toBe("1\n");
  });

  it("never treats two nans as duplicates", async () => {
    expect(await jq("[nan, 1, nan] | unique", "null")).toBe("[null,null,1]\n");
    expect(await jq("[nan, nan] | unique_by(.)", "null")).toBe("[null,null]\n");
    expect(await jq("[nan, nan] | group_by(.)", "null")).toBe(
      "[[null],[null]]\n",
    );
  });

  it("orders strings consistently when a surrogate is unpaired", async () => {
    expect(
      await jq(
        "unique | map(explode)",
        '["\\ud83d\\ude00","\\ud83d\\uffff","\\ue000","\\ud83d\\ude00"]',
      ),
    ).toBe("[[55357,65535],[57344],[128512]]\n");
  });
});
