import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";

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
  ])("%s", async (_name, stdin, filter, stdout) => {
    const result = await new Bash().exec(`yq -p json -o json -c '${filter}'`, {
      stdin,
    });
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});

describe("yq in-place multiple results", () => {
  it("writes and re-reads multiple YAML documents", async () => {
    const env = new Bash({ files: { "/data.yaml": "a: 0\n" } });
    const result = await env.exec("yq -i '.a = (1,2,3)' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe(
      "a: 1\n---\na: 2\n---\na: 3\n",
    );

    const parsed = await env.exec("yq -s -o json -c '.' /data.yaml");
    expect(parsed.stdout).toBe('[{"a":1},{"a":2},{"a":3}]\n');
    expect(parsed.stderr).toBe("");
    expect(parsed.exitCode).toBe(0);
  });

  it("keeps YAML documents separated even with join-output", async () => {
    const env = new Bash({ files: { "/data.yaml": "a: 0\n" } });
    const result = await env.exec("yq -ij '.a = (1,2)' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe("a: 1\n---\na: 2");
  });

  it("accounts for document separators before an in-place write", async () => {
    const env = new Bash({
      files: { "/data.yaml": "a: 0\n" },
      executionLimits: { maxOutputSize: 7 },
    });
    const result = await env.exec("yq -i '(.a = (1,2)) | .a' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "bash: pipeline: total output size exceeded (>7 bytes), increase executionLimits.maxOutputSize\n",
    );
    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(await env.fs.readFile("/data.yaml")).toBe("a: 0\n");

    const exact = new Bash({
      files: { "/data.yaml": "a: 0\n" },
      executionLimits: { maxOutputSize: 8 },
    });
    const accepted = await exact.exec("yq -i '(.a = (1,2)) | .a' /data.yaml");
    expect(accepted.stdout).toBe("");
    expect(accepted.stderr).toBe("");
    expect(accepted.exitCode).toBe(0);
    expect(await exact.fs.readFile("/data.yaml")).toBe("1\n---\n2\n");
  });

  it("does not add YAML markers to JSON output", async () => {
    const env = new Bash({ files: { "/data.yaml": "a: 0\n" } });
    const result = await env.exec("yq -i -o json -c '.a = (1,2)' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe('{"a":1}\n{"a":2}\n');
  });
});
