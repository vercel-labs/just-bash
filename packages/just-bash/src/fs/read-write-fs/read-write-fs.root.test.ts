import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ReadWriteFs } from "./read-write-fs.js";

describe("ReadWriteFs root directory", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-root-"));
    fs.writeFileSync(path.join(root, "a.txt"), "a\n");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "b.txt"), "b\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    false,
    true,
  ])("lstats the root as a directory (allowSymlinks: %s)", async (allowSymlinks) => {
    const rwfs = new ReadWriteFs({ root, allowSymlinks });

    const stat = await rwfs.lstat("/");

    expect(stat.isDirectory).toBe(true);
    expect(stat.isSymbolicLink).toBe(false);
  });

  it("reports EINVAL when reading the root as a symlink", async () => {
    const rwfs = new ReadWriteFs({ root });

    await expect(rwfs.readlink("/")).rejects.toThrow(
      "EINVAL: invalid argument, readlink '/'",
    );
  });

  it("realpath keeps the leading slash when the root is /", async () => {
    const rwfs = new ReadWriteFs({ root: "/" });
    // Dirent.isDirectory() is false for symlinks, so this child is its own
    // canonical path. Its name is not hard-coded because the host root differs
    // per platform.
    const child = fs
      .readdirSync("/", { withFileTypes: true })
      .find((entry) => entry.isDirectory());
    expect(child).toBeDefined();

    await expect(rwfs.realpath(`/${child?.name}`)).resolves.toBe(
      `/${child?.name}`,
    );
  });

  it("reads / when the root is a symlink", async () => {
    const target = path.join(root, "sandbox");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "file.txt"), "x");
    const link = path.join(root, "sandbox-link");
    fs.symlinkSync(target, link, "dir");
    const rwfs = new ReadWriteFs({ root: link });

    await expect(rwfs.readdir("/")).resolves.toEqual(["file.txt"]);
    await expect(rwfs.realpath("/")).resolves.toBe("/");
  });

  it("reads a child when the root is a symlink to /", async () => {
    const link = path.join(root, "host-root");
    fs.symlinkSync("/", link, "dir");
    const rwfs = new ReadWriteFs({ root: link });
    const child = fs
      .readdirSync("/", { withFileTypes: true })
      .find((entry) => entry.isDirectory());
    expect(child).toBeDefined();

    // stat, not readdir: some host-root directories are not readable by
    // every user.
    const stat = await rwfs.stat(`/${child?.name}`);
    expect(stat.isDirectory).toBe(true);
  });

  it.each([
    false,
    true,
  ])("fails closed when the root is swapped for a symlink outside the sandbox (allowSymlinks: %s)", async (allowSymlinks) => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-root-swap-"));
    const relocated = `${sandbox}-relocated`;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-outside-"));
    try {
      const rwfs = new ReadWriteFs({ root: sandbox, allowSymlinks });

      // Replace the sandbox root with a symlink to an unrelated directory.
      // The canonical root recorded at construction no longer matches where
      // the root resolves, so the root branch must reject the path instead of
      // reading outside the sandbox.
      fs.renameSync(sandbox, relocated);
      fs.symlinkSync(outside, sandbox, "dir");

      await expect(rwfs.lstat("/")).rejects.toThrow("resolves outside sandbox");
      await expect(rwfs.readlink("/")).rejects.toThrow(
        "resolves outside sandbox",
      );
    } finally {
      fs.rmSync(sandbox, { force: true });
      fs.rmSync(relocated, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects removing the root and keeps its contents", async () => {
    const rwfs = new ReadWriteFs({ root });

    await expect(
      rwfs.rm("/", { recursive: true, force: true }),
    ).rejects.toThrow("EACCES");
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(true);
  });

  it.each([
    ["find .", ".\n./a.txt\n./sub\n./sub/b.txt\n"],
    ["find /", "/\n/a.txt\n/sub\n/sub/b.txt\n"],
    ["find . -name '*.txt'", "./a.txt\n./sub/b.txt\n"],
    ["find / -type d", "/\n/sub\n"],
  ])("%s walks the tree from the root", async (script, stdout) => {
    const bash = new Bash({ fs: new ReadWriteFs({ root }), cwd: "/" });

    const result = await bash.exec(script);

    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("file reports the root as a directory", async () => {
    const bash = new Bash({ fs: new ReadWriteFs({ root }), cwd: "/" });

    const result = await bash.exec("file /");

    expect(result.stdout).toBe("/: directory\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("chmod -R descends from the root", async () => {
    const bash = new Bash({ fs: new ReadWriteFs({ root }), cwd: "/" });

    const result = await bash.exec("chmod -R 750 /");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(fs.statSync(path.join(root, "sub")).mode & 0o777).toBe(0o750);
    expect(fs.statSync(path.join(root, "sub", "b.txt")).mode & 0o777).toBe(
      0o750,
    );
  });
});
