import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

// find charges its stderr to the output budget as it writes it. The dispatch
// boundary may then shorten that stderr by scrubbing host-like paths.
describe("find stderr scrubbed at the dispatch boundary", () => {
  const files = { "/workspace/a/keep.md": "k\n" };

  it("reports a missing operand", async () => {
    const env = new Bash({ files, cwd: "/workspace" });

    const result = await env.exec("find /workspace/nope");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("find: <path>: No such file or directory\n");
    expect(result.exitCode).toBe(1);
  });

  it("reports a missing operand in a pipeline", async () => {
    const env = new Bash({ files, cwd: "/workspace" });

    const result = await env.exec("find /workspace/nope | cat; echo $?");

    expect(result.stdout).toBe("0\n");
    expect(result.stderr).toBe("find: <path>: No such file or directory\n");
    expect(result.exitCode).toBe(0);
  });

  it("reports a directory -delete cannot remove, redirected to stdout", async () => {
    const env = new Bash({ files, cwd: "/workspace" });

    const result = await env.exec("find . -name a -delete 2>&1; echo $?");

    expect(result.stdout).toBe(
      "find: cannot delete './a': ENOTEMPTY: directory not empty, rm '<path>'\n1\n",
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
