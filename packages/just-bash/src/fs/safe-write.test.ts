import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bash } from "../Bash.js";
import { ExecutionAbortedError } from "../interpreter/errors.js";
import { InMemoryFs } from "./in-memory-fs/in-memory-fs.js";
import type { IFileSystem } from "./interface.js";
import { MountableFs } from "./mountable-fs/mountable-fs.js";
import { OverlayFs } from "./overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "./read-write-fs/read-write-fs.js";
import { writeFileReplacingSymlink } from "./safe-write.js";
import { compareFileIdentity } from "./traversal.js";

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

  it.skipIf(process.platform === "win32")(
    "handles symlink-to-directory, broken outside symlinks, concurrent races, and sort -o safely",
    async () => {
      const base = makeTempDir("jb-safe-write-c5-");
      const canonicalBase = fs.realpathSync.native(base);
      const sandbox = nodePath.join(base, "sandbox");
      const outside = nodePath.join(base, "outside");
      fs.mkdirSync(sandbox, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const secretPath = nodePath.join(outside, "secret.txt");
      const hlOutside = nodePath.join(outside, "hl.txt");
      fs.writeFileSync(secretPath, "KEEP_OUTSIDE");
      fs.writeFileSync(hlOutside, "HL_OUTSIDE\n");
      fs.writeFileSync(nodePath.join(sandbox, "in.txt"), "c\na\nb\n");
      fs.writeFileSync(nodePath.join(sandbox, "target.txt"), "KEEP_TARGET\n");
      fs.mkdirSync(nodePath.join(sandbox, "existing_dir"));
      fs.linkSync(hlOutside, nodePath.join(sandbox, "hl.txt"));
      fs.symlinkSync("target.txt", nodePath.join(sandbox, "sym_in"));
      fs.symlinkSync("existing_dir", nodePath.join(sandbox, "sym_to_dir"));
      fs.symlinkSync(
        "../outside/new_outside.txt",
        nodePath.join(sandbox, "sym_broken_out"),
      );

      const rw = new ReadWriteFs({ root: sandbox, allowSymlinks: true });

      // Symlink to directory & broken outside symlink are unlinked and replaced safely
      await writeFileReplacingSymlink(rw, "/sym_to_dir", "file-now");
      expect(await rw.readFile("/sym_to_dir")).toBe("file-now");
      expect((await rw.stat("/existing_dir")).isDirectory).toBe(true);

      await writeFileReplacingSymlink(rw, "/sym_broken_out", "safe-in-root");
      expect(fs.existsSync(nodePath.join(outside, "new_outside.txt"))).toBe(
        false,
      );

      // sort -o replaces symlinks without clobbering target, preserves hardlink CoW, and handles write errors cleanly
      const bash = new Bash({ fs: rw, cwd: "/" });
      const lstat = vi.spyOn(rw, "lstat");
      try {
        const sortSym = await bash.exec("sort -o /sym_in /in.txt");
        expect(sortSym).toMatchObject({ exitCode: 0, stderr: "", stdout: "" });
        // The fallback would call lstat as a separate filesystem operation.
        expect(lstat).not.toHaveBeenCalledWith("/sym_in");
      } finally {
        lstat.mockRestore();
      }
      expect(await rw.readFile("/target.txt")).toBe("KEEP_TARGET\n");
      expect(await rw.readFile("/sym_in")).toBe("a\nb\nc\n");
      expect((await rw.lstat("/sym_in")).isSymbolicLink).toBe(false);

      const sortDir = await bash.exec("sort -o /existing_dir /in.txt");
      expect(sortDir.exitCode).toBe(2);
      expect(sortDir.stderr).not.toContain(base);
      expect(sortDir.stderr).not.toContain(canonicalBase);

      await bash.exec("sort -o /hl.txt /hl.txt");
      expect(fs.readFileSync(hlOutside, "utf8")).toBe("HL_OUTSIDE\n");

      // Concurrent writeFileReplacingSymlink + symlink/rm/readFile wave never modifies outside secret
      const tasks: Array<Promise<void>> = [];
      for (let i = 0; i < 40; i++) {
        tasks.push(
          writeFileReplacingSymlink(rw, "/racy", `w${i}`).catch(
            () => undefined,
          ),
        );
        tasks.push(
          rw.symlink("../outside/secret.txt", "/racy").catch(() => undefined),
        );
        tasks.push(rw.rm("/racy", { force: true }).catch(() => undefined));
        tasks.push(
          rw.readFile("/racy").then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      await Promise.all(tasks);
      expect(fs.readFileSync(secretPath, "utf8")).toBe("KEEP_OUTSIDE");
    },
  );

  it("propagates fatal ExecutionAbortedError through traversal.ts and MountableFs catch blocks", async () => {
    const base = new InMemoryFs({ "/a": "1" });
    const abortingFs: IFileSystem = {
      readFile: base.readFile.bind(base),
      readFileBuffer: base.readFileBuffer.bind(base),
      writeFile: base.writeFile.bind(base),
      appendFile: base.appendFile.bind(base),
      exists: base.exists.bind(base),
      stat: async () => {
        throw new ExecutionAbortedError("aborted stat");
      },
      lstat: async () => {
        throw new ExecutionAbortedError("aborted lstat");
      },
      mkdir: base.mkdir.bind(base),
      readdir: async () => ["x"],
      rm: base.rm.bind(base),
      cp: base.cp.bind(base),
      mv: base.mv.bind(base),
      resolvePath: base.resolvePath.bind(base),
      getAllPaths: base.getAllPaths.bind(base),
      chmod: base.chmod.bind(base),
      symlink: base.symlink.bind(base),
      link: base.link.bind(base),
      readlink: base.readlink.bind(base),
      realpath: async () => {
        throw new ExecutionAbortedError("aborted realpath");
      },
      utimes: base.utimes.bind(base),
    };

    await expect(compareFileIdentity(abortingFs, "/a", "/b")).rejects.toThrow(
      ExecutionAbortedError,
    );

    const mfs = new MountableFs({
      base: new InMemoryFs(),
      mounts: [{ mountPoint: "/f", filesystem: abortingFs }],
    });
    await expect(mfs.stat("/f")).rejects.toThrow(ExecutionAbortedError);
    await expect(mfs.lstat("/f")).rejects.toThrow(ExecutionAbortedError);
    await expect(mfs.readdirWithFileTypes("/f")).rejects.toThrow(
      ExecutionAbortedError,
    );
  });

  it("uses single-lock atomic symlink replacement on ReadWriteFs and MountableFs under concurrency", async () => {
    const base = makeTempDir("atomic-rw-");
    const sandbox = nodePath.join(base, "sandbox");
    const outside = nodePath.join(base, "outside");
    fs.mkdirSync(sandbox, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideSecret = nodePath.join(outside, "secret.txt");
    fs.writeFileSync(outsideSecret, "OUTSIDE_ATOMIC_SECRET");
    fs.writeFileSync(nodePath.join(sandbox, "target.txt"), "INSIDE_TARGET");

    // allowSymlinks: true — direct ReadWriteFs and MountableFs routing both stay atomic under concurrent symlink races
    const rw = new ReadWriteFs({ root: sandbox, allowSymlinks: true });
    const mfs = new MountableFs({
      base: new InMemoryFs(),
      mounts: [{ mountPoint: "/rw", filesystem: rw }],
    });

    const tasks: Array<Promise<void>> = [];
    for (let i = 0; i < 20; i++) {
      tasks.push(
        rw.symlink("/target.txt", "/race_slot").catch(() => undefined),
      );
      tasks.push(
        writeFileReplacingSymlink(rw, "/race_slot", `rw-${i}`).catch(
          () => undefined,
        ),
      );
      tasks.push(
        writeFileReplacingSymlink(mfs, "/rw/race_slot", `mfs-${i}`).catch(
          () => undefined,
        ),
      );
    }
    await Promise.all(tasks);
    expect(await rw.readFile("/target.txt")).toBe("INSIDE_TARGET");
    expect(fs.readFileSync(outsideSecret, "utf8")).toBe(
      "OUTSIDE_ATOMIC_SECRET",
    );

    // MountableFs mounting ReadWriteFs rejects mount-point & trailing-slash writes with EISDIR
    await expect(writeFileReplacingSymlink(mfs, "/rw", "bad")).rejects.toThrow(
      "EISDIR",
    );
    await expect(
      writeFileReplacingSymlink(mfs, "/rw/slot/", "bad"),
    ).rejects.toThrow("EISDIR");

    // allowSymlinks: false — must still reject pre-existing symlinks with EACCES via both ReadWriteFs and MountableFs
    fs.symlinkSync("target.txt", nodePath.join(sandbox, "blocked_sym"));
    const rwNoSym = new ReadWriteFs({ root: sandbox, allowSymlinks: false });
    const mfsNoSym = new MountableFs({
      base: new InMemoryFs(),
      mounts: [{ mountPoint: "/rw", filesystem: rwNoSym }],
    });
    await expect(
      writeFileReplacingSymlink(rwNoSym, "/blocked_sym", "new"),
    ).rejects.toThrow("EACCES");
    await expect(
      writeFileReplacingSymlink(mfsNoSym, "/rw/blocked_sym", "new"),
    ).rejects.toThrow("EACCES");
    expect(
      fs.lstatSync(nodePath.join(sandbox, "blocked_sym")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.readFileSync(nodePath.join(sandbox, "target.txt"), "utf8")).toBe(
      "INSIDE_TARGET",
    );
  });
});
