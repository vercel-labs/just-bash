import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("find -samefile", () => {
  it("should prune a directory matched by -samefile (issue #800 repro)", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/private/a.txt": "a\n",
        "/work/public.txt": "b\n",
      },
    });
    const result = await env.exec(
      "find /work \\( -samefile /work/private \\) -prune -o -type f -print",
    );
    expect(result.stdout).toBe("/work/public.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should match the reference file itself and its hard links, but not other files", async () => {
    const env = new Bash({
      files: {
        "/dir/target.txt": "target\n",
        "/dir/other.txt": "other\n",
      },
    });
    expect((await env.exec("ln /dir/target.txt /dir/hard.txt")).exitCode).toBe(
      0,
    );
    expect(
      (await env.exec("ln -s /dir/target.txt /dir/link.txt")).exitCode,
    ).toBe(0);
    const result = await env.exec("find /dir -samefile /dir/target.txt");
    expect(result.stdout).toBe("/dir/hard.txt\n/dir/target.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should follow symlinks on the reference argument", async () => {
    const env = new Bash({
      files: {
        "/dir/target.txt": "target\n",
        "/dir/other.txt": "other\n",
      },
    });
    expect((await env.exec("ln /dir/target.txt /dir/hard.txt")).exitCode).toBe(
      0,
    );
    expect(
      (await env.exec("ln -s /dir/target.txt /dir/link.txt")).exitCode,
    ).toBe(0);
    // The reference is a symlink to target.txt: entries with target.txt's
    // identity match. The symlink entry itself does not (GNU -P policy:
    // entries are compared by their own lstat identity).
    const result = await env.exec("find /dir -samefile /dir/link.txt");
    expect(result.stdout).toBe("/dir/hard.txt\n/dir/target.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should not match a symlink entry pointing at the reference file", async () => {
    const env = new Bash({
      files: {
        "/dir/target.txt": "target\n",
      },
    });
    expect(
      (await env.exec("ln -s /dir/target.txt /dir/link.txt")).exitCode,
    ).toBe(0);
    const result = await env.exec(
      "find /dir -samefile /dir/target.txt -type f -print",
    );
    // Only the regular file matches; the symlink has its own identity.
    expect(result.stdout).toBe("/dir/target.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should match a directory by its own identity", async () => {
    const env = new Bash({
      files: {
        "/dir/sub/file.txt": "x\n",
      },
    });
    const result = await env.exec("find /dir -samefile /dir/sub");
    expect(result.stdout).toBe("/dir/sub\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should error when the reference file does not exist", async () => {
    const env = new Bash({
      files: {
        "/dir/file.txt": "x\n",
      },
    });
    const result = await env.exec("find /dir -samefile /dir/nope.txt");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "find: '/dir/nope.txt': No such file or directory\n",
    );
    expect(result.exitCode).toBe(1);
  });

  it("should error when -samefile has no argument", async () => {
    const env = new Bash({
      files: {
        "/dir/file.txt": "x\n",
      },
    });
    const result = await env.exec("find /dir -samefile");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("find: missing argument to `-samefile'\n");
    expect(result.exitCode).toBe(1);
  });
});
