import { Drive } from "@vercel/drives";
import { Bash, InMemoryFs, latin1FromBytes, MountableFs } from "just-bash";
import { describe, expect, it, vi } from "vitest";
import type {
  DriveFsBatchOpLike,
  DriveFsFlushResultLike,
  DriveFsLike,
  DriveFsReaddirResultLike,
  DriveFsStatLike,
} from "./types.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

// The SDK requires Node 22.19. Exercise the same lookup contract with a
// structural stand-in on older runtimes that support injected filesystems.
vi.mock("@vercel/drives", async (importOriginal) => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 19)) return importOriginal();
  return {
    Drive: class {
      driveId = "drv_123";
      name = "my-drive";
      projectId = "prj_123";
      static get = vi.fn();
    },
  };
});

interface MockEntry {
  type: "file" | "dir" | "symlink";
  data?: Uint8Array;
  mode: number;
  mtime: number;
  linkTarget?: string;
}

class MockDriveError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? `${code}: mock drive error`);
    this.code = code;
  }
}

const enc = new TextEncoder();

class MockDriveFs implements DriveFsLike {
  readonly entries = new Map<string, MockEntry>();
  readonly snapshots = new Map<string, Map<string, MockEntry>>();
  readonly calls = {
    stat: 0,
    readdir: 0,
    readFile: 0,
    batch: 0,
  };
  pageSize = 2;
  includeSelfInReaddir = true;
  lagReads = false;
  private laggedView: Map<string, MockEntry> | null = null;
  private revisionCounter = 1;

  constructor(initial?: Array<[string, MockEntry]>) {
    this.entries.set("/", { type: "dir", mode: 0o755, mtime: 1000 });
    if (initial) {
      for (const [p, entry] of initial) {
        this.seed(p, entry);
      }
    }
  }

  seed(path: string, entry: MockEntry): void {
    const parts = path.split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      if (!this.entries.has(cur)) {
        this.entries.set(cur, { type: "dir", mode: 0o755, mtime: 1000 });
      }
    }
    this.entries.set(path, entry);
  }

  freezeLaggedReads(): void {
    this.lagReads = true;
    this.laggedView = new Map(this.entries);
  }

  createSnapshot(id: string): void {
    const copy = new Map<string, MockEntry>();
    for (const [k, v] of this.entries) {
      copy.set(k, {
        ...v,
        data: v.data ? new Uint8Array(v.data) : undefined,
      });
    }
    this.snapshots.set(id, copy);
  }

  private getReadMap(ref?: string): Map<string, MockEntry> {
    if (ref && ref !== "head") {
      const snap = this.snapshots.get(ref);
      if (!snap) throw new MockDriveError("snapshot_deleted");
      return snap;
    }
    if (this.lagReads && this.laggedView) {
      return this.laggedView;
    }
    return this.entries;
  }

  async stat(
    path: string,
    options?: { ref?: string; signal?: AbortSignal },
  ): Promise<DriveFsStatLike> {
    this.calls.stat++;
    options?.signal?.throwIfAborted();
    const map = this.getReadMap(options?.ref);
    const entry = map.get(path);
    if (!entry) throw new MockDriveError("ENOENT", `not found: ${path}`);
    return {
      path,
      type: entry.type,
      size: entry.data?.byteLength ?? 0,
      mode: entry.mode,
      mtime: entry.mtime,
      linkTarget: entry.linkTarget,
    };
  }

  async readdir(
    path = "/",
    options?: {
      ref?: string;
      recursive?: boolean;
      limit?: number;
      cursor?: string;
      signal?: AbortSignal;
    },
  ): Promise<DriveFsReaddirResultLike> {
    this.calls.readdir++;
    options?.signal?.throwIfAborted();
    const map = this.getReadMap(options?.ref);
    const dir = map.get(path);
    if (!dir) throw new MockDriveError("ENOENT", `not found: ${path}`);
    if (dir.type !== "dir") throw new MockDriveError("ENOTDIR");

    const results: DriveFsStatLike[] = [];
    if (this.includeSelfInReaddir) {
      results.push({
        path,
        type: "dir",
        size: 0,
        mode: dir.mode,
        mtime: dir.mtime,
      });
    }

    const prefix = path === "/" ? "/" : `${path}/`;
    for (const [k, v] of map) {
      if (k === path || !k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (!options?.recursive && rest.includes("/")) continue;
      results.push({
        path: k,
        type: v.type,
        size: v.data?.byteLength ?? 0,
        mode: v.mode,
        mtime: v.mtime,
        linkTarget: v.linkTarget,
      });
    }

    const pageSize = this.pageSize;
    return {
      entries: results.slice(0, pageSize),
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < results.length; i += pageSize) {
          options?.signal?.throwIfAborted();
          const page = results.slice(i, i + pageSize);
          for (const item of page) {
            yield item;
          }
        }
      },
    };
  }

  async readFile(
    path: string,
    options?: {
      ref?: string;
      encoding?: "utf8" | "utf-8" | null;
      signal?: AbortSignal;
    },
  ): Promise<string | Uint8Array> {
    this.calls.readFile++;
    options?.signal?.throwIfAborted();
    const map = this.getReadMap(options?.ref);
    const entry = map.get(path);
    if (!entry) throw new MockDriveError("ENOENT");
    if (entry.type === "dir") throw new MockDriveError("EISDIR");
    return new Uint8Array(entry.data ?? new Uint8Array(0));
  }

  async batch(
    ops: DriveFsBatchOpLike[],
    options?: { ifRevision?: string; flush?: boolean; signal?: AbortSignal },
  ): Promise<DriveFsFlushResultLike> {
    this.calls.batch++;
    options?.signal?.throwIfAborted();
    for (const op of ops) {
      if (op.op === "rm") {
        if (!this.entries.has(op.path)) {
          throw new MockDriveError("ENOENT", `rm missing: ${op.path}`);
        }
        const prefix = `${op.path}/`;
        for (const k of Array.from(this.entries.keys())) {
          if (k === op.path || k.startsWith(prefix)) {
            this.entries.delete(k);
          }
        }
      } else if (op.op === "mkdir") {
        this.seed(op.path, {
          type: "dir",
          mode: op.mode ?? 0o755,
          mtime: Date.now(),
        });
      } else if (op.op === "writeFile") {
        const bytes =
          typeof op.data === "string"
            ? enc.encode(op.data)
            : new Uint8Array(op.data);
        this.seed(op.path, {
          type: "file",
          data: bytes,
          mode: op.mode ?? 0o644,
          mtime: Date.now(),
        });
      }
    }
    return {
      revision: options?.flush ? `rev_${this.revisionCounter++}` : null,
    };
  }

  async flush(): Promise<DriveFsFlushResultLike> {
    return { revision: `rev_${this.revisionCounter++}` };
  }
}

describe("VercelDriveFs core operations", () => {
  it("accepts either a Drive object { fs } or drive.fs directly and gives a helpful error on Drive without .fs", async () => {
    const mock = new MockDriveFs([
      [
        "/hello.txt",
        { type: "file", data: enc.encode("world"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const viaDrive = new VercelDriveFs({ drive: { fs: mock } });
    const viaDriveFs = new VercelDriveFs({ drive: mock });

    expect(await viaDrive.readFile("/hello.txt")).toBe("world");
    expect(await viaDriveFs.readFile("/hello.txt")).toBe("world");

    // Drive instances without .fs explain how to supply a compatible client.
    const driveWithoutFs = new Drive({
      projectId: "prj_123",
      drive: {
        id: "drv_123",
        name: "my-drive",
        projectId: "prj_123",
        region: "iad1",
        maxSizeBytes: 1024 * 1024,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    expect(
      () =>
        new VercelDriveFs({
          // @ts-expect-error The SDK's Drive currently has no filesystem.
          drive: driveWithoutFs,
        }),
    ).toThrow(
      "drive.fs is not available on this Drive instance; pass a compatible DriveFsLike client",
    );
  });

  it("supports VercelDriveFs.open() delegating to Drive.get()", async () => {
    const mock = new MockDriveFs([
      [
        "/workspace/readme.md",
        { type: "file", data: enc.encode("hi\n"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const getSpy = vi.spyOn(Drive, "get").mockResolvedValue({
      fs: mock,
    } as unknown as Drive);

    try {
      const fs = await VercelDriveFs.open({
        drive: {
          name: "my-drive",
          token: "tok",
          projectId: "prj_1",
          teamId: "team_1",
        },
        root: "/workspace",
      });

      expect(getSpy).toHaveBeenCalledWith({
        name: "my-drive",
        token: "tok",
        projectId: "prj_1",
        teamId: "team_1",
        fetch: undefined,
        signal: undefined,
      });
      expect(await fs.readFile("/readme.md")).toBe("hi\n");

      // String shorthand
      const fsShort = await VercelDriveFs.open({ drive: "short-drive" });
      expect(getSpy).toHaveBeenLastCalledWith({
        name: "short-drive",
        fetch: undefined,
        signal: undefined,
      });
      expect(await fsShort.readFile("/workspace/readme.md")).toBe("hi\n");

      // Rejects partial credentials
      await expect(
        VercelDriveFs.open({ drive: { name: "bad", token: "only-token" } }),
      ).rejects.toThrow("token, projectId, and teamId must all be provided");
    } finally {
      getSpy.mockRestore();
    }
  });

  it("caches paginated readdir stats to avoid N+1 stat RPCs", async () => {
    const mock = new MockDriveFs([
      [
        "/dir/a.txt",
        { type: "file", data: enc.encode("a"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/dir/b.txt",
        { type: "file", data: enc.encode("bb"), mode: 0o755, mtime: 2000 },
      ],
      [
        "/dir/c.txt",
        { type: "file", data: enc.encode("ccc"), mode: 0o644, mtime: 3000 },
      ],
      [
        "/dir/sub/d.txt",
        { type: "file", data: enc.encode("dddd"), mode: 0o644, mtime: 4000 },
      ],
    ]);
    mock.pageSize = 2;

    const fs = new VercelDriveFs({ drive: mock });
    const dirents = await fs.readdirWithFileTypes("/dir");
    expect(dirents.map((d) => [d.name, d.isFile, d.isDirectory])).toEqual([
      ["a.txt", true, false],
      ["b.txt", true, false],
      ["c.txt", true, false],
      ["sub", false, true],
    ]);

    const statCallsBefore = mock.calls.stat;
    expect((await fs.stat("/dir/a.txt")).size).toBe(1);
    expect((await fs.stat("/dir/b.txt")).mode).toBe(0o755);
    expect((await fs.stat("/dir/c.txt")).size).toBe(3);
    expect((await fs.stat("/dir/sub")).isDirectory).toBe(true);
    expect(mock.calls.stat).toBe(statCallsBefore);
    expect(await fs.exists("/dir/missing.txt")).toBe(false);
    expect(mock.calls.stat).toBe(statCallsBefore);
  });

  it("handles readdir implementations that omit self entry", async () => {
    const mock = new MockDriveFs([
      [
        "/notes/one.txt",
        { type: "file", data: enc.encode("1"), mode: 0o644, mtime: 1000 },
      ],
    ]);
    mock.includeSelfInReaddir = false;

    const fs = new VercelDriveFs({ drive: mock });
    expect(await fs.readdir("/notes")).toEqual(["one.txt"]);
  });

  it("provides instant read-after-write consistency even under lagged remote reads", async () => {
    const mock = new MockDriveFs([
      [
        "/file.txt",
        { type: "file", data: enc.encode("v1"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/gone.txt",
        { type: "file", data: enc.encode("bye"), mode: 0o644, mtime: 1000 },
      ],
    ]);
    mock.freezeLaggedReads();

    const fs = new VercelDriveFs({ drive: mock });
    expect(await fs.readFile("/file.txt")).toBe("v1");

    await fs.writeFile("/file.txt", "v2");
    await fs.appendFile("/file.txt", "-plus");
    await fs.writeFile("/new.txt", "fresh");
    await fs.rm("/gone.txt");

    expect(await fs.readFile("/file.txt")).toBe("v2-plus");
    expect(await fs.readFile("/new.txt")).toBe("fresh");
    expect(await fs.exists("/gone.txt")).toBe(false);
    expect(await fs.readdir("/")).toEqual(["file.txt", "new.txt"]);

    const res = await fs.flush();
    expect(res.revision).toBe("rev_1");
    expect(fs.hasPendingChanges()).toBe(false);

    expect(await fs.readFile("/file.txt")).toBe("v2-plus");
    expect(await fs.readFile("/new.txt")).toBe("fresh");
    expect(await fs.exists("/gone.txt")).toBe(false);
    expect(await fs.readdir("/")).toEqual(["file.txt", "new.txt"]);
  });

  it("supports directory delete + recreate (opaque dir) without old remote children resurfacing", async () => {
    const mock = new MockDriveFs([
      [
        "/dir/old1.txt",
        { type: "file", data: enc.encode("1"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/dir/old2.txt",
        { type: "file", data: enc.encode("2"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock });
    await fs.rm("/dir", { recursive: true });
    expect(await fs.exists("/dir")).toBe(false);
    expect(await fs.exists("/dir/old1.txt")).toBe(false);

    await fs.mkdir("/dir");
    await fs.writeFile("/dir/new.txt", "fresh");

    expect(await fs.readdir("/dir")).toEqual(["new.txt"]);
    expect(await fs.exists("/dir/old1.txt")).toBe(false);

    await fs.flush();
    expect(mock.entries.has("/dir/old1.txt")).toBe(false);
    expect(mock.entries.has("/dir/old2.txt")).toBe(false);
    expect(mock.entries.has("/dir/new.txt")).toBe(true);
  });

  it("supports root scoping and mountPoint isolation", async () => {
    const mock = new MockDriveFs([
      [
        "/secret.txt",
        {
          type: "file",
          data: enc.encode("top-secret"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
      [
        "/projects/app/index.ts",
        {
          type: "file",
          data: enc.encode("export {};\n"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
    ]);

    const fs = new VercelDriveFs({
      drive: mock,
      root: "/projects/app",
      mountPoint: "/workspace",
    });

    expect(fs.getRoot()).toBe("/projects/app");
    expect(fs.getMountPoint()).toBe("/workspace");
    expect(await fs.readdir("/")).toEqual(["workspace"]);
    expect(await fs.readFile("/workspace/index.ts")).toBe("export {};\n");
    expect(await fs.exists("/workspace/../../secret.txt")).toBe(false);

    await fs.writeFile("/tmp/scratch.txt", "local-only");
    expect(await fs.readFile("/tmp/scratch.txt")).toBe("local-only");
    expect(fs.hasPendingChanges()).toBe(false);

    await fs.writeFile("/workspace/out.txt", "hello");
    expect(fs.hasPendingChanges()).toBe(true);
    await fs.flush();
    expect(mock.entries.has("/projects/app/out.txt")).toBe(true);
    expect(mock.entries.has("/tmp/scratch.txt")).toBe(false);
  });

  it("automatically enforces read-only mode on immutable snapshots (ref !== 'head')", async () => {
    const mock = new MockDriveFs([
      [
        "/doc.txt",
        { type: "file", data: enc.encode("v1"), mode: 0o644, mtime: 1000 },
      ],
    ]);
    mock.createSnapshot("snap_1");
    mock.seed("/doc.txt", {
      type: "file",
      data: enc.encode("v2"),
      mode: 0o644,
      mtime: 2000,
    });

    const snapFs = new VercelDriveFs({
      drive: mock,
      ref: "snap_1",
      readOnly: false,
    });
    expect(snapFs.isReadOnly()).toBe(true);
    expect(await snapFs.readFile("/doc.txt")).toBe("v1");
    await expect(snapFs.writeFile("/doc.txt", "x")).rejects.toThrow("EROFS");
    await expect(snapFs.mkdir("/new")).rejects.toThrow("EROFS");
    await expect(snapFs.rm("/doc.txt")).rejects.toThrow("EROFS");
    await expect(snapFs.flush()).rejects.toThrow("EROFS");
  });

  it("supports preload() / warmCache() and getAllPaths() for globbing", async () => {
    const mock = new MockDriveFs([
      [
        "/src/a.ts",
        { type: "file", data: enc.encode("a"), mode: 0o644, mtime: 1000 },
      ],
      [
        "/src/nested/b.ts",
        { type: "file", data: enc.encode("b"), mode: 0o644, mtime: 1000 },
      ],
      ["/empty", { type: "dir", mode: 0o755, mtime: 1000 }],
    ]);

    const fs = new VercelDriveFs({ drive: mock });
    const count = await fs.warmCache();
    expect(count).toBeGreaterThanOrEqual(4);
    expect(mock.calls.readdir).toBe(1);

    const all = fs.getAllPaths();
    expect(all).toContain("/src/a.ts");
    expect(all).toContain("/src/nested/b.ts");
    expect(all).toContain("/empty");

    const statBefore = mock.calls.stat;
    const readdirBefore = mock.calls.readdir;
    expect(await fs.readdir("/empty")).toEqual([]);
    expect(await fs.readdir("/src")).toEqual(["a.ts", "nested"]);
    expect(mock.calls.stat).toBe(statBefore);
    expect(mock.calls.readdir).toBe(readdirBefore);
  });

  it("supports cp, mv, chmod and readFileBytes, and rejects link and utimes", async () => {
    const mock = new MockDriveFs([
      [
        "/src/a.txt",
        { type: "file", data: enc.encode("alpha"), mode: 0o640, mtime: 1000 },
      ],
      [
        "/src/sub/b.txt",
        { type: "file", data: enc.encode("beta"), mode: 0o644, mtime: 1000 },
      ],
    ]);

    const fs = new VercelDriveFs({ drive: mock });

    await fs.cp("/src/a.txt", "/copy-a.txt");
    expect(await fs.readFile("/copy-a.txt")).toBe("alpha");
    expect((await fs.stat("/copy-a.txt")).mode).toBe(0o640);

    await fs.cp("/src", "/src-copy", { recursive: true });
    expect(await fs.readFile("/src-copy/sub/b.txt")).toBe("beta");

    await fs.mv("/src", "/moved");
    expect(await fs.exists("/src")).toBe(false);
    expect(await fs.readFile("/moved/a.txt")).toBe("alpha");
    expect(await fs.readFile("/moved/sub/b.txt")).toBe("beta");

    await fs.chmod("/moved/a.txt", 0o755);
    expect((await fs.stat("/moved/a.txt")).mode).toBe(0o755);
    const ts = new Date(1_700_000_000_000);
    const previous = (await fs.stat("/moved/a.txt")).mtime;
    await expect(fs.utimes("/moved/a.txt", ts, ts)).rejects.toThrow("ENOTSUP");
    expect((await fs.stat("/moved/a.txt")).mtime).toEqual(previous);

    await expect(fs.link("/moved/a.txt", "/linked-a.txt")).rejects.toThrow(
      "ENOTSUP",
    );
    expect(await fs.exists("/linked-a.txt")).toBe(false);

    const bin = new Uint8Array([0x00, 0x7f, 0x80, 0xff]);
    await fs.writeFile("/bin.dat", bin);
    const rawBytes = await fs.readFileBytes("/bin.dat");
    expect(latin1FromBytes(rawBytes)).toBe("\x00\x7f\x80\xff");
    expect(Array.from(await fs.readFileBuffer("/bin.dat"))).toEqual([
      0, 127, 128, 255,
    ]);

    await fs.flush();
    expect(mock.entries.has("/src")).toBe(false);
    expect(mock.entries.has("/src/a.txt")).toBe(false);
    expect(mock.entries.get("/moved/a.txt")?.mode).toBe(0o755);
  });

  it("lets mktemp reject a drive without atomic exclusive creation", async () => {
    const fs = new VercelDriveFs({ drive: new MockDriveFs() });
    const bash = new Bash({ fs, cwd: "/" });
    const result = await bash.exec("mktemp /secret.XXXXXX");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "filesystem cannot create entries atomically",
    );
    expect(await fs.readdir("/")).toEqual([]);
    expect(fs.hasPendingChanges()).toBe(false);
  });

  it("works seamlessly with Bash pipelines (sed -i, sort -o, tar -cf/-xf, grep) and MountableFs", async () => {
    const mock = new MockDriveFs([
      [
        "/notes/todo.txt",
        {
          type: "file",
          data: enc.encode("beta\nalpha\ngamma\n"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
      [
        "/notes/done.txt",
        {
          type: "file",
          data: enc.encode("alpha done\n"),
          mode: 0o644,
          mtime: 1000,
        },
      ],
    ]);

    const driveFs = new VercelDriveFs({ drive: mock });
    await driveFs.preload();

    const mountable = new MountableFs({
      base: new InMemoryFs({ "/local.txt": "from-local\n" }),
      mounts: [{ mountPoint: "/drive", filesystem: driveFs }],
    });

    const bash = new Bash({ fs: mountable, cwd: "/drive" });
    const res = await bash.exec(
      [
        "ls -1 notes",
        "grep -rn alpha notes | sort",
        "sort -o notes/sorted.txt notes/todo.txt",
        "sed -i 's/alpha/ALPHA/' notes/sorted.txt",
        "cat notes/sorted.txt",
        "tar -cf /tmp/notes.tar notes/sorted.txt",
        "mkdir -p extracted && tar -xf /tmp/notes.tar -C extracted",
        "cat extracted/notes/sorted.txt",
        "cp /local.txt notes/copied.txt",
        "cat notes/copied.txt",
      ].join(" && "),
    );

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      [
        "done.txt",
        "todo.txt",
        "notes/done.txt:1:alpha done",
        "notes/todo.txt:2:alpha",
        "ALPHA",
        "beta",
        "gamma",
        "ALPHA",
        "beta",
        "gamma",
        "from-local",
        "",
      ].join("\n"),
    );

    const flushed = await driveFs.flush();
    expect(flushed.opsApplied).toBe(3);
    expect(
      new TextDecoder().decode(mock.entries.get("/notes/sorted.txt")?.data),
    ).toBe("ALPHA\nbeta\ngamma\n");
    expect(
      new TextDecoder().decode(
        mock.entries.get("/extracted/notes/sorted.txt")?.data,
      ),
    ).toBe("ALPHA\nbeta\ngamma\n");
    expect(
      new TextDecoder().decode(mock.entries.get("/notes/copied.txt")?.data),
    ).toBe("from-local\n");
  });
});
