import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "../fs/interface.js";

/**
 * A filesystem that fails operations on one path with the given error: every
 * operation, or only the named ones, the way a host filesystem lets a file be
 * stated but not opened. Only the first argument is matched, so a copy or move
 * onto the path still goes through.
 */
function refusing(
  fs: IFileSystem,
  path: string,
  error: Error,
  operations?: readonly string[],
): IFileSystem {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        if (
          args[0] === path &&
          (operations === undefined || operations.includes(String(prop)))
        ) {
          return Promise.reject(error);
        }
        return value.apply(target, args);
      };
    },
  }) as IFileSystem;
}

function withCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function shell(error: Error): Bash {
  const fs = refusing(
    new InMemoryFs({
      "/home/user/private/notes.txt": "secret\n",
      "/home/user/open.txt": "hello\n",
    }),
    "/home/user/private/notes.txt",
    error,
  );
  return new Bash({ fs, cwd: "/home/user" });
}

describe("a failed file operation is reported by its errno", () => {
  const denied = withCode("refused", "EACCES");

  it.each([
    ["cat private/notes.txt", "cat: private/notes.txt: Permission denied\n"],
    ["head private/notes.txt", "head: private/notes.txt: Permission denied\n"],
    ["tail private/notes.txt", "tail: private/notes.txt: Permission denied\n"],
    ["wc private/notes.txt", "wc: private/notes.txt: Permission denied\n"],
    ["sort private/notes.txt", "sort: private/notes.txt: Permission denied\n"],
    [
      "grep secret private/notes.txt",
      "grep: private/notes.txt: Permission denied\n",
    ],
    [
      "stat private/notes.txt",
      "stat: cannot stat 'private/notes.txt': Permission denied\n",
    ],
    ["ls private/notes.txt", "ls: private/notes.txt: Permission denied\n"],
    [
      "ls -d private/notes.txt",
      "ls: cannot access 'private/notes.txt': Permission denied\n",
    ],
    ["tree private/notes.txt", "tree: private/notes.txt: Permission denied\n"],
  ])("%s", async (command, stderr) => {
    const result = await shell(denied).exec(command);
    expect(result.stderr).toBe(stderr);
    expect(result.exitCode).not.toBe(0);
  });

  const reads = ["readFile", "readFileBuffer", "readFileBytes"];
  const listings = ["readdir", "readdirWithFileTypes"];

  it.each([
    ["cat private/notes.txt", "cat: private/notes.txt: Permission denied\n"],
    ["head private/notes.txt", "head: private/notes.txt: Permission denied\n"],
    ["tail private/notes.txt", "tail: private/notes.txt: Permission denied\n"],
    ["wc private/notes.txt", "wc: private/notes.txt: Permission denied\n"],
    [
      "grep secret private/notes.txt",
      "grep: private/notes.txt: Permission denied\n",
    ],
  ])("%s when only the read is refused", async (command, stderr) => {
    const fs = refusing(
      new InMemoryFs({ "/home/user/private/notes.txt": "secret\n" }),
      "/home/user/private/notes.txt",
      denied,
      reads,
    );
    const result = await new Bash({ fs, cwd: "/home/user" }).exec(command);
    expect(result.stderr).toBe(stderr);
    expect(result.exitCode).not.toBe(0);
  });

  it("ls when only the listing is refused", async () => {
    const fs = refusing(
      new InMemoryFs({ "/home/user/private/notes.txt": "secret\n" }),
      "/home/user/private",
      denied,
      listings,
    );
    const result = await new Bash({ fs, cwd: "/home/user" }).exec("ls private");
    expect(result.stderr).toBe("ls: private: Permission denied\n");
    expect(result.exitCode).toBe(2);
  });

  it("grep exits 2 when a read fails with EISDIR", async () => {
    const result = await shell(withCode("refused", "EISDIR")).exec(
      "grep hello private/notes.txt open.txt",
    );
    expect(result.stdout).toBe("open.txt:hello\n");
    expect(result.stderr).toBe("grep: private/notes.txt: Is a directory\n");
    expect(result.exitCode).toBe(2);
  });

  it.each([
    "cat",
    "head",
    "tail",
    "wc",
    "sort",
    "uniq",
    "cut -c1",
    "jq .",
  ])("%s calls an empty operand a missing file", async (command) => {
    const result = await shell(denied).exec(`${command} ''`);
    expect(result.stderr).toContain("No such file or directory");
    expect(result.exitCode).not.toBe(0);
  });

  it("reads the errno off the message when the error has no code", async () => {
    const result = await shell(
      new Error(
        "EACCES: permission denied, open '/home/user/private/notes.txt'",
      ),
    ).exec("cat private/notes.txt open.txt");
    expect(result.stdout).toBe("hello\n");
    expect(result.stderr).toBe("cat: private/notes.txt: Permission denied\n");
  });

  it.each([
    ["ENOTDIR", "Not a directory"],
    ["EIO", "Input/output error"],
    ["EPERM", "Operation not permitted"],
    ["EFBIG", "File too large"],
  ])("prints %s as %s", async (code, message) => {
    const result = await shell(withCode("failed", code)).exec(
      "cat private/notes.txt",
    );
    expect(result.stderr).toBe(`cat: private/notes.txt: ${message}\n`);
  });

  it("prints the error's own message for an errno it does not name", async () => {
    const result = await shell(
      withCode("quota exceeded for this workspace", "EDQUOT"),
    ).exec("cat private/notes.txt");
    expect(result.stderr).toBe(
      "cat: private/notes.txt: quota exceeded for this workspace\n",
    );
  });

  it("prints a too-large file from OverlayFs as File too large", async () => {
    const result = await shell(
      new Error(
        "EFBIG: file too large, read '/home/user/private/notes.txt' (2048 bytes, max 1024)",
      ),
    ).exec("cat private/notes.txt; grep x private/notes.txt");
    expect(result.stderr).toBe(
      "cat: private/notes.txt: File too large\ngrep: private/notes.txt: File too large\n",
    );
  });

  it("still calls an error with no errno a missing file", async () => {
    const result = await shell(new Error("something else")).exec(
      "cat private/notes.txt",
    );
    expect(result.stderr).toBe(
      "cat: private/notes.txt: No such file or directory\n",
    );
  });

  it("keeps the message for a file that is not there", async () => {
    const result = await shell(denied).exec("cat missing.txt; ls missing.txt");
    expect(result.stderr).toBe(
      "cat: missing.txt: No such file or directory\nls: missing.txt: No such file or directory\n",
    );
  });
});
