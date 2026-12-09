import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadWriteFs } from "./read-write-fs.js";

describe.skipIf(process.platform === "win32")(
  "ReadWriteFs pre-rename symlink validation in mv",
  () => {
    let workDir: string;
    let root: string;
    let outsideDir: string;
    let secretFile: string;
    const secretValue = "OUTSIDE-SECRET-VALUE-9f3c2a";

    beforeEach(() => {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-mv-symlink-"));
      root = path.join(workDir, "root");
      outsideDir = path.join(workDir, "outside");
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      secretFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(secretFile, `${secretValue}\n`);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(workDir, { recursive: true, force: true });
    });

    it("rejects moving a directory with an escaping symlink before calling rename", async () => {
      fs.mkdirSync(path.join(root, "P"));
      fs.symlinkSync("../../outside", path.join(root, "P", "e"));
      const rwfs = new ReadWriteFs({ root });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/P", "/d")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, "P"))).toBe(true);
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });

    it("rejects moving a directory whose relative symlink would escape at destination depth before calling rename", async () => {
      fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
      fs.symlinkSync("../..", path.join(root, "a", "b", "e"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/a/b", "/d")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, "a", "b", "e"))).toBe(true);
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });

    it("rejects moving a directory containing a multi-hop link/.. chain that escapes root before calling rename", async () => {
      fs.mkdirSync(path.join(root, "a", "b", "sub"), { recursive: true });
      fs.symlinkSync("..", path.join(root, "a", "b", "up"));
      fs.symlinkSync("../up/..", path.join(root, "a", "b", "sub", "escape"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/a/b", "/d")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, "a", "b", "sub", "escape"))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });

    it("rejects moving a directory containing a dangling multi-hop link/.. chain before calling rename", async () => {
      fs.mkdirSync(path.join(root, "a", "b", "sub"), { recursive: true });
      fs.symlinkSync("..", path.join(root, "a", "b", "up"));
      fs.symlinkSync(
        "../up/../outside/nonexistent",
        path.join(root, "a", "b", "sub", "escape"),
      );
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/a/b", "/d")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(
        fs
          .lstatSync(path.join(root, "a", "b", "sub", "escape"))
          .isSymbolicLink(),
      ).toBe(true);
      expect(fs.existsSync(path.join(root, "d"))).toBe(false);
    });

    it("rejects moving a single link/.. symlink onto an existing file without overwriting it", async () => {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.mkdirSync(path.join(root, "d"), { recursive: true });
      fs.symlinkSync("..", path.join(root, "d", "up"));
      fs.writeFileSync(path.join(root, "d", "target"), "KEEP-ME");
      fs.symlinkSync("up/..", path.join(root, "src", "escape"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/src/escape", "/d/target")).rejects.toThrow(
        "EACCES",
      );

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(root, "d", "target"), "utf8")).toBe(
        "KEEP-ME",
      );
    });

    it("preserves an existing destination when moving a symlink whose target traverses .. through a regular file", async () => {
      fs.writeFileSync(path.join(root, "file"), "plain");
      fs.writeFileSync(path.join(root, "dest"), "KEEP-ME");
      fs.symlinkSync("file/..", path.join(root, "src"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/src", "/dest")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(root, "dest"), "utf8")).toBe("KEEP-ME");
      expect(fs.lstatSync(path.join(root, "src")).isSymbolicLink()).toBe(true);
    });

    it("preserves an existing destination when moving a symlink whose target has a trailing slash on a regular file", async () => {
      fs.writeFileSync(path.join(root, "file"), "plain");
      fs.writeFileSync(path.join(root, "dest"), "KEEP-ME");
      fs.symlinkSync("file/", path.join(root, "src"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/src", "/dest")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(root, "dest"), "utf8")).toBe("KEEP-ME");
      expect(fs.lstatSync(path.join(root, "src")).isSymbolicLink()).toBe(true);
    });

    it("preserves an existing destination when moving a symlink whose target already uses 40 symlink hops", async () => {
      fs.writeFileSync(path.join(root, "leaf"), "ok");
      fs.symlinkSync("leaf", path.join(root, "hop0"));
      for (let i = 1; i < 40; i++) {
        fs.symlinkSync(`hop${i - 1}`, path.join(root, `hop${i}`));
      }
      fs.symlinkSync("hop39", path.join(root, "src"));
      fs.writeFileSync(path.join(root, "dest"), "KEEP-ME");
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/src", "/dest")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(root, "dest"), "utf8")).toBe("KEEP-ME");
      expect(fs.lstatSync(path.join(root, "src")).isSymbolicLink()).toBe(true);
    });

    it("sanitizes OS EACCES during mv directory scan without leaking host paths", async () => {
      const lockedDir = path.join(root, "src", "locked");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o000);
      const rwfs = new ReadWriteFs({ root });

      try {
        try {
          fs.readdirSync(lockedDir);
          return;
        } catch {
          // Expected EACCES for non-root user.
        }

        const error = await rwfs.mv("/src", "/dest").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("EACCES: mv '/src'");
        expect((error as Error).message).not.toContain(root);
        expect((error as NodeJS.ErrnoException).path).toBeUndefined();
        expect(fs.existsSync(path.join(root, "src"))).toBe(true);
        expect(fs.existsSync(path.join(root, "dest"))).toBe(false);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    });

    it("rolls back and sanitizes if post-rename directory scan throws OS EACCES", async () => {
      const subDir = path.join(root, "src", "nested");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "file.txt"), "ok");
      const rwfs = new ReadWriteFs({ root });
      const actualRename = fs.promises.rename.bind(fs.promises);
      let lockedMovedSub: string | null = null;
      let renameCount = 0;
      vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        renameCount++;
        await actualRename(from, to);
        if (renameCount === 1) {
          lockedMovedSub = path.join(String(to), "nested");
          fs.chmodSync(lockedMovedSub, 0o000);
        }
      });

      try {
        const probe = path.join(root, "chmod-probe");
        fs.mkdirSync(probe);
        fs.chmodSync(probe, 0o000);
        let enforcesChmod = false;
        try {
          fs.readdirSync(probe);
        } catch {
          enforcesChmod = true;
        } finally {
          fs.chmodSync(probe, 0o755);
          fs.rmSync(probe, { recursive: true, force: true });
        }
        if (!enforcesChmod) return;

        const error = await rwfs.mv("/src", "/dest").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("EACCES: mv '/dest'");
        expect((error as Error).message).not.toContain(root);
        expect((error as NodeJS.ErrnoException).path).toBeUndefined();
        expect(renameCount).toBe(2);
        expect(fs.existsSync(path.join(root, "src", "nested"))).toBe(true);
        expect(fs.existsSync(path.join(root, "dest"))).toBe(false);
      } finally {
        fs.chmodSync(subDir, 0o755);
        if (lockedMovedSub && fs.existsSync(lockedMovedSub)) {
          fs.chmodSync(lockedMovedSub, 0o755);
        }
      }
    });

    it("rejects un-normalized missing/.. symlink targets even with allowSymlinks enabled", async () => {
      const canonicalRoot = fs.realpathSync.native(root);
      fs.symlinkSync(
        `${canonicalRoot}/missing/../../outside/secret.txt`,
        path.join(root, "sneaky"),
      );
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });

      await expect(rwfs.readFile("/sneaky")).rejects.toThrow("EACCES");
      await expect(rwfs.writeFile("/sneaky", "pwned")).rejects.toThrow(
        "EACCES",
      );
      expect(fs.readFileSync(secretFile, "utf8")).toBe(`${secretValue}\n`);
    });

    it("rejects cyclic dangling symlinks without crashing under default allowSymlinks: false", async () => {
      fs.symlinkSync("missing/../loop", path.join(root, "loop"));
      const rwfs = new ReadWriteFs({ root });

      await expect(rwfs.readFile("/loop")).rejects.toThrow("EACCES");
      await expect(rwfs.stat("/loop")).rejects.toThrow("EACCES");
    });

    it("allows moving a directory containing only internal relative symlinks", async () => {
      fs.mkdirSync(path.join(root, "a", "b", "sub"), { recursive: true });
      fs.writeFileSync(path.join(root, "a", "b", "data.txt"), "inside");
      fs.symlinkSync("../data.txt", path.join(root, "a", "b", "sub", "link"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });

      await rwfs.mv("/a/b", "/moved");

      expect(await rwfs.readFile("/moved/sub/link")).toBe("inside");
    });

    it("allows moving a directory with safe relative symlinks into a not-yet-created parent directory", async () => {
      fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
      fs.symlinkSync("..", path.join(root, "a", "b", "to-parent"));
      fs.symlinkSync("../sibling.txt", path.join(root, "a", "b", "to-sib"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });

      await rwfs.mv("/a/b", "/newparent/d");
      await rwfs.writeFile("/newparent/sibling.txt", "sib-ok");

      expect(await rwfs.readFile("/newparent/d/to-sib")).toBe("sib-ok");
      expect(await rwfs.realpath("/newparent/d/to-parent")).toBe("/newparent");
    });

    it("rejects moving a directory with escaping relative symlinks into a not-yet-created parent directory before rename", async () => {
      fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
      fs.symlinkSync("../../../outside", path.join(root, "a", "b", "escape"));
      const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
      const renameSpy = vi.spyOn(fs.promises, "rename");

      await expect(rwfs.mv("/a/b", "/newparent/d")).rejects.toThrow("EACCES");

      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, "newparent"))).toBe(false);
    });
  },
);
