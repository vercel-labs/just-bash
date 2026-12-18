import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReadWriteFs } from "./read-write-fs.js";

// A lookup the OS refuses inside the root must report why (ENOTDIR, EACCES,
// ELOOP), like the ENOENT case does, not "resolves outside sandbox".
const posixOnly = process.platform === "win32";
const notRoot = process.getuid?.() === 0;

describe("ReadWriteFs unresolvable paths inside the root", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-unresolvable-"));
    fs.writeFileSync(path.join(root, "notes.txt"), "hello\n");
  });

  afterEach(() => {
    const locked = path.join(root, "locked");
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(posixOnly)(
    "reports ENOTDIR when a path goes through a file",
    async () => {
      const rwfs = new ReadWriteFs({ root });
      const error = await rwfs.stat("/notes.txt/child").catch((e) => e);
      expect(error.message).toBe(
        "ENOTDIR: not a directory, '/notes.txt/child'",
      );
    },
  );

  it("still reports ENOENT for a missing path", async () => {
    const rwfs = new ReadWriteFs({ root });
    const error = await rwfs.stat("/missing/child").catch((e) => e);
    expect(error.message).toContain("ENOENT");
  });

  it.skipIf(posixOnly || notRoot)(
    "reports EACCES for an unreadable directory",
    async () => {
      fs.mkdirSync(path.join(root, "locked"));
      fs.writeFileSync(path.join(root, "locked", "secret.txt"), "secret\n");
      fs.chmodSync(path.join(root, "locked"), 0o000);
      const rwfs = new ReadWriteFs({ root });
      const error = await rwfs.stat("/locked/secret.txt").catch((e) => e);
      expect(error.message).toBe(
        "EACCES: permission denied, '/locked/secret.txt'",
      );
    },
  );

  it.skipIf(posixOnly)("reports ELOOP for a symlink cycle", async () => {
    fs.symlinkSync("loop-b", path.join(root, "loop-a"));
    fs.symlinkSync("loop-a", path.join(root, "loop-b"));
    const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
    const error = await rwfs.stat("/loop-a").catch((e) => e);
    expect(error.message).toBe(
      "ELOOP: too many symbolic links encountered, '/loop-a'",
    );
  });

  it.skipIf(posixOnly)(
    "keeps the sandbox message when symlinks are not allowed",
    async () => {
      fs.symlinkSync("loop-b", path.join(root, "loop-a"));
      fs.symlinkSync("loop-a", path.join(root, "loop-b"));
      const rwfs = new ReadWriteFs({ root });
      const error = await rwfs.stat("/loop-a").catch((e) => e);
      expect(error.message).toContain("resolves outside sandbox");
    },
  );

  it.skipIf(posixOnly)(
    "does not describe what lies behind a symlink that leaves the root",
    async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-outside-"));
      try {
        fs.writeFileSync(path.join(outside, "file.txt"), "x");
        fs.symlinkSync(outside, path.join(root, "escape"));
        const rwfs = new ReadWriteFs({ root, allowSymlinks: true });
        const error = await rwfs.stat("/escape/file.txt/child").catch((e) => e);
        expect(error.message).toContain("resolves outside sandbox");
        expect(error.message).not.toContain("ENOTDIR");
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});
