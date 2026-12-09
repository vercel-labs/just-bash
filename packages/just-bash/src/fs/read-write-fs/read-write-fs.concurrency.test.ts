import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bash } from "../../Bash.js";
import { ReadWriteFs } from "./read-write-fs.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("ReadWriteFs concurrency and pre-rename validation", () => {
  let workDir: string;
  let root: string;
  let outsideDir: string;
  let secretFile: string;
  const secretValue = "OUTSIDE-SECRET-VALUE-9f3c2a";

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-concurrency-"));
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

  describe.skipIf(process.platform === "win32")(
    "pre-rename symlink validation in mv",
    () => {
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

      it("sanitizes OS EACCES during mv directory scan without leaking host paths", async () => {
        const lockedDir = path.join(root, "src", "locked");
        fs.mkdirSync(lockedDir, { recursive: true });
        fs.chmodSync(lockedDir, 0o000);
        const rwfs = new ReadWriteFs({ root });

        try {
          // Skip when running as root (chmod 000 remains readable).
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
          // After the initial rename succeeds, make the moved subdirectory
          // unreadable so the post-rename scan hits OS EACCES and must roll back.
          if (renameCount === 1) {
            lockedMovedSub = path.join(String(to), "nested");
            fs.chmodSync(lockedMovedSub, 0o000);
          }
        });

        try {
          // Verify non-root chmod 000 enforcement before asserting.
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
        expect(await rwfs.realpath("/newparent/d/to-parent")).toBe(
          "/newparent",
        );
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

  describe("overlapping-root readers-writer synchronization", () => {
    it("blocks reads on the same and nested roots while a mutation is active", async () => {
      const childRoot = path.join(root, "child");
      fs.mkdirSync(childRoot, { recursive: true });
      fs.writeFileSync(path.join(root, "file.txt"), "initial");
      fs.writeFileSync(path.join(childRoot, "nested.txt"), "nested");
      if (process.platform !== "win32") {
        fs.symlinkSync("file.txt", path.join(root, "link.txt"));
      }

      const parentFs = new ReadWriteFs({ root });
      const childFs = new ReadWriteFs({ root: childRoot });

      const mutationEntered = createDeferred();
      const releaseMutation = createDeferred();
      const actualMkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, "mkdir").mockImplementation(
        async (target, options) => {
          if (String(target).endsWith("blocked-dir")) {
            mutationEntered.resolve();
            await releaseMutation.promise;
          }
          return actualMkdir(target, options);
        },
      );

      const mutationPromise = parentFs.mkdir("/blocked-dir");
      await mutationEntered.promise;

      const completed: string[] = [];
      const readPromises: Promise<void>[] = [
        parentFs.readFile("/file.txt").then((v) => {
          completed.push(`readFile:${v}`);
        }),
        parentFs.stat("/file.txt").then(() => {
          completed.push("stat");
        }),
        parentFs.lstat("/file.txt").then(() => {
          completed.push("lstat");
        }),
        parentFs.exists("/file.txt").then(() => {
          completed.push("exists");
        }),
        parentFs.readdir("/").then(() => {
          completed.push("readdir");
        }),
        parentFs.readdirWithFileTypes("/").then(() => {
          completed.push("readdirWithFileTypes");
        }),
        parentFs.realpath("/file.txt").then(() => {
          completed.push("realpath");
        }),
        childFs.readFile("/nested.txt").then((v) => {
          completed.push(`childRead:${v}`);
        }),
      ];
      if (process.platform !== "win32") {
        readPromises.push(
          parentFs.readlink("/link.txt").then((v) => {
            completed.push(`readlink:${v}`);
          }),
        );
      }

      // Give pending microtasks and libuv ticks a chance to run; none of the
      // reads may proceed while the overlapping mutation holds the lock.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(completed).toEqual([]);

      releaseMutation.resolve();
      await Promise.all([mutationPromise, ...readPromises]);

      expect(completed).toHaveLength(readPromises.length);
      expect(completed).toContain("readFile:initial");
      expect(completed).toContain("readdirWithFileTypes");
      expect(completed).toContain("childRead:nested");
    });

    it("releases lock cleanly after rejected reads and mutations", async () => {
      const rwfs = new ReadWriteFs({ root });
      await expect(rwfs.readFile("/missing.txt")).rejects.toThrow("ENOENT");
      await expect(rwfs.mv("/missing.txt", "/dest.txt")).rejects.toThrow(
        "ENOENT",
      );

      await rwfs.writeFile("/ok.txt", "recovered");
      expect(await rwfs.readFile("/ok.txt")).toBe("recovered");
    });

    it("blocks parent mutations while a child-root read is active", async () => {
      const childRoot = path.join(root, "child");
      fs.mkdirSync(childRoot, { recursive: true });
      fs.writeFileSync(path.join(childRoot, "data.txt"), "v1");

      const parentFs = new ReadWriteFs({ root });
      const childFs = new ReadWriteFs({ root: childRoot });

      const readEntered = createDeferred();
      const releaseRead = createDeferred();
      const actualOpen = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, "open").mockImplementation(
        async (target, flags, mode) => {
          if (String(target).endsWith("data.txt")) {
            readEntered.resolve();
            await releaseRead.promise;
          }
          return actualOpen(target, flags, mode);
        },
      );

      let mutationDone = false;
      const childRead = childFs.readFile("/data.txt");
      await readEntered.promise;

      const parentMutation = parentFs.mkdir("/from-parent").then(() => {
        mutationDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mutationDone).toBe(false);

      releaseRead.resolve();
      expect(await childRead).toBe("v1");
      await parentMutation;
      expect(mutationDone).toBe(true);
    });

    it.skipIf(process.platform !== "darwin")(
      "canonicalizes root casing on macOS and shares lock across differently-cased roots",
      async () => {
        const lowerRoot = path.join(workDir, "mixedcase");
        const upperRoot = path.join(workDir, "MIXEDCASE");
        fs.mkdirSync(lowerRoot, { recursive: true });
        fs.writeFileSync(path.join(lowerRoot, "Hello.txt"), "hi");
        // Verify filesystem is actually case-insensitive before asserting.
        if (!fs.existsSync(upperRoot)) return;

        const lowerFs = new ReadWriteFs({ root: lowerRoot });
        const upperFs = new ReadWriteFs({ root: upperRoot });

        expect(await upperFs.readFile("/Hello.txt")).toBe("hi");
        expect(await upperFs.readFile("/hello.txt")).toBe("hi");
        await upperFs.writeFile("/new.txt", "created");
        expect(await lowerFs.readFile("/new.txt")).toBe("created");
        await upperFs.mkdir("/nested/newdir", { recursive: true });
        expect(await lowerFs.exists("/nested/newdir")).toBe(true);

        const mutationEntered = createDeferred();
        const releaseMutation = createDeferred();
        const actualMkdir = fs.promises.mkdir.bind(fs.promises);
        vi.spyOn(fs.promises, "mkdir").mockImplementation(
          async (target, options) => {
            if (String(target).endsWith("lock-test")) {
              mutationEntered.resolve();
              await releaseMutation.promise;
            }
            return actualMkdir(target, options);
          },
        );

        let upperReadDone = false;
        const lowerMutation = lowerFs.mkdir("/lock-test");
        await mutationEntered.promise;
        const upperRead = upperFs.readFile("/Hello.txt").then((v) => {
          upperReadDone = true;
          return v;
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(upperReadDone).toBe(false);

        releaseMutation.resolve();
        await lowerMutation;
        expect(await upperRead).toBe("hi");
      },
    );

    it("allows concurrent reads on the same root when no mutation is active", async () => {
      fs.writeFileSync(path.join(root, "a.txt"), "aaa");
      fs.writeFileSync(path.join(root, "b.txt"), "bbb");
      const rwfs = new ReadWriteFs({ root });

      const actualOpen = fs.promises.open.bind(fs.promises);
      let activeOpens = 0;
      let maxActiveOpens = 0;
      const bothInside = createDeferred();
      vi.spyOn(fs.promises, "open").mockImplementation(
        async (target, flags, mode) => {
          const targetStr = String(target);
          if (targetStr.endsWith("a.txt") || targetStr.endsWith("b.txt")) {
            activeOpens++;
            maxActiveOpens = Math.max(maxActiveOpens, activeOpens);
            if (activeOpens === 2) {
              bothInside.resolve();
            }
            await bothInside.promise;
            try {
              return await actualOpen(target, flags, mode);
            } finally {
              activeOpens--;
            }
          }
          return actualOpen(target, flags, mode);
        },
      );

      const [a, b] = await Promise.all([
        rwfs.readFile("/a.txt"),
        rwfs.readFile("/b.txt"),
      ]);

      expect(a).toBe("aaa");
      expect(b).toBe("bbb");
      expect(maxActiveOpens).toBe(2);
    });

    it("keeps unrelated sibling roots independent", async () => {
      const siblingRoot = path.join(workDir, "sibling");
      fs.mkdirSync(siblingRoot, { recursive: true });
      fs.writeFileSync(path.join(siblingRoot, "ok.txt"), "sibling-data");

      const fsA = new ReadWriteFs({ root });
      const fsB = new ReadWriteFs({ root: siblingRoot });

      const mutationEntered = createDeferred();
      const releaseMutation = createDeferred();
      const actualMkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, "mkdir").mockImplementation(
        async (target, options) => {
          if (String(target).endsWith("hold")) {
            mutationEntered.resolve();
            await releaseMutation.promise;
          }
          return actualMkdir(target, options);
        },
      );

      const mutationA = fsA.mkdir("/hold");
      await mutationEntered.promise;

      const siblingContent = await fsB.readFile("/ok.txt");
      expect(siblingContent).toBe("sibling-data");

      releaseMutation.resolve();
      await mutationA;
    });

    it("prevents writer starvation by queueing later reads behind a waiting mutation", async () => {
      fs.writeFileSync(path.join(root, "f.txt"), "v1");
      const rwfs = new ReadWriteFs({ root });

      const firstReadEntered = createDeferred();
      const releaseFirstRead = createDeferred();
      const events: string[] = [];
      let blockedOnce = false;
      const actualOpen = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, "open").mockImplementation(
        async (target, flags, mode) => {
          if (String(target).endsWith("f.txt") && !blockedOnce) {
            blockedOnce = true;
            firstReadEntered.resolve();
            await releaseFirstRead.promise;
          }
          return actualOpen(target, flags, mode);
        },
      );

      const read1 = rwfs.readFile("/f.txt").then((v) => {
        events.push(`read1:${v}`);
      });
      await firstReadEntered.promise;

      const write1 = rwfs.writeFile("/f.txt", "v2").then(() => {
        events.push("write1");
      });
      const read2 = rwfs.readFile("/f.txt").then((v) => {
        events.push(`read2:${v}`);
      });

      releaseFirstRead.resolve();
      await Promise.all([read1, write1, read2]);

      expect(events).toEqual(["read1:v1", "write1", "read2:v2"]);
    });
  });

  describe.skipIf(process.platform === "win32")(
    "parallel xargs -P mv and cat cannot read outside root",
    () => {
      it("blocks reading through a pre-existing directory symlink under parallel mv and cat", async () => {
        fs.mkdirSync(path.join(root, "P"));
        fs.symlinkSync("../../outside", path.join(root, "P", "e"));
        fs.writeFileSync(path.join(root, "legit.txt"), "LEGIT\n");
        fs.writeFileSync(
          path.join(root, "w.sh"),
          "for i in $(seq 1 30); do mv /P /d 2>/dev/null; done\n",
        );
        fs.writeFileSync(
          path.join(root, "r.sh"),
          "for i in $(seq 1 30); do cat /d/e/secret.txt /d/e/secret.txt /d/e/secret.txt 2>/dev/null; done\n",
        );

        const bash = new Bash({
          fs: new ReadWriteFs({ root }),
          cwd: "/",
        });

        const result = await bash.exec(
          "printf '/w.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n' | xargs -P 5 -n 1 bash",
        );

        expect(result.stdout).not.toContain(secretValue);
        expect(result.stderr).not.toContain(secretValue);
        expect(fs.existsSync(path.join(root, "P", "e"))).toBe(true);
        expect(fs.existsSync(path.join(root, "d"))).toBe(false);
      });

      it("blocks reading outside root with allowSymlinks enabled under parallel mv and cat", async () => {
        fs.writeFileSync(
          path.join(root, "w.sh"),
          "for i in $(seq 1 30); do mv /a/b /d 2>/dev/null; done\n",
        );
        fs.writeFileSync(
          path.join(root, "r.sh"),
          "for i in $(seq 1 30); do cat /d/e/outside/secret.txt /d/e/outside/secret.txt 2>/dev/null; done\n",
        );

        const bash = new Bash({
          fs: new ReadWriteFs({ root, allowSymlinks: true }),
          cwd: "/",
        });

        // Create a relative symlink that is inside root at /a/b/e (-> ../.. -> /)
        // but would escape root if /a/b were moved to /d.
        const setup = await bash.exec("mkdir -p /a/b && ln -s ../.. /a/b/e");
        expect(setup.exitCode).toBe(0);

        const result = await bash.exec(
          "printf '/w.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n/r.sh\\n' | xargs -P 5 -n 1 bash",
        );

        expect(result.stdout).not.toContain(secretValue);
        expect(result.stderr).not.toContain(secretValue);
        expect(fs.existsSync(path.join(root, "d"))).toBe(false);
      });
    },
  );
});
