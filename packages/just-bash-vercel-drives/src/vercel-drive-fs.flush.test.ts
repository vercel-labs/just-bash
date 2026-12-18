import { unpackTar } from "modern-tar";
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

class MockDriveError extends Error {
  code: string;
  appliedOps?: number;
  opIndex?: number;
  revision?: string;

  constructor(
    code: string,
    extra?: { appliedOps?: number; opIndex?: number; revision?: string },
  ) {
    super(`${code}: mock error`);
    this.code = code;
    this.appliedOps = extra?.appliedOps;
    this.opIndex = extra?.opIndex;
    this.revision = extra?.revision;
  }
}

const enc = new TextEncoder();

function createFlushMock(options?: {
  withBatch?: boolean;
  withImport?: boolean;
  initial?: Array<
    [string, { type: "file" | "dir"; data?: Uint8Array; mode?: number }]
  >;
}) {
  const entries = new Map<
    string,
    { type: "file" | "dir"; data?: Uint8Array; mode: number; mtime: number }
  >();
  entries.set("/", { type: "dir", mode: 0o755, mtime: 1000 });
  for (const [p, e] of options?.initial ?? []) {
    entries.set(p, {
      type: e.type,
      data: e.data,
      mode: e.mode ?? (e.type === "dir" ? 0o755 : 0o644),
      mtime: 1000,
    });
  }

  const batchLog: Array<{
    ops: DriveFsBatchOpLike[];
    ifRevision?: string;
    flush?: boolean;
  }> = [];
  const importLog: Array<{
    archive: Uint8Array;
    path?: string;
    ifRevision?: string;
  }> = [];
  const singleLog: Array<{ op: string; path: string; ifRevision?: string }> =
    [];

  let revision = "rev_0";
  let revNum = 1;
  let nextBatchFailure: {
    callIndex: number;
    error: MockDriveError;
  } | null = null;
  let batchCallCount = 0;

  const applyOp = (op: DriveFsBatchOpLike): void => {
    if (op.op === "rm") {
      const prefix = `${op.path}/`;
      for (const k of Array.from(entries.keys())) {
        if (k === op.path || k.startsWith(prefix)) {
          entries.delete(k);
        }
      }
    } else if (op.op === "mkdir") {
      entries.set(op.path, {
        type: "dir",
        mode: op.mode ?? 0o755,
        mtime: Date.now(),
      });
    } else if (op.op === "writeFile") {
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
  };

  const driveFs: DriveFsLike = {
    async stat(path: string): Promise<DriveFsStatLike> {
      const e = entries.get(path);
      if (!e) throw new MockDriveError("ENOENT");
      return {
        path,
        type: e.type,
        size: e.data?.byteLength ?? 0,
        mode: e.mode,
        mtime: e.mtime,
      };
    },
    async readdir(path = "/"): Promise<DriveFsReaddirResultLike> {
      const dir = entries.get(path);
      if (!dir) throw new MockDriveError("ENOENT");
      const prefix = path === "/" ? "/" : `${path}/`;
      const items: DriveFsStatLike[] = [];
      for (const [k, v] of entries) {
        if (k === path || !k.startsWith(prefix)) continue;
        if (k.slice(prefix.length).includes("/")) continue;
        items.push({
          path: k,
          type: v.type,
          size: v.data?.byteLength ?? 0,
          mode: v.mode,
          mtime: v.mtime,
        });
      }
      return {
        async *[Symbol.asyncIterator]() {
          for (const item of items) yield item;
        },
      };
    },
    async readFile(path: string): Promise<Uint8Array> {
      const e = entries.get(path);
      if (!e) throw new MockDriveError("ENOENT");
      if (e.type === "dir") throw new MockDriveError("EISDIR");
      return new Uint8Array(e.data ?? new Uint8Array(0));
    },
    async writeFile(path, data, opts) {
      singleLog.push({ op: "writeFile", path, ifRevision: opts?.ifRevision });
      applyOp({ op: "writeFile", path, data, mode: opts?.mode });
    },
    async mkdir(path, opts) {
      singleLog.push({ op: "mkdir", path, ifRevision: opts?.ifRevision });
      applyOp({
        op: "mkdir",
        path,
        recursive: opts?.recursive,
        mode: opts?.mode,
      });
    },
    async rm(path, opts) {
      singleLog.push({ op: "rm", path, ifRevision: opts?.ifRevision });
      applyOp({ op: "rm", path, recursive: opts?.recursive });
    },
    async flush(): Promise<DriveFsFlushResultLike> {
      revision = `rev_${revNum++}`;
      return { revision };
    },
  };

  if (options?.withBatch !== false) {
    driveFs.batch = async (ops, opts) => {
      const idx = batchCallCount++;
      batchLog.push({
        ops: [...ops],
        ifRevision: opts?.ifRevision,
        flush: opts?.flush,
      });

      if (opts?.ifRevision && opts.ifRevision !== revision) {
        throw new MockDriveError("revision_conflict", { revision });
      }

      if (nextBatchFailure && nextBatchFailure.callIndex === idx) {
        const failure = nextBatchFailure;
        nextBatchFailure = null;
        const applied = failure.error.appliedOps ?? failure.error.opIndex ?? 0;
        for (let i = 0; i < applied; i++) {
          applyOp(ops[i]);
        }
        throw failure.error;
      }

      for (const op of ops) {
        applyOp(op);
      }
      if (opts?.flush) {
        revision = `rev_${revNum++}`;
        return { revision };
      }
      return { revision: null };
    };
  }

  if (options?.withImport !== false) {
    driveFs.import = async (archive, opts) => {
      if (!(archive instanceof Uint8Array)) {
        throw new Error("expected Uint8Array archive");
      }
      if (opts?.ifRevision && opts.ifRevision !== revision) {
        throw new MockDriveError("revision_conflict", { revision });
      }
      importLog.push({
        archive: new Uint8Array(archive),
        path: opts?.path,
        ifRevision: opts?.ifRevision,
      });
      const parsed = await unpackTar(archive);
      const base = opts?.path && opts.path !== "/" ? opts.path : "";
      for (const item of parsed) {
        const full = `${base}/${item.header.name}`.replace(/\/+/g, "/");
        entries.set(full, {
          type: "file",
          data: item.data ?? new Uint8Array(0),
          mode: item.header.mode ?? 0o644,
          mtime: Date.now(),
        });
      }
      revision = `rev_${revNum++}`;
      return { revision };
    };
  }

  return {
    driveFs,
    entries,
    batchLog,
    importLog,
    singleLog,
    failBatchOnce(callIndex: number, error: MockDriveError) {
      nextBatchFailure = { callIndex, error };
    },
  };
}

describe("VercelDriveFs flush protocol", () => {
  it("changes a directory's mode outside the drive mount without staging a write", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({
      drive: mock.driveFs,
      mountPoint: "/workspace",
    });

    await fs.mkdir("/tmp");
    await fs.chmod("/tmp", 0o700);

    expect((await fs.stat("/tmp")).mode).toBe(0o700);
    expect(fs.hasPendingChanges()).toBe(false);
    expect((await fs.flush()).opsApplied).toBe(0);
  });

  it("rejects chmod of the drive root without staging a mode change", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await expect(fs.chmod("/", 0o700)).rejects.toThrow("ENOTSUP");
    expect((await fs.stat("/")).mode).toBe(0o755);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("rejects changing an existing remote directory's mode", async () => {
    const mock = createFlushMock({
      initial: [["/private", { type: "dir", mode: 0o700 }]],
    });
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await expect(fs.chmod("/private", 0o755)).rejects.toThrow("ENOTSUP");
    await fs.writeFile("/private/child", "new");
    await fs.flush();
    expect(mock.entries.get("/private")?.mode).toBe(0o700);
  });

  it("does not delete a moved directory before an extracted child can be written", async () => {
    const mock = createFlushMock({
      initial: [
        ["/d", { type: "dir" }],
        ["/d/x", { type: "file", data: enc.encode("keep") }],
      ],
    });
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.mv("/d", "/out");
    await fs.mv("/out/x", "/d/renamed");

    await expect(fs.flush()).rejects.toThrow("ENOTSUP");
    expect(mock.batchLog).toEqual([]);
    expect(mock.entries.get("/d/x")?.data).toEqual(enc.encode("keep"));
    expect(await fs.readFile("/d/renamed")).toBe("keep");
  });

  it("flushes a directory deletion after a move within it is discarded", async () => {
    const mock = createFlushMock({
      initial: [
        ["/d", { type: "dir" }],
        ["/d/x", { type: "file", data: enc.encode("old") }],
      ],
    });
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.mv("/d/x", "/d/y");
    await fs.rm("/d", { recursive: true });

    expect((await fs.flush()).opsApplied).toBe(1);
    expect(mock.entries.has("/d/x")).toBe(false);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("refreshes child types when flushed metadata expires before its parent listing", async () => {
    const mock = createFlushMock({ initial: [["/d", { type: "dir" }]] });
    const batch = mock.driveFs.batch;
    mock.driveFs.batch = async (ops, options) => {
      const result = await batch?.(ops, options);
      // Reads still see the old head.
      mock.entries.set("/d", { type: "dir", mode: 0o755, mtime: 1000 });
      return result;
    };
    const fs = new VercelDriveFs({ drive: mock.driveFs, cacheTtlMs: 100 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await fs.rm("/d");
      await fs.writeFile("/d", "new");
      await fs.flush();
      clock.mockReturnValue(50);
      expect(await fs.readdirWithFileTypes("/")).toMatchObject([
        { name: "d", isFile: true, isDirectory: false },
      ]);
      clock.mockReturnValue(100);
      expect(await fs.readdirWithFileTypes("/")).toMatchObject([
        { name: "d", isFile: false, isDirectory: true },
      ]);
      expect((await fs.stat("/d")).isDirectory).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("returns no-op result when there are no pending changes unless force: true", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    expect(await fs.flush()).toEqual({
      revision: null,
      opsApplied: 0,
      importedFiles: 0,
    });
    expect(mock.batchLog.length).toBe(0);

    const forced = await fs.flush({ force: true });
    expect(forced).toEqual({
      revision: "rev_1",
      opsApplied: 0,
      importedFiles: 0,
    });
  });

  it("requires standalone flush before a batch can leave uncommitted writes", async () => {
    const mock = createFlushMock();
    mock.driveFs.flush = undefined;
    const batch = vi
      .spyOn(mock.driveFs, "batch")
      .mockRejectedValueOnce(
        Object.assign(new Error("commit failed"), { appliedOps: 1 }),
      );
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.writeFile("/x", "new");

    await expect(fs.flush()).rejects.toThrow("ENOTSUP");
    expect(batch).not.toHaveBeenCalled();
    expect(fs.getPendingChanges().writes).toEqual(["/x"]);
  });

  it("emits minimal ordered ops: deduplicated rm -> non-implied mkdir -> writeFile", async () => {
    const mock = createFlushMock({
      initial: [
        ["/old", { type: "dir" }],
        ["/old/a.txt", { type: "file", data: enc.encode("a") }],
        ["/old/b.txt", { type: "file", data: enc.encode("b") }],
      ],
    });
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    await fs.rm("/old/a.txt");
    await fs.rm("/old", { recursive: true });

    await fs.mkdir("/nested", { recursive: true });
    await fs.writeFile("/nested/file.txt", "content");

    await fs.mkdir("/empty-dir");

    await fs.mkdir("/private");
    await fs.chmod("/private", 0o700);
    await fs.writeFile("/private/secret.txt", "shh");

    const result = await fs.flush({ ifRevision: "rev_0" });
    expect(result.revision).toBe("rev_1");
    expect(mock.batchLog.length).toBe(1);
    expect(mock.batchLog[0].flush).toBe(true);
    expect(mock.batchLog[0].ifRevision).toBe("rev_0");

    const opSummary = mock.batchLog[0].ops.map((o) =>
      o.op === "mkdir"
        ? `${o.op}:${o.path}:${o.mode}`
        : o.op === "rename"
          ? `${o.op}:${o.oldPath}->${o.newPath}`
          : `${o.op}:${o.path}`,
    );
    expect(opSummary).toEqual([
      "rm:/old",
      `mkdir:/empty-dir:${0o755}`,
      `mkdir:/private:${0o700}`,
      "writeFile:/nested/file.txt",
      "writeFile:/private/secret.txt",
    ]);
  });

  it("chunks batch() calls at <= 50 ops and <= 10 MiB raw body ceiling", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    for (let i = 0; i < 120; i++) {
      await fs.writeFile(`/f_${String(i).padStart(3, "0")}.txt`, `v${i}`);
    }
    const res = await fs.flush();
    expect(res.opsApplied).toBe(120);
    expect(mock.batchLog.map((b) => b.ops.length)).toEqual([50, 50, 20]);
    expect(mock.batchLog.map((b) => b.flush)).toEqual([false, false, true]);

    mock.batchLog.length = 0;
    const threeMiB = new Uint8Array(3 * 1024 * 1024);
    threeMiB.fill(65);
    for (let i = 0; i < 4; i++) {
      await fs.writeFile(`/big_${i}.bin`, threeMiB);
    }
    const bigRes = await fs.flush();
    expect(bigRes.opsApplied).toBe(4);
    expect(mock.batchLog.map((b) => b.ops.length)).toEqual([3, 1]);
    expect(mock.batchLog.map((b) => b.flush)).toEqual([false, true]);
  });

  it("preserves unapplied dirty state on partial batch failure and retries cleanly", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    await fs.writeFile("/a.txt", "A");
    await fs.writeFile("/b.txt", "B");
    await fs.writeFile("/c.txt", "C");

    mock.failBatchOnce(
      0,
      new MockDriveError("drive_busy", { appliedOps: 1, opIndex: 1 }),
    );

    await expect(fs.flush()).rejects.toMatchObject({
      code: "drive_busy",
      appliedOps: 1,
      opIndex: 1,
    });

    expect(fs.hasPendingChanges()).toBe(true);
    expect(fs.getPendingChanges().writes).toEqual(["/b.txt", "/c.txt"]);
    expect(await fs.readFile("/a.txt")).toBe("A");
    expect(await fs.readFile("/b.txt")).toBe("B");
    expect(await fs.readFile("/c.txt")).toBe("C");

    const retryRes = await fs.flush();
    expect(retryRes.opsApplied).toBe(2);
    expect(fs.hasPendingChanges()).toBe(false);
    expect(mock.entries.has("/b.txt")).toBe(true);
    expect(mock.entries.has("/c.txt")).toBe(true);
  });

  it("propagates revision_conflict errors without dropping dirty state", async () => {
    const mock = createFlushMock();
    const fs = new VercelDriveFs({ drive: mock.driveFs });
    await fs.writeFile("/conflict.txt", "data");

    await expect(fs.flush({ ifRevision: "stale_rev" })).rejects.toMatchObject({
      code: "revision_conflict",
      revision: "rev_0",
    });

    expect(fs.hasPendingChanges()).toBe(true);
    expect(fs.getPendingChanges().writes).toEqual(["/conflict.txt"]);
  });

  it("packs files > 3.5 MiB into a tar archive and uploads via drive.fs.import()", async () => {
    const mock = createFlushMock({ withBatch: true, withImport: true });
    const fs = new VercelDriveFs({
      drive: mock.driveFs,
      root: "/project",
      maxMemoryBytes: 32 * 1024 * 1024,
    });

    const largeData = new Uint8Array(MAX_DIRECT_WRITE_BYTES + 1024);
    for (let i = 0; i < largeData.length; i += 4096) {
      largeData[i] = i & 0xff;
    }

    await fs.writeFile("/small.txt", "tiny");
    await fs.writeFile("/assets/huge.bin", largeData);
    await fs.chmod("/assets/huge.bin", 0o640);

    const res = await fs.flush({ ifRevision: "rev_0" });
    expect(res.opsApplied).toBe(2);
    expect(res.importedFiles).toBe(1);
    expect(res.revision).toBe("rev_1");

    expect(mock.batchLog.length).toBe(1);
    expect(mock.batchLog[0].flush).toBe(false);
    expect(
      mock.batchLog[0].ops.map((o) => (o.op === "rename" ? o.oldPath : o.path)),
    ).toEqual(["/project/small.txt"]);

    expect(mock.importLog.length).toBe(1);
    expect(mock.importLog[0].path).toBe("/project");
    const stored = mock.entries.get("/project/assets/huge.bin");
    expect(stored?.data?.byteLength).toBe(largeData.byteLength);
    expect(stored?.mode).toBe(0o640);
    expect(stored?.data?.[0]).toBe(largeData[0]);
    expect(stored?.data?.[4096]).toBe(largeData[4096]);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("throws EFBIG when flushing a file > 3.5 MiB without drive.fs.import()", async () => {
    const mock = createFlushMock({ withImport: false });
    const fs = new VercelDriveFs({
      drive: mock.driveFs,
      maxMemoryBytes: 32 * 1024 * 1024,
    });
    await fs.writeFile("/huge.bin", new Uint8Array(MAX_DIRECT_WRITE_BYTES + 1));

    await expect(fs.flush()).rejects.toThrow("EFBIG");
    expect(fs.hasPendingChanges()).toBe(true);
  });

  it("falls back to individual rm/mkdir/writeFile + flush when batch() is absent", async () => {
    const mock = createFlushMock({
      withBatch: false,
      initial: [["/old.txt", { type: "file", data: enc.encode("old") }]],
    });
    const fs = new VercelDriveFs({ drive: mock.driveFs });

    await fs.rm("/old.txt");
    await fs.mkdir("/empty");
    await fs.writeFile("/new.txt", "hello");

    const res = await fs.flush({ ifRevision: "rev_0" });
    expect(res.opsApplied).toBe(3);
    expect(res.revision).toBe("rev_1");
    expect(mock.singleLog).toEqual([
      { op: "rm", path: "/old.txt", ifRevision: "rev_0" },
      { op: "mkdir", path: "/empty", ifRevision: undefined },
      { op: "writeFile", path: "/new.txt", ifRevision: undefined },
    ]);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("rejects symlink writes without interfering with other pending writes", async () => {
    const mock = createFlushMock();
    const stat = mock.driveFs.stat;
    mock.driveFs.stat = async (path, options) =>
      path === "/link.txt"
        ? {
            path,
            type: "symlink",
            linkTarget: "target.txt",
            mode: 0o777,
            size: 10,
            mtime: 1000,
          }
        : stat(path, options);
    const fs = new VercelDriveFs({ drive: mock.driveFs, allowSymlinks: true });

    await fs.writeFile("/target.txt", "ok");
    expect(await fs.readFile("/link.txt")).toBe("ok");
    await expect(fs.symlink("/target.txt", "/new.txt")).rejects.toThrow(
      "ENOTSUP",
    );
    await expect(
      fs.cp("/link.txt", "/copy.txt", { recursive: true }),
    ).rejects.toThrow("ENOTSUP");

    const res = await fs.flush();
    expect(res.opsApplied).toBe(1);
    expect(await fs.exists("/new.txt")).toBe(false);
    expect(await fs.exists("/copy.txt")).toBe(false);
    expect(fs.hasPendingChanges()).toBe(false);
  });
});
