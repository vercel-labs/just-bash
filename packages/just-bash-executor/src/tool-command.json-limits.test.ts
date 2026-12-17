import { Bash } from "just-bash";
import { describe, expect, it } from "vitest";
import { createExecutor } from "./create-executor.js";

async function runTool(script: string, stdin = "") {
  const calls: unknown[] = [];
  const { commands } = await createExecutor({
    tools: {
      "data.save": {
        execute(args: unknown) {
          calls.push(args);
          return true;
        },
      },
    },
  });
  const bash = new Bash({ customCommands: commands });
  const { exitCode, stdout, stderr } = await bash.exec(script, { stdin });
  return { exitCode, stdout, stderr, calls };
}

describe("tool command JSON limits", () => {
  it("passes all piped values at the element limit", async () => {
    // The values key counts as one element alongside the array entries.
    const input = { values: Array(99_999).fill(1) };
    const result = await runTool("cat | data save", JSON.stringify(input));
    expect(result).toEqual({
      exitCode: 0,
      stdout: "true\n",
      stderr: "",
      calls: [input],
    });
  });

  it("rejects piped JSON over the element limit before calling the tool", async () => {
    const input = { values: Array(100_000).fill(1) };
    const result = await runTool("cat | data save", JSON.stringify(input));
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "data: save: JSON element limit exceeded (100000)\n",
      calls: [],
    });
  });

  it("rejects a deeply nested JSON flag instead of passing it as a string", async () => {
    const value = `${"[".repeat(202)}0${"]".repeat(202)}`;
    const result = await runTool(`data save --values '${value}'`);
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "data: save: JSON nesting depth limit exceeded (200)\n",
      calls: [],
    });
  });

  it("ignores malformed stdin and preserves ordinary string flags", async () => {
    const result = await runTool("cat | data save --name example", '{"x":');
    expect(result).toEqual({
      exitCode: 0,
      stdout: "true\n",
      stderr: "",
      calls: [{ name: "example" }],
    });
  });

  it("shows subcommand help even when piped arguments exceed the limit", async () => {
    const input = JSON.stringify({ values: Array(100_000).fill(1) });
    const result = await runTool("cat | data save --help", input);
    expect(result).toEqual({
      exitCode: 0,
      stdout: (await runTool("data save --help")).stdout,
      stderr: "",
      calls: [],
    });
  });

  it("ignores piped arrays even when they exceed the element limit", async () => {
    const input = JSON.stringify(Array(100_001).fill(1));
    const result = await runTool("cat | data save --name example", input);
    expect(result).toEqual({
      exitCode: 0,
      stdout: "true\n",
      stderr: "",
      calls: [{ name: "example" }],
    });
  });
});
