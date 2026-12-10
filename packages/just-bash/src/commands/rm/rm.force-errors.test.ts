import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";
import type { RmOptions } from "../../fs/interface.js";

/**
 * A filesystem whose `rm` fails for some paths, the way a real disk fails on
 * a protected, busy, or broken file. Each failing path maps to the error its
 * removal throws. `stat` still succeeds, so the failure comes from `rm` itself.
 */
class FailingRmFs extends InMemoryFs {
  constructor(
    files: Record<string, string>,
    private readonly failures: Record<string, () => Error>,
  ) {
    super(files);
  }

  override async rm(path: string, options?: RmOptions): Promise<void> {
    const failure = this.failures[path];
    if (failure !== undefined) {
      throw failure();
    }
    return super.rm(path, options);
  }
}

const errno = (message: string) => () => new Error(message);
const coded = (code: string, message: string) => () =>
  Object.assign(new Error(message), { code });

function bash(failures: Record<string, () => Error>): Bash {
  return new Bash({
    fs: new FailingRmFs(
      { "/a": "a", "/b": "b", "/locked": "x", "/dir/file": "x" },
      failures,
    ),
  });
}

describe("rm -f with a filesystem error", () => {
  it("reports a permission error", async () => {
    const result = await bash({
      "/locked": errno("EACCES: permission denied, rm '/locked'"),
    }).exec("rm -f /locked");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "rm: cannot remove '/locked': Permission denied\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("reports an I/O error under -rf", async () => {
    const result = await bash({
      "/dir": errno("EIO: i/o error, rm '/dir'"),
    }).exec("rm -rf /dir");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "rm: cannot remove '/dir': Input/output error\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("reports an error that carries its errno only in code", async () => {
    const result = await bash({
      "/locked": coded("EPERM", "operation not permitted"),
    }).exec("rm -f /locked");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "rm: cannot remove '/locked': Operation not permitted\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("reports an unknown errno with its message", async () => {
    const result = await bash({
      "/locked": errno("ESTRANGE: strange failure, rm '/locked'"),
    }).exec("rm -f /locked");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "rm: cannot remove '/locked': ESTRANGE: strange failure, rm '/locked'\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("reports an errno even when the path reads like a missing file", async () => {
    const env = new Bash({
      fs: new FailingRmFs(
        { "/no such file.txt": "x" },
        {
          "/no such file.txt": errno(
            "EACCES: permission denied, rm '/no such file.txt'",
          ),
        },
      ),
    });
    const result = await env.exec("rm -f '/no such file.txt'");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "rm: cannot remove '/no such file.txt': Permission denied\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("removes the other operands and still fails", async () => {
    const env = bash({
      "/locked": errno("EACCES: permission denied, rm '/locked'"),
    });
    const result = await env.exec("rm -fv /a /locked /b");

    expect(result.stdout).toBe("removed '/a'\nremoved '/b'\n");
    expect(result.stderr).toBe(
      "rm: cannot remove '/locked': Permission denied\n",
    );
    expect(result.exitCode).toBe(1);
    const ls = await env.exec("ls /a /b /locked");
    expect(ls.stdout).toBe("/locked\n");
  });

  it.each([
    ["ENOENT in the message", errno("ENOENT: no such file or directory, rm")],
    ["ENOTDIR in the message", errno("ENOTDIR: not a directory, rm")],
    ["ENOENT only in code", coded("ENOENT", "gone")],
    ["ENOTDIR only in code", coded("ENOTDIR", "not a directory")],
    ["no errno at all", errno("no such file or directory")],
  ])("hides a missing operand: %s", async (_name, failure) => {
    const result = await bash({ "/locked": failure }).exec("rm -f /locked");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});

describe("rm without -f and a filesystem error", () => {
  it.each([
    ["EACCES: permission denied, rm '/locked'", "Permission denied"],
    ["EIO: i/o error, rm '/locked'", "Input/output error"],
    [
      "ENOENT: no such file or directory, rm '/locked'",
      "No such file or directory",
    ],
    ["ENOTDIR: not a directory, rm '/locked'", "Not a directory"],
  ])("reports %s", async (message, reason) => {
    const result = await bash({ "/locked": errno(message) }).exec("rm /locked");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`rm: cannot remove '/locked': ${reason}\n`);
    expect(result.exitCode).toBe(1);
  });
});

describe("rm -f through a non-directory", () => {
  it("is silent and succeeds", async () => {
    const env = new Bash({ files: { "/file": "x" } });
    const result = await env.exec("rm -f /file/child");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
