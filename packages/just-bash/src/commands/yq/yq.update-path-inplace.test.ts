import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";

describe("yq in-place multiple results", () => {
  it("updates every input document, including on a subsequent write", async () => {
    const env = new Bash({ files: { "/data.yaml": "a: 1\n---\na: 2\n" } });
    for (const expected of ["a: 2\n---\na: 3\n", "a: 3\n---\na: 4\n"]) {
      const result = await env.exec("yq -i '.a += 1' /data.yaml");
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(await env.fs.readFile("/data.yaml")).toBe(expected);
    }
  });

  it("keeps multiple results from each input document separate and ordered", async () => {
    const env = new Bash({ files: { "/data.yaml": "a: 1\n---\na: 2\n" } });
    const result = await env.exec("yq -ij '.a = (.a, .a + 10)' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe(
      "a: 1\n---\na: 11\n---\na: 2\n---\na: 12",
    );
  });

  it("leaves the input untouched when a later document is invalid", async () => {
    const input = "a: 1\n---\na: [broken\n";
    const env = new Bash({ files: { "/data.yaml": input } });
    const result = await env.exec("yq -i '.a = 2' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "yq: parse error: Flow sequence in block collection must be sufficiently indented and end with a ] at line 4, column 1:\n\na: [broken\n\n^\n\n",
    );
    expect(result.exitCode).toBe(5);
    expect(await env.fs.readFile("/data.yaml")).toBe(input);
  });

  it("also rejects malformed documents in slurp mode", async () => {
    const input = "a: 1\n---\na: [broken\n";
    const env = new Bash({ files: { "/data.yaml": input } });
    const result = await env.exec("yq -s -o json '.' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "yq: parse error: Flow sequence in block collection must be sufficiently indented and end with a ] at line 4, column 1:\n\na: [broken\n\n^\n\n",
    );
    expect(result.exitCode).toBe(5);
    expect(await env.fs.readFile("/data.yaml")).toBe(input);
  });

  it.each([
    [
      "%YAML 1.2\n",
      "Missing directives-end indicator line at line 1, column 10:\n\n%YAML 1.2\n         ^\n",
    ],
    [
      "%YAML nope\n",
      "Unsupported YAML version nope at line 1, column 7:\n\n%YAML nope\n      ^^^^\n",
    ],
  ])("does not overwrite an invalid document-free stream", async (input, error) => {
    const env = new Bash({ files: { "/data.yaml": input } });
    const result = await env.exec("yq -i '.' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`yq: parse error: ${error}\n`);
    expect(result.exitCode).toBe(5);
    expect(await env.fs.readFile("/data.yaml")).toBe(input);
  });

  it("counts a leading comment and marker as one document", async () => {
    const env = new Bash({
      files: { "/data.yaml": "# comment\n---\na: 1\n" },
      executionLimits: { maxQueryElements: 2 },
    });
    const result = await env.exec("yq -i '.a = 2' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe("a: 2\n");
  });

  it("bounds aggregate results from all input documents", async () => {
    const input = "1\n---\n2\n";
    const env = new Bash({
      files: { "/data.yaml": input },
      executionLimits: { maxQueryElements: 4 },
    });
    const result = await env.exec("yq -i '., ., .' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("yq: query result element limit exceeded (4)\n");
    expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    expect(await env.fs.readFile("/data.yaml")).toBe(input);
  });

  it("preserves empty-input behavior in-place", async () => {
    const env = new Bash({ files: { "/data.yaml": "" } });
    const result = await env.exec("yq -i '.' /data.yaml");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(await env.fs.readFile("/data.yaml")).toBe("null\n");
  });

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
