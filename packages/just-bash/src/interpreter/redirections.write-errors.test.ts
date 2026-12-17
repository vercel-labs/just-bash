import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/index.js";
import { FileSystemPolicyError } from "../fs/traversal.js";

class FailingFs extends InMemoryFs {
  constructor(
    private readonly failure = new Error("save failed"),
    private readonly onOpen = false,
  ) {
    super({ "/data/x": "x" });
  }

  override async writeFile(...args: Parameters<InMemoryFs["writeFile"]>) {
    if (args[0] === "/data/f" && (this.onOpen || args[1].length > 0)) {
      throw this.failure;
    }
    return super.writeFile(...args);
  }

  override async appendFile(...args: Parameters<InMemoryFs["appendFile"]>) {
    if (args[0] === "/data/f" && (this.onOpen || args[1].length > 0)) {
      throw this.failure;
    }
    return super.appendFile(...args);
  }
}

describe("redirects on a filesystem that throws plain errors", () => {
  it.each([
    ">",
    ">>",
    ">&",
  ])("keeps earlier output on failed open with %s", async (op) => {
    const bash = new Bash({ fs: new FailingFs(undefined, true) });
    expect(await bash.exec(`echo one; echo two ${op} /data/f`)).toMatchObject({
      stdout: "one\n",
      stderr: "bash: /data/f: cannot open redirect target\n",
      exitCode: 1,
    });
  });

  it.each([
    "> /data/f",
    ">> /data/f",
    "3> /data/f >&3",
  ])("fails only the command when flushing %s", async (redirect) => {
    const bash = new Bash({ fs: new FailingFs() });
    expect(
      await bash.exec(`echo one; echo two ${redirect}; echo rc=$?`),
    ).toMatchObject({
      stdout: "one\nrc=1\n",
      stderr: "bash: echo: write error: Input/output error\n",
      exitCode: 0,
    });
  });

  it("honors errexit after a failed flush", async () => {
    const bash = new Bash({ fs: new FailingFs() });
    expect(
      await bash.exec("set -e; echo one; echo two >/data/f; echo three"),
    ).toMatchObject({
      stdout: "one\n",
      stderr: "bash: echo: write error: Input/output error\n",
      exitCode: 1,
    });
  });

  it("sends the write diagnostic to the current stderr", async () => {
    const bash = new Bash({ fs: new FailingFs() });
    expect(await bash.exec("echo two 2>/data/log >/data/f")).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 1,
    });
    expect(await bash.fs.readFile("/data/log")).toBe(
      "bash: echo: write error: Input/output error\n",
    );
  });

  it("does not retry a failed shared sink to report its own error", async () => {
    const bash = new Bash({ fs: new FailingFs() });
    expect(await bash.exec("echo one; echo two &>/data/f")).toMatchObject({
      stdout: "one\n",
      stderr: "",
      exitCode: 1,
    });
  });

  it.each([
    true,
    false,
  ])("propagates policy errors and cancellation (open=%s)", async (open) => {
    for (const error of [
      new FileSystemPolicyError("write", "/data/f", "denied"),
      new DOMException("cancelled", "AbortError"),
    ]) {
      const bash = new Bash({ fs: new FailingFs(error, open) });
      await expect(bash.exec("echo two >/data/f")).rejects.toBe(error);
    }
  });
});
