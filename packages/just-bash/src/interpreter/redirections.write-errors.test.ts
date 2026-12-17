import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/index.js";
import { FileSystemPolicyError } from "../fs/traversal.js";

class FailingFs extends InMemoryFs {
  writes = 0;

  constructor(
    private readonly failure = new Error("save failed"),
    private readonly onOpen = false,
  ) {
    super({ "/data/x": "x" });
  }

  private checkWrite(path: string, length: number): void {
    if (path !== "/data/f" || (!this.onOpen && length === 0)) return;
    this.writes++;
    if (this.writes === 1) throw this.failure;
  }

  override async writeFile(...args: Parameters<InMemoryFs["writeFile"]>) {
    this.checkWrite(args[0], args[1].length);
    return super.writeFile(...args);
  }

  override async appendFile(...args: Parameters<InMemoryFs["appendFile"]>) {
    this.checkWrite(args[0], args[1].length);
    return super.appendFile(...args);
  }
}

describe("redirects on a filesystem that fails the first write", () => {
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

  it.each([
    ["EACCES", "Permission denied"],
    ["EPERM", "Operation not permitted"],
  ])("keeps earlier output when the final write fails with %s", async (code, reason) => {
    const error = Object.assign(new Error("save failed"), { code });
    const bash = new Bash({ fs: new FailingFs(error) });
    expect(await bash.exec("echo one; echo two >/data/f")).toMatchObject({
      stdout: "one\n",
      stderr: `bash: echo: write error: ${reason}\n`,
      exitCode: 1,
    });
  });

  it.each([
    "echo two &>/data/f",
    "echo two 3>/data/f >&3 2>&3",
    "exec 3>/data/f 4>&3; echo two >&3 2>&4",
    "exec >/data/f 2>&1; echo two",
    "exec &>/data/f; echo two",
    "exec >& /data/f; echo two",
  ])("does not retry a failed shared sink for %s", async (script) => {
    const fs = new FailingFs();
    const bash = new Bash({ fs });
    expect(await bash.exec(`echo one; ${script}`)).toMatchObject({
      stdout: "one\n",
      stderr: "",
      exitCode: 1,
    });
    expect(fs.writes).toBe(1);
    expect(await fs.readFile("/data/f")).toBe("");
  });

  it("keeps independent opens of the same path distinct", async () => {
    const fs = new FailingFs();
    const bash = new Bash({ fs });
    expect(
      await bash.exec("exec 3>/data/f 4>/data/f; echo two >&3 2>&4"),
    ).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 1,
    });
    expect(await fs.readFile("/data/f")).toBe(
      "bash: echo: write error: Input/output error\n",
    );
  });

  it.each([
    true,
    false,
  ])("propagates policy errors and cancellation (open=%s)", async (open) => {
    for (const error of [
      new FileSystemPolicyError("write", "/data/f", "denied"),
      new DOMException("cancelled", "AbortError"),
      new Error("EROFS: read-only file system"),
    ]) {
      const bash = new Bash({ fs: new FailingFs(error, open) });
      await expect(bash.exec("echo two >/data/f")).rejects.toBe(error);
    }
  });
});
