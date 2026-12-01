import { describe, expect, it } from "vitest";
import { InMemoryFs } from "./in-memory-fs.js";

/**
 * /real/dir/f.txt   regular file ("old")
 * /lnk              -> /real/dir
 * /flnk             -> /real/dir/f.txt
 */
async function setup(): Promise<InMemoryFs> {
  const fs = new InMemoryFs();
  await fs.mkdir("/real/dir", { recursive: true });
  await fs.writeFile("/real/dir/f.txt", "old");
  await fs.symlink("/real/dir", "/lnk");
  await fs.symlink("/real/dir/f.txt", "/flnk");
  return fs;
}

// Nothing may be stored under the link's own path: lookups resolve the link,
// so such an entry could never be found again.
function orphans(fs: InMemoryFs): string[] {
  return fs.getAllPaths().filter((path) => path.startsWith("/lnk/"));
}

describe("InMemoryFs paths through a symlinked directory", () => {
  it("writeFile creates the file in the real directory", async () => {
    const fs = await setup();

    await fs.writeFile("/lnk/a.txt", "a");

    expect(await fs.readFile("/real/dir/a.txt")).toBe("a");
    expect(await fs.readdir("/real/dir")).toEqual(["a.txt", "f.txt"]);
    expect(orphans(fs)).toEqual([]);
  });

  it("appendFile creates and extends the file in the real directory", async () => {
    const fs = await setup();

    await fs.appendFile("/lnk/a.txt", "a");
    await fs.appendFile("/lnk/f.txt", "+more");

    expect(await fs.readFile("/real/dir/a.txt")).toBe("a");
    expect(await fs.readFile("/real/dir/f.txt")).toBe("old+more");
    expect(orphans(fs)).toEqual([]);
  });

  it("mkdir creates the directory in the real directory", async () => {
    const fs = await setup();

    await fs.mkdir("/lnk/sub");
    await fs.mkdir("/lnk/deep/er", { recursive: true });

    expect((await fs.stat("/real/dir/sub")).isDirectory).toBe(true);
    expect((await fs.stat("/real/dir/deep/er")).isDirectory).toBe(true);
    expect(orphans(fs)).toEqual([]);
  });

  it("rm removes the real file", async () => {
    const fs = await setup();

    await fs.rm("/lnk/f.txt");

    expect(await fs.exists("/real/dir/f.txt")).toBe(false);
    expect(await fs.readdir("/real/dir")).toEqual([]);
  });

  it("mv renames within and into the real directory", async () => {
    const fs = await setup();
    await fs.writeFile("/outside.txt", "outside");

    await fs.mv("/lnk/f.txt", "/lnk/g.txt");
    await fs.mv("/outside.txt", "/lnk/moved.txt");

    expect(await fs.readdir("/real/dir")).toEqual(["g.txt", "moved.txt"]);
    expect(await fs.readFile("/real/dir/g.txt")).toBe("old");
    expect(await fs.readFile("/real/dir/moved.txt")).toBe("outside");
    expect(orphans(fs)).toEqual([]);
  });

  it("cp copies into the real directory", async () => {
    const fs = await setup();

    await fs.cp("/lnk/f.txt", "/lnk/copy.txt");

    expect(await fs.readFile("/real/dir/copy.txt")).toBe("old");
    expect(orphans(fs)).toEqual([]);
  });

  it("preserves a moved directory's identity when replacing an empty one", async () => {
    const fs = await setup();
    await fs.mkdir("/src");
    await fs.chmod("/src", 0o700);
    await fs.mkdir("/real/dir/empty");
    const source = await fs.stat("/src");

    await fs.mv("/src", "/lnk/empty");

    expect(await fs.stat("/real/dir/empty")).toEqual(source);
    expect(await fs.exists("/src")).toBe(false);
  });

  it("chmod changes the real file", async () => {
    const fs = await setup();

    await fs.chmod("/lnk/f.txt", 0o600);

    expect((await fs.stat("/real/dir/f.txt")).mode).toBe(0o600);
  });

  it("symlink and link create their entry in the real directory", async () => {
    const fs = await setup();

    await fs.symlink("f.txt", "/lnk/soft");
    await fs.link("/lnk/f.txt", "/lnk/hard");

    expect(await fs.readlink("/real/dir/soft")).toBe("f.txt");
    expect(await fs.readFile("/real/dir/hard")).toBe("old");
    expect(orphans(fs)).toEqual([]);
  });

  it("readdir and readlink resolve the directory", async () => {
    const fs = await setup();
    await fs.mkdir("/real/dir/sub");
    await fs.writeFile("/real/dir/sub/x.txt", "x");
    await fs.symlink("x.txt", "/real/dir/sub/inner");

    expect(await fs.readdir("/lnk/sub")).toEqual(["inner", "x.txt"]);
    expect(await fs.readlink("/lnk/sub/inner")).toBe("x.txt");
  });
});

describe("InMemoryFs paths that end in a symlink", () => {
  it("rm and mv act on the link itself", async () => {
    const fs = await setup();

    await fs.mv("/flnk", "/renamed");
    await fs.rm("/lnk");

    expect(await fs.readlink("/renamed")).toBe("/real/dir/f.txt");
    expect(await fs.exists("/lnk")).toBe(false);
    expect(await fs.readFile("/real/dir/f.txt")).toBe("old");
  });
});

describe("InMemoryFs symlinks whose target is not a plain directory path", () => {
  it("follows a target that goes through another symlink", async () => {
    const fs = await setup();
    await fs.symlink("/real", "/alias");
    await fs.symlink("/alias/dir", "/chain");

    await fs.writeFile("/chain/a.txt", "a");

    expect(await fs.readFile("/chain/f.txt")).toBe("old");
    expect(await fs.readFile("/real/dir/a.txt")).toBe("a");
    expect(await fs.readdir("/chain")).toEqual(["a.txt", "f.txt"]);
    expect(
      fs.getAllPaths().filter((path) => path.startsWith("/alias/")),
    ).toEqual([]);
  });

  it("follows a relative target that leads to the root", async () => {
    const fs = await setup();
    await fs.symlink("..", "/real/up");

    await fs.writeFile("/real/up/x.txt", "x");

    expect(await fs.readFile("/x.txt")).toBe("x");
    expect(await fs.readdir("/")).toContain("x.txt");
    expect(fs.getAllPaths().filter((path) => path.startsWith("//"))).toEqual(
      [],
    );
  });

  it("allows 40 symlink hops but rejects the next one", async () => {
    const fs = new InMemoryFs({ "/real/file": "content" });
    for (let i = 0; i < 40; i++) {
      await fs.symlink(i === 0 ? "/real" : `/link${i - 1}`, `/link${i}`);
    }
    await fs.symlink("/link39", "/overflow");

    expect(await fs.readFile("/link39/file")).toBe("content");
    await expect(fs.readFile("/overflow/file")).rejects.toThrow("ELOOP:");
  });

  it("writeFileLazy creates the file in the real directory", async () => {
    const fs = await setup();

    fs.writeFileLazy("/lnk/lazy.txt", () => "lazy");

    expect(await fs.readFile("/real/dir/lazy.txt")).toBe("lazy");
    expect(orphans(fs)).toEqual([]);
  });

  it.each([
    ["/missing/../safe", "ENOENT"],
    ["/missing/child/../../safe", "ENOENT"],
    ["/file/../safe", "ENOTDIR"],
    ["/file/child/../../safe", "ENOTDIR"],
    ["file/../safe", "ENOTDIR"],
  ])("rejects target %s before resolving ..", async (target, code) => {
    const fs = new InMemoryFs({ "/safe/value": "safe", "/file": "file" });
    await fs.symlink(target, "/alias");

    await expect(fs.readFile("/alias/value")).rejects.toThrow(`${code}:`);
    await expect(fs.writeFile("/alias/value", "changed")).rejects.toThrow(
      `${code}:`,
    );
    expect(await fs.readFile("/safe/value")).toBe("safe");
    expect(await fs.exists("/alias/value")).toBe(false);
  });

  it("validates components reached through nested symlink targets", async () => {
    const fs = new InMemoryFs({ "/safe/value": "safe" });
    await fs.symlink("/missing", "/broken");
    await fs.symlink("/broken/../safe", "/alias");

    await expect(fs.writeFile("/alias/value", "changed")).rejects.toThrow(
      "ENOENT:",
    );
    expect(await fs.readFile("/safe/value")).toBe("safe");
  });

  it("allows existing directories before .. and creates ordinary parents", async () => {
    const fs = await setup();
    await fs.symlink("/real/dir/../dir", "/alias");

    await fs.writeFile("/alias/new/deep/file", "through alias");
    await fs.writeFile("/new/deep/file", "plain path");

    expect(await fs.readFile("/real/dir/new/deep/file")).toBe("through alias");
    expect(await fs.readFile("/new/deep/file")).toBe("plain path");
  });

  it.each([
    ["/missing", "ENOENT"],
    ["/missing/deep", "ENOENT"],
    ["/file", "ENOTDIR"],
    ["/file/deep", "ENOTDIR"],
    ["", "ENOENT"],
  ])("rejects traversal through target %j", async (target, code) => {
    const fs = new InMemoryFs({ "/file": "keep" });
    await fs.symlink(target, "/alias");
    const paths = fs.getAllPaths();

    await expect(fs.writeFile("/alias/deep/new", "new")).rejects.toThrow(
      `${code}:`,
    );
    await expect(
      fs.createExclusive("/alias/deep/new", { mode: 0o600 }),
    ).rejects.toThrow(`${code}:`);
    expect(fs.getAllPaths()).toEqual(paths);
    expect(await fs.readFile("/file")).toBe("keep");
  });

  it.each([
    ["/file/.", "ENOTDIR"],
    ["/file/", "ENOTDIR"],
    ["/missing/.", "ENOENT"],
    ["/missing/", "ENOENT"],
  ])("requires a directory for target %s", async (target, code) => {
    const fs = new InMemoryFs({ "/file": "keep" });
    await fs.symlink(target, "/alias");

    await expect(fs.stat("/alias")).rejects.toThrow(`${code}:`);
    expect(await fs.readFile("/file")).toBe("keep");
  });

  it.each([
    false,
    true,
  ])("keeps final symlink collisions exclusive (directory=%s)", async (directory) => {
    const fs = new InMemoryFs({ "/real/victim": "keep" });
    await fs.symlink("/real", "/alias");
    await fs.symlink("/real/victim", "/real/taken");

    await expect(
      fs.createExclusive("/alias/taken", { directory, mode: 0o600 }),
    ).rejects.toThrow("EEXIST:");
    expect(await fs.readlink("/real/taken")).toBe("/real/victim");
    expect(await fs.readFile("/real/victim")).toBe("keep");
  });
});
