import { describe, expect, it, vi } from "vitest";
import { MAX_DIRECT_WRITE_BYTES } from "./helpers.js";
import type {
  DriveFsBatchOpLike,
  DriveFsFlushResultLike,
  DriveFsLike,
  DriveFsReaddirResultLike,
  DriveFsStatLike,
} from "./types.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

const enc = new TextEncoder();

class MockDriveError extends Error {
  code: string;
  entriesApplied?: number;
  revision?: string;

  constructor(
    code: string,
    extra?: { entriesApplied?: number; revision?: string },
  ) {
    super(`${code}: mock drive error`);
    this.code = code;
    this.entriesApplied = extra?.entriesApplied;
    this.revision = extra?.revision;
  }
}

interface Entry {
  type: "file" | "dir" | "symlink";
  data?: Uint8Array;
  mode: number;
  mtime: number;
  linkTarget?: string;
}

function createStrictDrive(
  initial: Array<[string, Entry]>,
  opts?: {
    strictModeRange?: boolean;
    failImportWith?: MockDriveError;
    omitIntermediateDir?: boolean;
  },
) {
  const entries = new Map<string, Entry>([
    ["/", { type: "dir", mode: 0o755, mtime: 1000 }],
  ]);
  for (const [k, v] of initial) {
    entries.set(k, v);
  }
  const batchModes: Array<{ op: string; path: string; mode?: number }> = [];
  const batchOps: DriveFsBatchOpLike[] = [];
  let rev = 1;
  let statCalls = 0;
  let readdirCalls = 0;

  const checkMode = (mode: number | undefined): void => {
    if (!opts?.strictModeRange || mode === undefined) return;
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new RangeError(
        `Invalid mode: ${mode} (must be integer in 0..0o777)`,
      );
    }
  };

  const driveFs: DriveFsLike = {
    async stat(path: string): Promise<DriveFsStatLike> {
      statCalls++;
      const e = entries.get(path);
      if (!e) throw new MockDriveError("ENOENT");
      return {
        path,
        type: e.type,
        size: e.data?.byteLength ?? 0,
        mode: e.mode,
        mtime: e.mtime,
        linkTarget: e.linkTarget,
      };
    },
    async readdir(
      path = "/",
      options?: { recursive?: boolean },
    ): Promise<DriveFsReaddirResultLike> {
      readdirCalls++;
      const dir = entries.get(path);
      if (!dir) throw new MockDriveError("ENOENT");
      if (dir.type !== "dir") throw new MockDriveError("ENOTDIR");
      const prefix = path === "/" ? "/" : `${path}/`;
      const list: DriveFsStatLike[] = [];
      for (const [k, v] of entries) {
        if (k === path || !k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (
          !options?.recursive &&
          rest.includes("/") &&
          !opts?.omitIntermediateDir
        ) {
          continue;
        }
        list.push({
          path: k,
          type: v.type,
          size: v.data?.byteLength ?? 0,
          mode: v.mode,
          mtime: v.mtime,
          linkTarget: v.linkTarget,
        });
      }
      return {
        async *[Symbol.asyncIterator]() {
          for (const item of list) yield item;
        },
      };
    },
    async readFile(path: string): Promise<Uint8Array> {
      const e = entries.get(path);
      if (!e) throw new MockDriveError("ENOENT");
      if (e.type === "dir") throw new MockDriveError("EISDIR");
      return new Uint8Array(e.data ?? new Uint8Array(0));
    },
    async batch(
      ops: DriveFsBatchOpLike[],
      options?: { flush?: boolean },
    ): Promise<DriveFsFlushResultLike> {
      for (const op of ops) {
        batchOps.push(op);
        if (op.op === "rm") {
          const prefix = `${op.path}/`;
          const hasChildren = Array.from(entries.keys()).some((k) =>
            k.startsWith(prefix),
          );
          if (hasChildren && !op.recursive) {
            throw new MockDriveError("ENOTEMPTY");
          }
          for (const k of Array.from(entries.keys())) {
            if (k === op.path || (op.recursive && k.startsWith(prefix))) {
              entries.delete(k);
            }
          }
        } else if (op.op === "mkdir") {
          checkMode(op.mode);
          batchModes.push({ op: "mkdir", path: op.path, mode: op.mode });
          entries.set(op.path, {
            type: "dir",
            mode: op.mode ?? 0o755,
            mtime: Date.now(),
          });
        } else if (op.op === "writeFile") {
          checkMode(op.mode);
          batchModes.push({ op: "writeFile", path: op.path, mode: op.mode });
          const bytes =
            typeof op.data === "string"
              ? enc.encode(op.data)
              : new Uint8Array(op.data);
          entries.set(op.path, {
            type: "file",
            data: bytes,
            mode: op.mode ?? 0o644,
            mtime: Date.now(),
          });
        }
      }
      return { revision: options?.flush ? `rev_${rev++}` : null };
    },
    async flush(): Promise<DriveFsFlushResultLike> {
      return { revision: `rev_${rev++}` };
    },
    async import(): Promise<DriveFsFlushResultLike> {
      if (opts?.failImportWith) {
        const err = opts.failImportWith;
        opts.failImportWith = undefined;
        throw err;
      }
      return { revision: `rev_${rev++}` };
    },
  };

  return {
    driveFs,
    entries,
    batchModes,
    batchOps,
    getStatCalls: () => statCalls,
    getReaddirCalls: () => readdirCalls,
  };
}

describe("VercelDriveFs red-team regression suite (Findings 2–12)", () => {
  it("Finding 2: masks permission modes to 0..0o777 so @vercel/drives formatMode never throws RangeError", async () => {
    const mock = createStrictDrive(
      [
        [
          "/remote-file.sh",
          {
            type: "file",
            data: enc.encode("echo 1\n"),
            mode: 0o100755,
            mtime: 1000,
          },
        ],
      ],
      { strictModeRange: true },
    );
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    // Remote 0o100755 is masked to 0o755
    expect((await fs.stat("/remote-file.sh")).mode).toBe(0o755);

    // chmod with setuid/special bits (0o4755) masks to 0o755
    await fs.chmod("/remote-file.sh", 0o4755);
    expect((await fs.stat("/remote-file.sh")).mode).toBe(0o755);

    // Local directory chmod with sticky bit (0o1750) masks to 0o750
    await fs.mkdir("/local-dir");
    await fs.chmod("/local-dir", 0o1750);
    expect((await fs.stat("/local-dir")).mode).toBe(0o750);

    // Negative / non-integer modes are rejected
    await expect(fs.chmod("/remote-file.sh", -1)).rejects.toThrow("EINVAL");
    await expect(fs.chmod("/remote-file.sh", Number.NaN)).rejects.toThrow(
      "EINVAL",
    );

    const res = await fs.flush();
    expect(res.revision).toBe("rev_1");
    expect(mock.batchModes).toEqual([
      { op: "mkdir", path: "/local-dir", mode: 0o750 },
      { op: "writeFile", path: "/remote-file.sh", mode: 0o755 },
    ]);
  });

  it("Finding 3: mv(src, dest) onto an existing symlink replaces the symlink itself without clobbering target", async () => {
    for (const allowSymlinks of [false, true]) {
      const mock = createStrictDrive([
        [
          "/src.txt",
          {
            type: "file",
            data: enc.encode("new-content"),
            mode: 0o644,
            mtime: 1000,
          },
        ],
        [
          "/victim.txt",
          {
            type: "file",
            data: enc.encode("untouched"),
            mode: 0o644,
            mtime: 1000,
          },
        ],
        [
          "/link.txt",
          {
            type: "symlink",
            linkTarget: "/victim.txt",
            mode: 0o777,
            mtime: 1000,
          },
        ],
      ]);

      const fs = new VercelDriveFs({ drive: mock.driveFs, allowSymlinks });
      await fs.mv("/src.txt", "/link.txt");

      expect(await fs.readFile("/victim.txt")).toBe("untouched");
      expect(await fs.readFile("/link.txt")).toBe("new-content");
      expect((await fs.lstat("/link.txt")).isSymbolicLink).toBe(false);
      expect((await fs.lstat("/link.txt")).isFile).toBe(true);
      expect(await fs.exists("/src.txt")).toBe(false);

      await fs.flush();
      expect(mock.entries.get("/victim.txt")?.data).toEqual(
        enc.encode("untouched"),
      );
      expect(mock.entries.get("/link.txt")?.type).toBe("file");
      expect(mock.entries.get("/link.txt")?.data).toEqual(
        enc.encode("new-content"),
      );
      expect(mock.entries.has("/src.txt")).toBe(false);
    }
  });

  it("Finding 4: round-trip mv /a /b && mv /b /a on remote directory and file flushes cleanly without cyclic deadlock", async () => {
    const mock = createStrictDrive([
      ["/dir", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/dir/item.txt",
        { type: "file", data: enc.encode("v1"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/single.txt",
        { type: "file", data: enc.encode("one"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.mv("/dir", "/dir-tmp");
    await fs.writeFile("/dir-tmp/item.txt", "v2");
    await fs.mv("/dir-tmp", "/dir");

    await fs.mv("/single.txt", "/single-tmp.txt");
    await fs.mv("/single-tmp.txt", "/single.txt");

    const res = await fs.flush();
    expect(res.revision).toBe("rev_1");
    expect(fs.hasPendingChanges()).toBe(false);
    expect(mock.entries.get("/dir/item.txt")?.data).toEqual(enc.encode("v2"));
    expect(mock.entries.get("/single.txt")?.data).toEqual(enc.encode("one"));
    expect(mock.entries.has("/dir-tmp")).toBe(false);
  });

  it("Finding 5: preload(path) enforces allowSymlinks and resolves symlink/non-dir targets", async () => {
    const mock = createStrictDrive([
      ["/real-dir", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/real-dir/a.txt",
        { type: "file", data: enc.encode("a"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/dirlink",
        { type: "symlink", linkTarget: "/real-dir", mode: 0o777, mtime: 1000 },
      ],
    ]);

    const deniedFs = new VercelDriveFs({
      drive: mock.driveFs,
      allowSymlinks: false,
    });
    await expect(deniedFs.preload("/dirlink")).rejects.toThrow("EACCES");
    await expect(deniedFs.preload("/real-dir/a.txt")).rejects.toThrow(
      "ENOTDIR",
    );

    const allowedFs = new VercelDriveFs({
      drive: mock.driveFs,
      allowSymlinks: true,
    });
    const count = await allowedFs.preload("/dirlink");
    expect(count).toBeGreaterThanOrEqual(1);
    expect(allowedFs.getAllPaths()).toContain("/real-dir/a.txt");
  });

  it("Finding 6: preserves .. ahead of symlinks, trailing-slash ENOTDIR/symlink follow, readlink root privacy, and exists() symlink following", async () => {
    const mock = createStrictDrive([
      ["/tenants", { type: "dir", mode: 0o755, mtime: 1000 }],
      ["/tenants/secret-tenant", { type: "dir", mode: 0o755, mtime: 1000 }],
      ["/tenants/secret-tenant/sub", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/tenants/secret-tenant/sub/deep",
        { type: "dir", mode: 0o755, mtime: 1000 },
      ],
      [
        "/tenants/secret-tenant/sub/target.txt",
        {
          type: "file",
          data: enc.encode("from-sub"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
      [
        "/tenants/secret-tenant/target.txt",
        {
          type: "file",
          data: enc.encode("from-root"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
      [
        "/tenants/secret-tenant/dirlink",
        { type: "symlink", linkTarget: "sub/deep", mode: 0o777, mtime: 1000 },
      ],
      [
        "/tenants/secret-tenant/bounce-link",
        {
          type: "symlink",
          linkTarget: "../secret-tenant/target.txt",
          mode: 0o777,
          mtime: 1000,
        },
      ],
      [
        "/tenants/secret-tenant/dangling",
        { type: "symlink", linkTarget: "nope.txt", mode: 0o777, mtime: 1000 },
      ],
    ]);

    // (a) allowSymlinks: false rejects `/dirlink/../target.txt` instead of collapsing `..`
    const noSym = new VercelDriveFs({
      drive: mock.driveFs,
      root: "/tenants/secret-tenant",
      allowSymlinks: false,
    });
    await expect(noSym.readFile("/dirlink/../target.txt")).rejects.toThrow(
      "EACCES",
    );
    await expect(noSym.stat("/dirlink/")).rejects.toThrow("EACCES");
    await expect(noSym.lstat("/dirlink/")).rejects.toThrow("EACCES");
    // (d) exists() follows symlinks: disallowed or dangling returns false
    expect(await noSym.exists("/dirlink")).toBe(false);
    expect(await noSym.exists("/dangling")).toBe(false);

    // (a) allowSymlinks: true resolves `/dirlink/../target.txt` via `/sub/deep/../target.txt` -> `/sub/target.txt`
    const withSym = new VercelDriveFs({
      drive: mock.driveFs,
      root: "/tenants/secret-tenant",
      allowSymlinks: true,
    });
    expect(await withSym.readFile("/dirlink/../target.txt")).toBe("from-sub");

    // (b) Trailing slash on regular file throws ENOTDIR; trailing slash on dir symlink follows it
    await expect(withSym.readFile("/target.txt/")).rejects.toThrow("ENOTDIR");
    await expect(withSym.stat("/target.txt/")).rejects.toThrow("ENOTDIR");
    await expect(withSym.rm("/target.txt/")).rejects.toThrow("ENOTDIR");
    const lstatTrailing = await withSym.lstat("/dirlink/");
    expect(lstatTrailing.isDirectory).toBe(true);
    expect(lstatTrailing.isSymbolicLink).toBe(false);

    // (c) readlink() does not disclose `secret-tenant` on bounce-back relative symlinks
    const linkTarget = await withSym.readlink("/bounce-link");
    expect(linkTarget).not.toContain("secret-tenant");
    expect(linkTarget).toBe("target.txt");

    // (d) exists() follows symlinks: valid link -> true, dangling link -> false
    expect(await withSym.exists("/dirlink")).toBe(true);
    expect(await withSym.exists("/dangling")).toBe(false);
  });

  it("Finding 7: stale dirCache does not hide committed file with ENOENT after statCache TTL expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      const mock = createStrictDrive([]);
      const fs = new VercelDriveFs({ drive: mock.driveFs, cacheTtlMs: 100 });

      // Write & flush at t = 1000 -> committed statCache at t = 1000
      await fs.writeFile("/committed.txt", "hello");
      await fs.flush();

      // Simulate lagging readdir at t = 1060 that omits /committed.txt from dirCache
      const origReaddir = mock.driveFs.readdir;
      mock.driveFs.readdir = async () => ({
        async *[Symbol.asyncIterator]() {
          // lagging head omits /committed.txt
        },
      });
      vi.setSystemTime(1060);
      await fs.readdir("/");
      mock.driveFs.readdir = origReaddir;

      // At t = 1110, statCache for /committed.txt (t=1000) expired, while dirCache (t=1060) is still fresh!
      vi.setSystemTime(1110);
      const stat = await fs.stat("/committed.txt");
      expect(stat.isFile).toBe(true);
      expect(await fs.readFile("/committed.txt")).toBe("hello");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Finding 8: readdirWithFileTypes avoids N+1 stat RPCs on cacheTtlMs: 0, marks inferred dirs as directories, and omits vanished entries", async () => {
    const mock = createStrictDrive(
      [
        [
          "/a.txt",
          { type: "file", data: enc.encode("a"), mode: 0o644, mtime: 1000 },
        ],
        [
          "/b.txt",
          { type: "file", data: enc.encode("b"), mode: 0o644, mtime: 1000 },
        ],
        [
          "/sub/deep.txt",
          { type: "file", data: enc.encode("d"), mode: 0o644, mtime: 1000 },
        ],
      ],
      { omitIntermediateDir: true },
    );
    const statPaths: string[] = [];
    const origStat = mock.driveFs.stat.bind(mock.driveFs);
    mock.driveFs.stat = async (p, o) => {
      statPaths.push(p);
      return origStat(p, o);
    };
    const fs = new VercelDriveFs({ drive: mock.driveFs, cacheTtlMs: 0 });
    const dirents = await fs.readdirWithFileTypes("/");
    expect(dirents).toEqual([
      {
        name: "a.txt",
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      },
      {
        name: "b.txt",
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      },
      { name: "sub", isFile: false, isDirectory: true, isSymbolicLink: false },
    ]);
    // Only stat("/") for the target directory itself — zero per-child stat() RPCs despite cacheTtlMs: 0!
    expect(statPaths).toEqual(["/"]);

    // Vanished entry when dirCache is still fresh but child stat expired is omitted, not misclassified as file
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      const vanishMock = createStrictDrive([]);
      const vfs = new VercelDriveFs({
        drive: vanishMock.driveFs,
        cacheTtlMs: 100,
      });
      // Commit /vanish.txt at t=1000 -> committed statCache has fetchedAt=1000
      await vfs.writeFile("/vanish.txt", "x");
      await vfs.flush();
      // Populate dirCache for "/" at t=1060 (cacheListingStat preserves committed statCache at t=1000)
      vi.setSystemTime(1060);
      await vfs.readdir("/");
      // External remote deletion; at t=1110 child statCache (1000) expired while dirCache (1060) is still fresh!
      vanishMock.entries.delete("/vanish.txt");
      vi.setSystemTime(1110);
      expect(await vfs.readdirWithFileTypes("/")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Finding 9: mv() rolls back partial copies atomically on mid-tree failure", async () => {
    const mock = createStrictDrive([
      ["/src", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/src/a_ok.txt",
        { type: "file", data: enc.encode("ok"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/src/b_link",
        {
          type: "symlink",
          linkTarget: "/src/a_ok.txt",
          mode: 0o777,
          mtime: 1000,
        },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs, allowSymlinks: true });
    await expect(fs.mv("/src", "/dest")).rejects.toThrow("ENOTSUP");

    // Partial copy at /dest and /dest/a_ok.txt must be completely rolled back!
    expect(await fs.exists("/dest")).toBe(false);
    expect(await fs.exists("/dest/a_ok.txt")).toBe(false);
    expect(await fs.readFile("/src/a_ok.txt")).toBe("ok");
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("Finding 10: appendFile over a deleted remote directory marks opaqueDirs so stale descendants do not leak", async () => {
    const mock = createStrictDrive([
      ["/dir", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/dir/old.txt",
        { type: "file", data: enc.encode("stale"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.preload();
    expect(fs.getAllPaths()).toContain("/dir/old.txt");

    await fs.rm("/dir", { recursive: true });
    await fs.appendFile("/dir", "now-a-file");

    expect(await fs.readFile("/dir")).toBe("now-a-file");
    expect(await fs.exists("/dir/old.txt")).toBe(false);
    expect(fs.getAllPaths()).not.toContain("/dir/old.txt");
  });

  it("Finding 11: import() partial failure honors DriveFsError.entriesApplied", async () => {
    const mock = createStrictDrive([], {
      failImportWith: new MockDriveError("drive_busy", {
        entriesApplied: 1,
        revision: "rev_partial",
      }),
    });
    const fs = new VercelDriveFs({
      drive: mock.driveFs,
      maxMemoryBytes: 32 * 1024 * 1024,
    });

    const bigA = new Uint8Array(MAX_DIRECT_WRITE_BYTES + 16).fill(1);
    const bigB = new Uint8Array(MAX_DIRECT_WRITE_BYTES + 16).fill(2);
    await fs.writeFile("/a_big.bin", bigA);
    await fs.writeFile("/b_big.bin", bigB);

    await expect(fs.flush()).rejects.toMatchObject({
      code: "drive_busy",
      entriesApplied: 1,
    });

    // Only /b_big.bin remains dirty; /a_big.bin was confirmed applied!
    expect(fs.getPendingChanges().writes).toEqual(["/b_big.bin"]);

    // Retry commits only /b_big.bin
    const retry = await fs.flush();
    expect(retry.importedFiles).toBe(1);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("Finding 12: DriveFsStatLike accepts exactOptionalPropertyTypes shape with linkTarget?: string | undefined", () => {
    const stat: DriveFsStatLike = {
      path: "/file.txt",
      type: "file",
      size: 0,
      mode: 0o644,
      mtime: 1000,
      linkTarget: undefined,
    };
    expect(stat.linkTarget).toBeUndefined();
  });

  it("NEW-1: failed mv() rolls back newly created destination parent directories atomically", async () => {
    const mock = createStrictDrive([
      ["/src", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/src/a.txt",
        { type: "file", data: enc.encode("hello"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/src/bad_link",
        {
          type: "symlink",
          linkTarget: "/src/a.txt",
          mode: 0o777,
          mtime: 1000,
        },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs, allowSymlinks: false });
    await expect(fs.mv("/src", "/brand-new-parent/sub/dst")).rejects.toThrow(
      "EACCES",
    );

    expect(await fs.exists("/brand-new-parent")).toBe(false);
    expect(await fs.exists("/brand-new-parent/sub")).toBe(false);
    expect(await fs.exists("/brand-new-parent/sub/dst")).toBe(false);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("NEW-2: treats trailing /. as requiring a directory across reads, stats, rm, and writes", async () => {
    const mock = createStrictDrive([
      [
        "/file.txt",
        { type: "file", data: enc.encode("orig"), mode: 0o644, mtime: 1000 },
      ],
      ["/realdir", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/dirlink",
        { type: "symlink", linkTarget: "/realdir", mode: 0o777, mtime: 1000 },
      ],
    ]);

    const noSym = new VercelDriveFs({
      drive: mock.driveFs,
      allowSymlinks: false,
    });
    await expect(noSym.readFile("/file.txt/.")).rejects.toThrow("ENOTDIR");
    await expect(noSym.stat("/file.txt/.")).rejects.toThrow("ENOTDIR");
    await expect(noSym.lstat("/file.txt/.")).rejects.toThrow("ENOTDIR");
    await expect(noSym.rm("/file.txt/.")).rejects.toThrow("ENOTDIR");
    await expect(noSym.lstat("/dirlink/.")).rejects.toThrow("EACCES");
    await expect(noSym.writeFile("/file.txt/.", "clobber")).rejects.toThrow(
      "EISDIR",
    );
    await expect(noSym.writeFile("/ghost/.", "bad")).rejects.toThrow("EISDIR");
    await expect(noSym.appendFile("/ghost/.", "bad")).rejects.toThrow("EISDIR");
    expect(await noSym.readFile("/file.txt")).toBe("orig");
    expect(await noSym.exists("/ghost")).toBe(false);
    expect(noSym.hasPendingChanges()).toBe(false);

    const withSym = new VercelDriveFs({
      drive: mock.driveFs,
      allowSymlinks: true,
    });
    const dirLinkStat = await withSym.lstat("/dirlink/.");
    expect(dirLinkStat.isDirectory).toBe(true);
    expect(dirLinkStat.isSymbolicLink).toBe(false);
  });

  it("NEW-3: descendant self-move mv /a /b && mv /b /a/child flushes cleanly without cyclic deadlock", async () => {
    const mock = createStrictDrive([
      ["/a", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/a/item.txt",
        { type: "file", data: enc.encode("payload"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.mv("/a", "/b");
    await fs.mv("/b", "/a/child");

    const res = await fs.flush();
    expect(res.revision).toBe("rev_1");
    expect(fs.hasPendingChanges()).toBe(false);
    expect(mock.entries.get("/a/child/item.txt")?.data).toEqual(
      enc.encode("payload"),
    );
    expect(mock.entries.has("/b")).toBe(false);
    expect(mock.entries.has("/a/item.txt")).toBe(false);
  });

  it("NEW-4: writeFile('/ghost/../real.txt') throws ENOENT without creating a phantom /ghost directory", async () => {
    const mock = createStrictDrive([]);
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    await expect(fs.writeFile("/ghost/../real.txt", "hi")).rejects.toThrow(
      "ENOENT",
    );
    expect(await fs.exists("/ghost")).toBe(false);
    expect(await fs.exists("/real.txt")).toBe(false);
    expect(fs.hasPendingChanges()).toBe(false);

    // Also verifies nested missing ancestor before /ghost/.. is rolled back cleanly
    await expect(
      fs.writeFile("/newparent/ghost/../real.txt", "hi"),
    ).rejects.toThrow("ENOENT");
    expect(await fs.exists("/newparent")).toBe(false);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("PR-review-1: rm('/link/', { recursive: true }) never follows directory symlink to delete target tree", async () => {
    const mock = createStrictDrive([
      ["/target", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/target/keep.txt",
        { type: "file", data: enc.encode("safe"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/link",
        { type: "symlink", linkTarget: "/target", mode: 0o777, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs, allowSymlinks: true });
    await expect(fs.rm("/link/", { recursive: true })).rejects.toThrow(
      "ENOTDIR",
    );
    await expect(fs.rm("/link/.", { recursive: true })).rejects.toThrow(
      "ENOTDIR",
    );
    expect(await fs.readFile("/target/keep.txt")).toBe("safe");
    expect(fs.hasPendingChanges()).toBe(false);

    // Unlinking without trailing slash removes only the symlink, preserving /target/keep.txt
    await fs.rm("/link", { recursive: true });
    await fs.flush();
    expect(mock.entries.has("/link")).toBe(false);
    expect(mock.entries.get("/target/keep.txt")?.data).toEqual(
      enc.encode("safe"),
    );
  });

  it("PR-review-2: DriveFsReaddirResultLike accepts entries-only and toArray-only clients without AsyncIterable", async () => {
    const statEntry: DriveFsStatLike = {
      path: "/hello.txt",
      type: "file",
      size: 5,
      mode: 0o644,
      mtime: 1000,
    };
    const rootStat: DriveFsStatLike = {
      path: "/",
      type: "dir",
      size: 0,
      mode: 0o755,
      mtime: 1000,
    };

    const entriesOnlyDrive: DriveFsLike = {
      async stat(p) {
        if (p === "/") return rootStat;
        if (p === "/hello.txt") return statEntry;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      async readdir() {
        return { entries: [statEntry] };
      },
      async readFile() {
        return enc.encode("hello");
      },
    };

    const toArrayOnlyDrive: DriveFsLike = {
      async stat(p) {
        if (p === "/") return rootStat;
        if (p === "/hello.txt") return statEntry;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      async readdir() {
        return { toArray: async () => [statEntry] };
      },
      async readFile() {
        return enc.encode("hello");
      },
    };

    const fs1 = new VercelDriveFs({ drive: entriesOnlyDrive });
    expect(await fs1.readdir("/")).toEqual(["hello.txt"]);

    const fs2 = new VercelDriveFs({ drive: toArrayOnlyDrive });
    expect(await fs2.readdir("/")).toEqual(["hello.txt"]);
  });

  it("PR-review-3: flush emits non-recursive rm for files, symlinks, and non-recursive rmdir, and recursive rm only when requested", async () => {
    const mock = createStrictDrive([
      [
        "/single.txt",
        { type: "file", data: enc.encode("x"), mode: 0o644, mtime: 1000 },
      ],
      ["/empty-dir", { type: "dir", mode: 0o755, mtime: 1000 }],
      ["/dir-then-rmdir", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/dir-then-rmdir/child.txt",
        { type: "file", data: enc.encode("c"), mode: 0o644, mtime: 1000 },
      ],
      ["/tree", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/tree/leaf.txt",
        { type: "file", data: enc.encode("l"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.rm("/single.txt");
    await fs.rm("/empty-dir");
    await fs.rm("/dir-then-rmdir/child.txt");
    await fs.rm("/dir-then-rmdir");
    await fs.rm("/tree", { recursive: true });
    await fs.flush();

    const rmOps = mock.batchOps.filter(
      (op): op is Extract<DriveFsBatchOpLike, { op: "rm" }> => op.op === "rm",
    );
    expect(rmOps).toEqual([
      { op: "rm", path: "/dir-then-rmdir/child.txt" },
      { op: "rm", path: "/dir-then-rmdir" },
      { op: "rm", path: "/empty-dir" },
      { op: "rm", path: "/single.txt" },
      { op: "rm", path: "/tree", recursive: true },
    ]);

    // Also verify non-batch fallback forwards recursive only when true
    const rmCalls: Array<{
      path: string;
      recursive?: boolean | undefined;
    }> = [];
    const fallbackDrive: DriveFsLike = {
      stat: mock.driveFs.stat,
      readdir: mock.driveFs.readdir,
      readFile: mock.driveFs.readFile,
      async rm(p, opts) {
        rmCalls.push({ path: p, recursive: opts?.recursive });
      },
      async flush() {
        return { revision: "rev_fallback" };
      },
    };
    mock.entries.set("/f.txt", {
      type: "file",
      data: enc.encode("f"),
      mode: 0o644,
      mtime: 1000,
    });
    mock.entries.set("/d", { type: "dir", mode: 0o755, mtime: 1000 });
    mock.entries.set("/d/a", {
      type: "file",
      data: enc.encode("a"),
      mode: 0o644,
      mtime: 1000,
    });
    const fallbackFs = new VercelDriveFs({ drive: fallbackDrive });
    await fallbackFs.rm("/f.txt");
    await fallbackFs.rm("/d", { recursive: true });
    await fallbackFs.flush();
    expect(rmCalls).toEqual([
      { path: "/d", recursive: true },
      { path: "/f.txt", recursive: undefined },
    ]);
  });

  it("defers non-recursive parent rmdir until after deferred move-source deletion", async () => {
    const mock = createStrictDrive([
      ["/dir", { type: "dir", mode: 0o755, mtime: 1000 }],
      ["/dir/sub", { type: "dir", mode: 0o755, mtime: 1000 }],
      [
        "/dir/sub/child.txt",
        { type: "file", data: enc.encode("moved"), mode: 0o644, mtime: 1000 },
      ],
    ]);
    // Wrap batch() to enforce ENOTEMPTY on non-recursive rm of a non-empty dir
    const origBatch = mock.driveFs.batch;
    const batches: Array<
      Array<{ op: string; path?: string; recursive?: boolean }>
    > = [];
    mock.driveFs.batch = async (ops, opts) => {
      batches.push(
        ops.map((o) =>
          o.op === "rm"
            ? { op: o.op, path: o.path, recursive: o.recursive }
            : { op: o.op, path: "path" in o ? o.path : undefined },
        ),
      );
      for (const op of ops) {
        if (op.op === "rm" && !op.recursive) {
          const entry = mock.entries.get(op.path);
          if (entry?.type === "dir") {
            const prefix = `${op.path}/`;
            for (const key of mock.entries.keys()) {
              if (key.startsWith(prefix)) {
                throw Object.assign(
                  new Error(
                    `ENOTEMPTY: directory not empty, rmdir '${op.path}'`,
                  ),
                  { code: "ENOTEMPTY" },
                );
              }
            }
          }
        }
        await origBatch?.([op], { flush: false });
      }
      if (opts?.flush) {
        return { revision: "rev_strict_rmdir" };
      }
      return undefined;
    };

    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.mv("/dir/sub/child.txt", "/elsewhere.txt");
    await fs.rm("/dir/sub");
    await fs.rm("/dir");

    const flushed = await fs.flush();
    expect(flushed.revision).toBe("rev_strict_rmdir");
    expect(mock.entries.has("/elsewhere.txt")).toBe(true);
    expect(mock.entries.has("/dir/sub/child.txt")).toBe(false);
    expect(mock.entries.has("/dir/sub")).toBe(false);
    expect(mock.entries.has("/dir")).toBe(false);
    // Stage 1 writes destination; final stage deletes deepest-first
    expect(batches).toEqual([
      [{ op: "writeFile", path: "/elsewhere.txt" }],
      [
        { op: "rm", path: "/dir/sub/child.txt", recursive: undefined },
        { op: "rm", path: "/dir/sub", recursive: undefined },
        { op: "rm", path: "/dir", recursive: undefined },
      ],
    ]);
  });
});
