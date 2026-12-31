import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "../../fs/interface.js";
import { ReadWriteFs } from "../../fs/read-write-fs/read-write-fs.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "touch-missing-parent-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const filesystems: [string, () => IFileSystem][] = [
  ["InMemoryFs", () => new InMemoryFs()],
  ["ReadWriteFs", () => new ReadWriteFs({ root, allowSymlinks: true })],
];

describe.each(filesystems)("touch with a missing parent on %s", (_, create) => {
  let env: Bash;

  beforeEach(async () => {
    env = new Bash({ fs: create(), cwd: "/work" });
    await env.fs.mkdir("/work/dir", { recursive: true });
    await env.fs.writeFile("/work/file", "content");
  });

  it("fails without creating the parent", async () => {
    expect(await env.exec("touch missing/new")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch 'missing/new': No such file or directory\n",
      exitCode: 1,
    });
    expect(await env.fs.exists("/work/missing")).toBe(false);
  });

  it("fails when several levels are missing", async () => {
    expect(await env.exec("touch -d 2024-01-01 /a/b/new")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch '/a/b/new': No such file or directory\n",
      exitCode: 1,
    });
    expect(await env.fs.exists("/a")).toBe(false);
  });

  it("creates the other operands", async () => {
    expect(await env.exec("touch one missing/new dir/two")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch 'missing/new': No such file or directory\n",
      exitCode: 1,
    });
    expect(await env.fs.readFile("/work/one")).toBe("");
    expect(await env.fs.readFile("/work/dir/two")).toBe("");
    expect(await env.fs.exists("/work/missing")).toBe(false);
  });

  it("stays silent with -c", async () => {
    expect(await env.exec("touch -c missing/new")).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(await env.fs.exists("/work/missing")).toBe(false);
  });

  it("reports a parent that is a file", async () => {
    expect(await env.exec("touch file/new")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch 'file/new': Not a directory\n",
      exitCode: 1,
    });
    expect(await env.fs.readFile("/work/file")).toBe("content");
  });

  it("fails when the parent is a dangling symlink", async () => {
    await env.fs.symlink("missing", "/work/link");
    expect(await env.exec("touch link/new")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch 'link/new': No such file or directory\n",
      exitCode: 1,
    });
    expect(await env.fs.exists("/work/missing")).toBe(false);
  });
});

describe("touch parent lookup", () => {
  it("creates a file in a symlinked parent on ReadWriteFs", async () => {
    const env = new Bash({
      fs: new ReadWriteFs({ root, allowSymlinks: true }),
      cwd: "/",
    });
    await env.exec("mkdir dir && ln -s dir link");
    expect(await env.exec("touch link/new")).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(await env.readFile("/dir/new")).toBe("");
  });

  it("reports a file higher up the path", async () => {
    const env = new Bash({ files: { "/file": "content" } });
    expect(await env.exec("touch /file/missing/new")).toMatchObject({
      stdout: "",
      stderr: "touch: cannot touch '/file/missing/new': Not a directory\n",
      exitCode: 1,
    });
  });

  it.each([
    ["every level is missing", 0, false],
    ["only the last level is missing", 499, false],
    ["a file stands half way down", 249, true],
  ])("looks up few levels of a deep path when %s", async (_, depth, hasFile) => {
    let lookups = 0;
    class CountingFs extends InMemoryFs {
      override async stat(path: string) {
        lookups++;
        return super.stat(path);
      }
    }
    const env = new Bash({ fs: new CountingFs(), cwd: "/" });
    const existing = `/${"a/".repeat(depth)}`;
    await env.fs.mkdir(existing, { recursive: true });
    if (hasFile) await env.fs.writeFile(`${existing}a`, "content");
    const file = `/${"a/".repeat(500)}new`;
    lookups = 0;
    const reason = hasFile ? "Not a directory" : "No such file or directory";
    expect(await env.exec(`touch ${file}`)).toMatchObject({
      stdout: "",
      stderr: `touch: cannot touch '${file}': ${reason}\n`,
      exitCode: 1,
    });
    expect(lookups).toBeLessThan(15);
  });

  it("reports a symlink loop", async () => {
    const env = new Bash();
    await env.exec("ln -s loop loop");
    expect(await env.exec("touch loop/new")).toMatchObject({
      stdout: "",
      stderr:
        "touch: cannot touch 'loop/new': Too many levels of symbolic links\n",
      exitCode: 1,
    });
  });

  it("writes into the default cwd of a ReadWriteFs root that lacks it", async () => {
    const env = new Bash({ fs: new ReadWriteFs({ root }) });
    expect(await env.exec("touch new")).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(await env.readFile("new")).toBe("");
  });

  it("lets the write decide when the parent cannot be inspected", async () => {
    class OpaqueParentFs extends InMemoryFs {
      override async stat(path: string) {
        if (path === "/dir") {
          throw new Error(`EACCES: permission denied, stat '${path}'`);
        }
        return super.stat(path);
      }
    }
    const env = new Bash({ fs: new OpaqueParentFs({ "/dir/.keep": "" }) });
    expect(await env.exec("touch /dir/new")).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(await env.readFile("/dir/new")).toBe("");
  });

  it.each([
    ["EACCES: permission denied", 0, ""],
    [
      "ELOOP: too many levels of symbolic links",
      1,
      "touch: cannot touch '/a/b/c/new': Too many levels of symbolic links\n",
    ],
  ])("does not take an ancestor that fails with %s for a missing one", async (reason, exitCode, stderr) => {
    class OpaqueAncestorFs extends InMemoryFs {
      override async stat(path: string) {
        if (path === "/a/b") throw new Error(`${reason}, stat '${path}'`);
        return super.stat(path);
      }
    }
    const env = new Bash({
      fs: new OpaqueAncestorFs({ "/a/.keep": "" }),
    });
    expect(await env.exec("touch /a/b/c/new")).toMatchObject({
      stdout: "",
      stderr,
      exitCode,
    });
  });
});
