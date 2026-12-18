import { describe, expect, it, vi } from "vitest";
import { MAX_DIRECT_WRITE_BYTES } from "./helpers.js";
import type { DriveFsLike, DriveFsStatLike } from "./types.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

const bytes = (text: string) => new TextEncoder().encode(text);

// Reads see a fixed snapshot. Only the write side advances during flush.
function fixture(initial: Record<string, Uint8Array | null> = { "/": null }) {
  const head = new Map(Object.entries(initial));
  const remote = new Map(head);
  async function stat(path: string): Promise<DriveFsStatLike> {
    const data = head.get(path);
    if (data === undefined) throw { code: "ENOENT" };
    return {
      path,
      type: data ? "file" : "dir",
      size: data?.length ?? 0,
      mode: data ? 0o644 : 0o755,
      mtime: 1000,
    };
  }
  const drive: DriveFsLike = {
    stat,
    async readdir(path = "/") {
      await stat(path);
      return {
        async *[Symbol.asyncIterator]() {
          const prefix = path === "/" ? "/" : `${path}/`;
          for (const key of head.keys()) {
            if (key !== path && key.startsWith(prefix)) yield stat(key);
          }
        },
      };
    },
    async readFile(path) {
      return head.get(path) ?? new Uint8Array();
    },
    async writeFile(path, data) {
      remote.set(path, typeof data === "string" ? bytes(data) : data);
    },
    async rm(path) {
      for (const key of remote.keys()) {
        if (key === path || key.startsWith(`${path}/`)) remote.delete(key);
      }
    },
    async mkdir(path) {
      remote.set(path, null);
    },
    async flush() {
      return { revision: "committed" };
    },
    async import() {
      return { revision: "imported" };
    },
    async batch(ops, options) {
      for (const op of ops) {
        if (op.op === "writeFile") await drive.writeFile?.(op.path, op.data);
        if (op.op === "mkdir") await drive.mkdir?.(op.path);
        if (op.op === "rm") await drive.rm?.(op.path);
      }
      if (options?.flush) return drive.flush?.();
    },
  };
  return { drive, head, remote };
}

describe("metadata cache", () => {
  it("uses the parent listing for misses only while it is cached", async () => {
    const { drive, head } = fixture();
    const stat = vi.spyOn(drive, "stat");
    const fs = new VercelDriveFs({ drive });
    expect(await fs.readdir("/")).toEqual([]);
    stat.mockClear();

    expect(await fs.exists("/new.txt")).toBe(false);
    expect(stat).not.toHaveBeenCalled();

    head.set("/new.txt", bytes("new"));
    fs.invalidateCache("/other.txt"); // Invalidates the shared parent listing.
    expect(await fs.exists("/new.txt")).toBe(true);
  });

  it.each([
    "ENOENT",
    "ENOTDIR",
  ])("rechecks a remote stat after %s", async (code) => {
    const { drive, head } = fixture();
    vi.spyOn(drive, "stat").mockRejectedValueOnce({ code });
    const fs = new VercelDriveFs({ drive });

    expect(await fs.exists("/new.txt")).toBe(false);
    head.set("/new.txt", bytes("new"));
    expect(await fs.exists("/new.txt")).toBe(true);
  });
});

describe("flush consistency", () => {
  it("does not append to stale remote bytes after evicting a flushed file", async () => {
    const { drive, head, remote } = fixture({ "/": null, "/x": bytes("abc") });
    const fs = new VercelDriveFs({ drive, maxMemoryBytes: 4 });
    await fs.writeFile("/x", "new");
    await fs.flush();
    await fs.writeFile("/temp", "tmp");
    await fs.rm("/temp");

    await expect(fs.appendFile("/x", "!")).rejects.toThrow("ESTALE");
    expect(fs.hasPendingChanges()).toBe(false);
    expect(remote.get("/x")).toEqual(bytes("new"));

    head.set("/x", bytes("new"));
    await fs.appendFile("/x", "!");
    await fs.flush();
    expect(remote.get("/x")).toEqual(bytes("new!"));
  });

  it("lists implied parents before head catches up and refuses nonempty rmdir", async () => {
    const { drive } = fixture();
    const fs = new VercelDriveFs({ drive });
    await fs.writeFile("/d/x", "hello");
    await fs.flush();
    expect(await fs.readdir("/d")).toEqual(["x"]);
    await expect(fs.rm("/d")).rejects.toThrow("ENOTEMPTY");
  });

  it("merges cold listings with committed additions and deletions until invalidation", async () => {
    const { drive } = fixture({
      "/": null,
      "/d": null,
      "/d/x": bytes("x"),
      "/d/z": bytes("z"),
    });
    const fs = new VercelDriveFs({ drive });
    await fs.rm("/d/x");
    await fs.writeFile("/d/y", "y");
    await fs.flush();
    expect(await fs.readdir("/d")).toEqual(["y", "z"]);
    await fs.preload();
    expect(await fs.exists("/d/x")).toBe(false);
    expect(await fs.readdir("/d")).toEqual(["y", "z"]);
    fs.invalidateCache("/d");
    expect(await fs.readdir("/d")).toEqual(["x", "z"]);
  });

  it("hides stale children after deleting and recreating a directory", async () => {
    const { drive } = fixture({ "/": null, "/d": null, "/d/x": bytes("old") });
    const fs = new VercelDriveFs({ drive });
    await fs.rm("/d", { recursive: true });
    await fs.writeFile("/d/y", "new");
    await fs.flush();
    expect(await fs.exists("/d/x")).toBe(false);
    expect(await fs.readdir("/d")).toEqual(["y"]);
  });

  it.each([
    3,
    MAX_DIRECT_WRITE_BYTES + 1,
  ])("transfers %i dirty bytes into clean cache at the budget limit", async (size) => {
    const { drive } = fixture({ "/": null, "/x": bytes("old") });
    const fs = new VercelDriveFs({ drive, maxMemoryBytes: size });
    const data = new Uint8Array(size);
    data.set(bytes("new"));
    await fs.writeFile("/x", data);
    await fs.flush();
    const actual = await fs.readFileBuffer("/x");
    expect(actual.length).toBe(size);
    expect(actual.slice(0, 3)).toEqual(bytes("new"));
  });

  it("orders writes, delete/recreate and another flush behind an in-flight batch", async () => {
    const { drive, remote } = fixture();
    const fs = new VercelDriveFs({ drive });
    await fs.writeFile("/x", "a");
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const batch = drive.batch;
    drive.batch = async (...args) => {
      entered();
      await paused;
      return batch?.(...args);
    };
    const first = fs.flush();
    await started;
    const write = fs.writeFile("/x", "b");
    release();
    await Promise.all([first, write]);
    expect(fs.getPendingChanges().writes).toEqual(["/x"]);
    expect(await fs.readFile("/x")).toBe("b");
    await Promise.all([
      fs.flush(),
      fs.rm("/x"),
      fs.writeFile("/x", "c"),
      fs.flush(),
    ]);
    expect(remote.get("/x")).toEqual(bytes("c"));
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it.each([
    true,
    false,
  ])("retries only the commit after all operations land (batch: %s)", async (batch) => {
    const { drive } = fixture();
    if (!batch) drive.batch = undefined;
    const write = vi.spyOn(drive, "writeFile");
    vi.spyOn(drive, "flush").mockRejectedValueOnce({ appliedOps: 1 });
    const fs = new VercelDriveFs({ drive });
    await fs.writeFile("/nested/x", "value");
    await expect(fs.flush()).rejects.toMatchObject({ appliedOps: 1 });
    expect(fs.hasPendingChanges()).toBe(true);
    expect(fs.getPendingChanges().hasPendingChanges).toBe(true);
    expect(await fs.flush()).toEqual({
      revision: "committed",
      opsApplied: 0,
      importedFiles: 0,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it.each([
    true,
    false,
  ])("keeps move source until destination commits (batch: %s)", async (batch) => {
    const { drive, remote } = fixture({ "/": null, "/from": bytes("value") });
    if (!batch) drive.batch = undefined;
    const fs = new VercelDriveFs({ drive });
    await fs.mv("/from", "/to");
    vi.spyOn(drive, "writeFile").mockRejectedValueOnce(new Error("failed"));
    await expect(fs.flush()).rejects.toThrow("failed");
    expect(remote.get("/from")).toEqual(bytes("value"));
    await fs.flush();
    expect(remote.has("/from")).toBe(false);
    expect(remote.get("/to")).toEqual(bytes("value"));
  });

  it("keeps a moved directory until its large child is imported", async () => {
    const { drive, remote } = fixture({
      "/": null,
      "/from": null,
      "/from/x": new Uint8Array(MAX_DIRECT_WRITE_BYTES + 1),
    });
    const fs = new VercelDriveFs({ drive });
    await fs.mv("/from", "/to");
    vi.spyOn(drive, "import").mockRejectedValueOnce(new Error("failed"));
    await expect(fs.flush()).rejects.toThrow("failed");
    expect(remote.has("/from/x")).toBe(true);
    await fs.flush();
    expect(remote.has("/from/x")).toBe(false);
  });

  it("commits move destinations before reusing their source paths", async () => {
    const { drive, remote } = fixture({
      "/": null,
      "/a": bytes("a"),
      "/b": bytes("b"),
    });
    const fs = new VercelDriveFs({ drive });
    await fs.mv("/a", "/out");
    await fs.mv("/b", "/a");
    vi.spyOn(drive, "flush").mockRejectedValueOnce({ appliedOps: 1 });
    await expect(fs.flush()).rejects.toMatchObject({ appliedOps: 1 });
    expect(remote.get("/a")).toEqual(bytes("a"));
    expect(remote.get("/b")).toEqual(bytes("b"));
    const write = vi.spyOn(drive, "writeFile");
    await fs.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(remote.get("/out")).toEqual(bytes("a"));
    expect(remote.get("/a")).toEqual(bytes("b"));
    expect(remote.has("/b")).toBe(false);
  });

  it("expires committed children even when a listing was fetched later", async () => {
    const { drive } = fixture({ "/": null, "/x": bytes("old") });
    const fs = new VercelDriveFs({ drive, cacheTtlMs: 100 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await fs.rm("/x");
      await fs.writeFile("/y", "new");
      await fs.flush();
      clock.mockReturnValue(50);
      expect(await fs.readdir("/")).toEqual(["y"]);
      clock.mockReturnValue(100);
      expect(await fs.readdir("/")).toEqual(["x"]);
      expect(await fs.exists("/x")).toBe(true);
      expect(await fs.exists("/y")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects unsupported timestamp changes without staging a rewrite", async () => {
    const { drive } = fixture({ "/": null, "/x": bytes("old") });
    const fs = new VercelDriveFs({ drive });
    await expect(fs.utimes("/x", new Date(), new Date())).rejects.toThrow(
      "ENOTSUP",
    );
    expect(fs.hasPendingChanges()).toBe(false);
  });
});
