import { describe, expect, it } from "vitest";
import { InMemoryFs } from "./in-memory-fs.js";

describe("InMemoryFs symlink path regressions", () => {
  it("does not replace a directory when writing materialized or lazy files", async () => {
    const fs = new InMemoryFs({ "/real/dir/keep": "keep" });
    await fs.symlink("/real", "/alias");

    expect(() => fs.writeFileSync("/alias/dir", "sync")).toThrow("EISDIR:");
    expect(() => fs.writeFileLazy("/alias/dir", () => "lazy")).toThrow(
      "EISDIR:",
    );
    expect(() => fs.writeFileSync("/", "root")).toThrow("EISDIR:");
    await expect(fs.writeFile("/alias/dir", "async")).rejects.toThrow(
      "EISDIR:",
    );
    await expect(fs.appendFile("/alias/dir", "append")).rejects.toThrow(
      "EISDIR:",
    );
    expect(await fs.readdir("/real/dir")).toEqual(["keep"]);
    expect(await fs.readFile("/real/dir/keep")).toBe("keep");
  });

  it.each([
    "cp",
    "mv",
  ] as const)("does not %s a file over a directory through an alias", async (operation) => {
    const fs = new InMemoryFs({
      "/source": "source",
      "/real/dir/keep": "keep",
    });
    await fs.symlink("/real", "/alias");

    await expect(fs[operation]("/source", "/alias/dir")).rejects.toThrow(
      "EISDIR:",
    );
    expect(await fs.readFile("/source")).toBe("source");
    expect(await fs.readdir("/real/dir")).toEqual(["keep"]);
    expect(await fs.readFile("/real/dir/keep")).toBe("keep");
  });

  it.each([
    "cp",
    "mv",
  ] as const)("does not %s a symlink over a directory", async (operation) => {
    const fs = new InMemoryFs({ "/dir/keep": "keep" });
    await fs.symlink("/target", "/source");

    await expect(fs[operation]("/source", "/dir")).rejects.toThrow("EISDIR:");
    expect(await fs.readlink("/source")).toBe("/target");
    expect(await fs.readFile("/dir/keep")).toBe("keep");
  });

  it.each([
    "/victim",
    "/missing",
    "/alias",
  ])("does not move a directory through a final symlink to %s", async (target) => {
    const fs = new InMemoryFs({ "/src/f": "source", "/victim/f": "victim" });
    await fs.symlink(target, "/alias");

    await expect(fs.mv("/src", "/alias")).rejects.toThrow("ENOTDIR:");
    expect(await fs.readFile("/src/f")).toBe("source");
    expect(await fs.readFile("/victim/f")).toBe("victim");
    expect(await fs.readlink("/alias")).toBe(target);
    expect(await fs.exists("/missing")).toBe(false);
  });

  it("releases quota when a copied symlink replaces the last file reference", async () => {
    const fs = new InMemoryFs(undefined, { maxTotalBytes: 8 });
    await fs.writeFile("/real/dest", "12345678");
    await fs.symlink("/real", "/alias");
    await fs.symlink("/target", "/source");

    await fs.cp("/source", "/alias/dest");

    expect(await fs.readlink("/real/dest")).toBe("/target");
    await expect(fs.writeFile("/other", "12345678")).resolves.toBeUndefined();
    expect(await fs.readFile("/other")).toBe("12345678");
  });

  it("keeps quota reserved while another hard link retains replaced content", async () => {
    const fs = new InMemoryFs(undefined, { maxTotalBytes: 8 });
    await fs.writeFile("/dest", "12345678");
    await fs.link("/dest", "/hard-link");
    await fs.symlink("/target", "/source");

    await fs.cp("/source", "/dest");
    await expect(fs.writeFile("/other", "x")).rejects.toThrow("ENOSPC:");
    expect(await fs.readFile("/hard-link")).toBe("12345678");
    await fs.rm("/hard-link");
    await expect(fs.writeFile("/other", "12345678")).resolves.toBeUndefined();
  });

  it("checks for a missing source before treating an alias move as a no-op", async () => {
    const fs = new InMemoryFs({ "/real/file": "content" });
    await fs.symlink("/real", "/alias");

    await expect(fs.mv("/alias/missing", "/real/missing")).rejects.toThrow(
      "ENOENT: no such file or directory, mv '/alias/missing'",
    );
    await expect(fs.mv("/alias/file", "/real/file")).resolves.toBeUndefined();
    expect(await fs.readFile("/real/file")).toBe("content");
  });

  it("rejects a file copy onto itself through a directory alias", async () => {
    const fs = new InMemoryFs({ "/real/file": "content" });
    await fs.symlink("/real", "/alias");
    const original = await fs.stat("/real/file");

    await expect(fs.cp("/alias/file", "/real/file")).rejects.toThrow(
      "EINVAL: cannot copy '/alias/file' onto itself, '/real/file'",
    );
    expect(await fs.stat("/real/file")).toEqual(original);
    expect(await fs.readFile("/real/file")).toBe("content");
  });

  it("rejects copying a file onto a hard link to the same entry", async () => {
    const fs = new InMemoryFs({ "/source": "content" });
    await fs.link("/source", "/hard-link");
    const original = await fs.stat("/source");

    await expect(fs.cp("/source", "/hard-link")).rejects.toThrow(
      "EINVAL: cannot copy '/source' onto itself, '/hard-link'",
    );
    expect((await fs.stat("/hard-link")).identity).toBe(original.identity);
    expect(await fs.readFile("/source")).toBe("content");
    expect(await fs.readFile("/hard-link")).toBe("content");
  });

  it("rejects copying a symlink onto itself through a directory alias", async () => {
    const fs = new InMemoryFs();
    await fs.symlink("/target", "/real/link");
    await fs.symlink("/real", "/alias");

    await expect(fs.cp("/alias/link", "/real/link")).rejects.toThrow(
      "EINVAL: cannot copy '/alias/link' onto itself, '/real/link'",
    );
    expect(await fs.readlink("/real/link")).toBe("/target");
  });

  it.each([
    "/src",
    "/src/sub",
  ])("rejects recursive copies through an alias to %s before changing files", async (target) => {
    const fs = new InMemoryFs({ "/src/f": "source", "/src/sub/f": "keep" });
    await fs.symlink(target, "/alias");
    const original = await fs.stat("/src/f");

    await expect(fs.cp("/src", "/alias", { recursive: true })).rejects.toThrow(
      "cannot copy '/src' into itself",
    );
    expect(await fs.stat("/src/f")).toEqual(original);
    expect(await fs.readFile("/src/sub/f")).toBe("keep");
  });

  it("allows recursive copies through an unrelated destination symlink", async () => {
    const fs = new InMemoryFs({ "/src/f": "source", "/dest/keep": "keep" });
    await fs.symlink("/dest", "/alias");

    await fs.cp("/src", "/alias", { recursive: true });

    expect(await fs.readFile("/dest/f")).toBe("source");
    expect(await fs.readFile("/dest/keep")).toBe("keep");
    expect(await fs.readlink("/alias")).toBe("/dest");
  });

  it.each([
    "/missing",
    "/victim",
  ])("does not copy directories through a destination symlink to %s", async (target) => {
    const fs = new InMemoryFs({ "/src/f": "source", "/victim": "keep" });
    await fs.mkdir("/empty");
    await fs.symlink(target, "/alias");
    const paths = fs.getAllPaths();

    for (const source of ["/empty", "/src"]) {
      await expect(
        fs.cp(source, "/alias", { recursive: true }),
      ).rejects.toThrow("EEXIST:");
    }
    expect(fs.getAllPaths()).toEqual(paths);
    expect(await fs.readFile("/victim")).toBe("keep");
  });

  it("rejects moving a directory onto a file through an alias", async () => {
    const fs = new InMemoryFs({ "/src/f": "source", "/dest/file": "keep" });
    await fs.symlink("/dest", "/alias");

    await expect(fs.mv("/src", "/alias/file")).rejects.toThrow("ENOTDIR:");
    expect(await fs.readFile("/src/f")).toBe("source");
    expect(await fs.readFile("/dest/file")).toBe("keep");
  });

  it("does not merge a moved directory into a non-empty destination", async () => {
    const fs = new InMemoryFs({ "/src/f": "source", "/dest/src/f": "keep" });
    await fs.symlink("/dest", "/alias");

    await expect(fs.mv("/src", "/alias/src")).rejects.toThrow("ENOTEMPTY:");
    expect(await fs.readFile("/src/f")).toBe("source");
    expect(await fs.readFile("/dest/src/f")).toBe("keep");
  });

  it("keeps both names when moving a file onto its hard link", async () => {
    const fs = new InMemoryFs(
      { "/real/source": "12345678" },
      { maxTotalBytes: 8 },
    );
    await fs.link("/real/source", "/real/hard");
    await fs.symlink("/real", "/alias");

    await fs.mv("/alias/source", "/real/hard");

    expect(await fs.readFile("/real/source")).toBe("12345678");
    expect(await fs.readFile("/real/hard")).toBe("12345678");
    await expect(fs.writeFile("/other", "x")).rejects.toThrow("ENOSPC:");
  });

  it("ignores missing and non-directory symlink parents with force, but not loops", async () => {
    const fs = new InMemoryFs({ "/file": "keep" });
    await fs.symlink("/missing", "/dangling");
    await fs.symlink("/file", "/notdir");
    await fs.symlink("/loop", "/loop");
    const paths = fs.getAllPaths();

    await expect(
      fs.rm("/dangling/child", { force: true }),
    ).resolves.toBeUndefined();
    await expect(fs.rm("/dangling/child")).rejects.toThrow("ENOENT:");
    await expect(
      fs.rm("/notdir/child", { force: true }),
    ).resolves.toBeUndefined();
    await expect(fs.rm("/notdir/child")).rejects.toThrow("ENOTDIR:");
    await expect(fs.rm("/loop/child", { force: true })).rejects.toThrow(
      "ELOOP:",
    );
    expect(fs.getAllPaths()).toEqual(paths);
  });

  it("resolves a target with many components without argument spread", async () => {
    const fs = new InMemoryFs({ "/target": "content" });
    await fs.symlink(`/${"./".repeat(200_000)}target`, "/long");

    expect(await fs.readFile("/long")).toBe("content");
  });

  it.each([
    ["write", (fs: InMemoryFs) => fs.writeFile("/loop/file", "x")],
    [
      "write",
      async (fs: InMemoryFs) => fs.writeFileLazy("/loop/file", () => "x"),
    ],
    ["append", (fs: InMemoryFs) => fs.appendFile("/loop/file", "x")],
    ["mkdir", (fs: InMemoryFs) => fs.mkdir("/loop/file")],
    ["rm", (fs: InMemoryFs) => fs.rm("/loop/file")],
    ["cp", (fs: InMemoryFs) => fs.cp("/source", "/loop/file")],
    ["mv", (fs: InMemoryFs) => fs.mv("/source", "/loop/file")],
    ["chmod", (fs: InMemoryFs) => fs.chmod("/loop/file", 0o600)],
    ["symlink", (fs: InMemoryFs) => fs.symlink("/target", "/loop/file")],
    ["link", (fs: InMemoryFs) => fs.link("/loop/file", "/new")],
    ["readlink", (fs: InMemoryFs) => fs.readlink("/loop/file")],
    ["lstat", (fs: InMemoryFs) => fs.lstat("/loop/file")],
    ["stat", (fs: InMemoryFs) => fs.stat("/loop/file")],
    ["open", (fs: InMemoryFs) => fs.readFile("/loop/file")],
    ["scandir", (fs: InMemoryFs) => fs.readdir("/loop/file")],
    ["realpath", (fs: InMemoryFs) => fs.realpath("/loop/file")],
    [
      "utimes",
      (fs: InMemoryFs) => fs.utimes("/loop/file", new Date(), new Date()),
    ],
  ] as const)("reports %s for a symlink loop", async (syscall, operation) => {
    const fs = new InMemoryFs({ "/source": "content" });
    await fs.symlink("/loop", "/loop");

    await expect(operation(fs)).rejects.toThrow(
      `ELOOP: too many levels of symbolic links, ${syscall} '/loop/file'`,
    );
  });

  it.each([
    [false, "open"],
    [true, "mkdir"],
  ] as const)("reports %s createExclusive loop as %s", async (directory, syscall) => {
    const fs = new InMemoryFs();
    await fs.symlink("/loop", "/loop");

    await expect(
      fs.createExclusive("/loop/file", { directory, mode: 0o600 }),
    ).rejects.toThrow(
      `ELOOP: too many levels of symbolic links, ${syscall} '/loop'`,
    );
  });
});
