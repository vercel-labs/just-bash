import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";
import { writeFileReplacingSymlink } from "./safe-write.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("writeFileReplacingSymlink", () => {
  it("replaces a pre-existing symlink on InMemoryFs without clobbering its target", async () => {
    const mem = new InMemoryFs({ "/target.txt": "original" });
    await mem.symlink("/target.txt", "/link.txt");

    await writeFileReplacingSymlink(mem, "/link.txt", "replacement");

    expect(await mem.readFile("/target.txt")).toBe("original");
    expect(await mem.readFile("/link.txt")).toBe("replacement");
    expect((await mem.lstat("/link.txt")).isSymbolicLink).toBe(false);
    expect((await mem.lstat("/link.txt")).isFile).toBe(true);
  });

  it("replaces a broken symlink and supports explicit encodings", async () => {
    const mem = new InMemoryFs();
    await mem.symlink("/missing.txt", "/broken.bin");

    await writeFileReplacingSymlink(
      mem,
      "/broken.bin",
      Buffer.from("hello").toString("base64"),
      "base64",
    );

    expect(await mem.readFile("/broken.bin")).toBe("hello");
    expect((await mem.lstat("/broken.bin")).isSymbolicLink).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "replaces in-root and out-of-root symlinks on ReadWriteFs without modifying targets",
    async () => {
      const base = makeTempDir("jb-safe-write-rw-");
      const sandbox = nodePath.join(base, "sandbox");
      const outside = nodePath.join(base, "outside");
      fs.mkdirSync(sandbox, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const secretPath = nodePath.join(outside, "secret.txt");
      fs.writeFileSync(secretPath, "KEEP_OUTSIDE");
      fs.writeFileSync(nodePath.join(sandbox, "inside.txt"), "KEEP_INSIDE");
      fs.symlinkSync("inside.txt", nodePath.join(sandbox, "sym_in"));
      fs.symlinkSync(
        "../outside/secret.txt",
        nodePath.join(sandbox, "sym_out"),
      );

      const rw = new ReadWriteFs({ root: sandbox, allowSymlinks: true });
      await writeFileReplacingSymlink(rw, "/sym_in", "replaced-in");
      await writeFileReplacingSymlink(rw, "/sym_out", "replaced-out");

      expect(await rw.readFile("/inside.txt")).toBe("KEEP_INSIDE");
      expect(await rw.readFile("/sym_in")).toBe("replaced-in");
      expect((await rw.lstat("/sym_in")).isSymbolicLink).toBe(false);
      expect(fs.readFileSync(secretPath, "utf8")).toBe("KEEP_OUTSIDE");
      expect(await rw.readFile("/sym_out")).toBe("replaced-out");
      expect((await rw.lstat("/sym_out")).isSymbolicLink).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "still rejects symlinks when ReadWriteFs has allowSymlinks: false and rejects readOnly OverlayFs",
    async () => {
      const base = makeTempDir("jb-safe-write-pol-");
      fs.writeFileSync(nodePath.join(base, "inside.txt"), "orig");
      fs.symlinkSync("inside.txt", nodePath.join(base, "sym_in"));

      const rwNoSym = new ReadWriteFs({ root: base, allowSymlinks: false });
      await expect(
        writeFileReplacingSymlink(rwNoSym, "/sym_in", "blocked"),
      ).rejects.toThrow("EACCES");
      expect(fs.readFileSync(nodePath.join(base, "inside.txt"), "utf8")).toBe(
        "orig",
      );

      const ovRo = new OverlayFs({
        root: base,
        mountPoint: "/",
        readOnly: true,
        allowSymlinks: true,
      });
      await expect(
        writeFileReplacingSymlink(ovRo, "/sym_in", "blocked"),
      ).rejects.toThrow("EROFS");
    },
  );

  it("replaces symlinks across MountableFs mount boundaries without clobbering targets", async () => {
    const mfs = new MountableFs({
      base: new InMemoryFs({ "/target.txt": "keep" }),
      mounts: [
        {
          mountPoint: "/mnt",
          filesystem: new InMemoryFs({ "/inner.txt": "keep-inner" }),
        },
      ],
    });
    await mfs.symlink("/inner.txt", "/mnt/link.txt");

    await writeFileReplacingSymlink(mfs, "/mnt/link.txt", "new-mnt");

    expect(await mfs.readFile("/mnt/inner.txt")).toBe("keep-inner");
    expect(await mfs.readFile("/mnt/link.txt")).toBe("new-mnt");
    expect((await mfs.lstat("/mnt/link.txt")).isSymbolicLink).toBe(false);
  });
});
