import {
  Bash,
  DefenseInDepthBox,
  defineCommand,
  SecurityViolationError,
} from "just-bash";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DriveFsLike,
  DriveFsReaddirResultLike,
  DriveFsStatLike,
} from "./types.js";
import { VercelDriveFs } from "./vercel-drive-fs.js";

const enc = new TextEncoder();

class MockError extends Error {
  code: string;
  constructor(code: string) {
    super(`${code}: mock`);
    this.code = code;
  }
}

function createSymlinkMock(
  entries: Map<
    string,
    {
      type: "file" | "dir" | "symlink";
      data?: Uint8Array;
      linkTarget?: string;
      mode?: number;
    }
  >,
  onCall?: () => Promise<void>,
): DriveFsLike {
  return {
    async stat(path: string): Promise<DriveFsStatLike> {
      await onCall?.();
      const e = entries.get(path);
      if (!e) throw new MockError("ENOENT");
      return {
        path,
        type: e.type,
        size: e.data?.byteLength ?? 0,
        mode: e.mode ?? (e.type === "dir" ? 0o755 : 0o644),
        mtime: 1000,
        linkTarget: e.linkTarget,
      };
    },
    async readdir(path = "/"): Promise<DriveFsReaddirResultLike> {
      await onCall?.();
      const dir = entries.get(path);
      if (!dir) throw new MockError("ENOENT");
      if (dir.type !== "dir") throw new MockError("ENOTDIR");
      const prefix = path === "/" ? "/" : `${path}/`;
      const items: DriveFsStatLike[] = [];
      for (const [k, v] of entries) {
        if (k === path || !k.startsWith(prefix)) continue;
        if (k.slice(prefix.length).includes("/")) continue;
        items.push({
          path: k,
          type: v.type,
          size: v.data?.byteLength ?? 0,
          mode: v.mode ?? (v.type === "dir" ? 0o755 : 0o644),
          mtime: 1000,
          linkTarget: v.linkTarget,
        });
      }
      return {
        async *[Symbol.asyncIterator]() {
          await onCall?.();
          for (const item of items) yield item;
        },
      };
    },
    async readFile(path: string): Promise<Uint8Array> {
      await onCall?.();
      const e = entries.get(path);
      if (!e) throw new MockError("ENOENT");
      if (e.type === "dir") throw new MockError("EISDIR");
      return new Uint8Array(e.data ?? new Uint8Array(0));
    },
    async batch() {
      await onCall?.();
      return { revision: "rev_1" };
    },
    async flush() {
      await onCall?.();
      return { revision: "rev_1" };
    },
  };
}

describe("VercelDriveFs security & edge cases", () => {
  afterEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  it("works under Bash({ defenseInDepth: true }) when drive.fs calls globalThis.fetch while keeping untrusted fetch blocked", async () => {
    let driveFetchCalls = 0;
    const entries = new Map([
      ["/", { type: "dir" as const }],
      [
        "/greeting.txt",
        { type: "file" as const, data: enc.encode("hello from fetch\n") },
      ],
    ]);

    const driveFs = createSymlinkMock(entries, async () => {
      const resp = await globalThis.fetch("data:text/plain,ok");
      expect(await resp.text()).toBe("ok");
      driveFetchCalls++;
    });

    const vfs = new VercelDriveFs({ drive: driveFs });
    let untrustedFetchBlocked = false;
    const probeFetch = defineCommand(
      "probe-fetch",
      async () => {
        try {
          await globalThis.fetch("data:text/plain,should-block");
          return { stdout: "UNBLOCKED\n", stderr: "", exitCode: 0 };
        } catch (error) {
          if (error instanceof SecurityViolationError) {
            untrustedFetchBlocked = true;
            return { stdout: "BLOCKED\n", stderr: "", exitCode: 0 };
          }
          throw error;
        }
      },
      { trusted: false },
    );

    const bash = new Bash({
      fs: vfs,
      cwd: "/",
      defenseInDepth: true,
      customCommands: [probeFetch],
    });

    const okRes = await bash.exec(
      "ls / && cat /greeting.txt && echo next > /out.txt && cat /out.txt",
    );
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stderr).toBe("");
    expect(okRes.stdout).toBe("greeting.txt\nhello from fetch\nnext\n");
    expect(driveFetchCalls).toBeGreaterThan(0);

    const blockedRes = await bash.exec("cat /greeting.txt && probe-fetch");
    expect(untrustedFetchBlocked).toBe(true);
    expect(blockedRes.exitCode).toBe(1);
    expect(blockedRes.stderr).toContain("security violation");

    const flushRes = await vfs.flush();
    expect(flushRes.revision).toBe("rev_1");
  });

  it("enforces default-deny symlink posture (allowSymlinks: false)", async () => {
    const entries = new Map([
      ["/", { type: "dir" as const }],
      ["/real.txt", { type: "file" as const, data: enc.encode("secret") }],
      ["/dir", { type: "dir" as const }],
      ["/dir/inner.txt", { type: "file" as const, data: enc.encode("inner") }],
      ["/link.txt", { type: "symlink" as const, linkTarget: "/real.txt" }],
      ["/dirlink", { type: "symlink" as const, linkTarget: "/dir" }],
    ]);
    const fs = new VercelDriveFs({ drive: createSymlinkMock(entries) });

    expect((await fs.lstat("/link.txt")).isSymbolicLink).toBe(true);
    expect(await fs.readlink("/link.txt")).toBe("/real.txt");
    const dirents = await fs.readdirWithFileTypes("/");
    expect(dirents.find((d) => d.name === "link.txt")?.isSymbolicLink).toBe(
      true,
    );

    await expect(fs.stat("/link.txt")).rejects.toThrow("EACCES");
    await expect(fs.readFile("/link.txt")).rejects.toThrow("EACCES");
    await expect(fs.writeFile("/link.txt", "overwrite")).rejects.toThrow(
      "EACCES",
    );
    await expect(fs.appendFile("/link.txt", "append")).rejects.toThrow(
      "EACCES",
    );
    await expect(fs.readdir("/dirlink")).rejects.toThrow("EACCES");
    await expect(fs.readFile("/dirlink/inner.txt")).rejects.toThrow("EACCES");
    await expect(fs.lstat("/dirlink/inner.txt")).rejects.toThrow("EACCES");
    await expect(fs.realpath("/link.txt")).rejects.toThrow("EACCES");
    await expect(fs.symlink("/real.txt", "/new-link")).rejects.toThrow(
      "EACCES",
    );
  });

  it("supports allowSymlinks: true with root-escape containment, loop detection, overlay visibility, and sort -o symlink replacement", async () => {
    const entries = new Map([
      ["/", { type: "dir" as const }],
      ["/outside.txt", { type: "file" as const, data: enc.encode("OUTSIDE") }],
      ["/sub", { type: "dir" as const }],
      ["/sub/real.txt", { type: "file" as const, data: enc.encode("inside") }],
      ["/sub/in.txt", { type: "file" as const, data: enc.encode("b\na\n") }],
      ["/sub/ok-rel", { type: "symlink" as const, linkTarget: "real.txt" }],
      [
        "/sub/ok-abs",
        { type: "symlink" as const, linkTarget: "/sub/real.txt" },
      ],
      [
        "/sub/escape-rel",
        { type: "symlink" as const, linkTarget: "../outside.txt" },
      ],
      [
        "/sub/escape-abs",
        { type: "symlink" as const, linkTarget: "/outside.txt" },
      ],
      ["/sub/loop-a", { type: "symlink" as const, linkTarget: "loop-b" }],
      ["/sub/loop-b", { type: "symlink" as const, linkTarget: "loop-a" }],
    ]);

    const fs = new VercelDriveFs({
      drive: createSymlinkMock(entries),
      root: "/sub",
      allowSymlinks: true,
    });

    expect(await fs.readFile("/ok-rel")).toBe("inside");
    expect(await fs.readFile("/ok-abs")).toBe("inside");
    expect(await fs.realpath("/ok-rel")).toBe("/real.txt");

    await fs.writeFile("/real.txt", "updated-locally");
    expect(await fs.readFile("/ok-rel")).toBe("updated-locally");

    await expect(fs.readFile("/escape-rel")).rejects.toThrow("EACCES");
    await expect(fs.readFile("/escape-abs")).rejects.toThrow("EACCES");
    await expect(fs.writeFile("/escape-rel", "pwn")).rejects.toThrow("EACCES");
    expect(await fs.readlink("/escape-rel")).toBe("outside.txt");
    expect(await fs.readlink("/escape-abs")).toBe("outside.txt");

    await expect(fs.stat("/loop-a")).rejects.toThrow("ELOOP");
    await expect(fs.readFile("/loop-a")).rejects.toThrow("ELOOP");
    await expect(fs.realpath("/loop-a")).rejects.toThrow("ELOOP");

    // sort -o replaces symlink without clobbering /real.txt
    const bash = new Bash({ fs, cwd: "/" });
    const sortRes = await bash.exec("sort -o /ok-rel /in.txt");
    expect(sortRes).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
    expect(await fs.readFile("/ok-rel")).toBe("a\nb\n");
    expect((await fs.lstat("/ok-rel")).isSymbolicLink).toBe(false);
    expect(await fs.readFile("/real.txt")).toBe("updated-locally");
  });

  it("evicts clean remote content cache LRU-first and throws ENOSPC when dirty overlay exceeds maxMemoryBytes", async () => {
    let readFileCount = 0;
    const entries = new Map([
      ["/", { type: "dir" as const }],
      ["/r1.bin", { type: "file" as const, data: new Uint8Array(60).fill(1) }],
      ["/r2.bin", { type: "file" as const, data: new Uint8Array(60).fill(2) }],
    ]);
    const mock = createSymlinkMock(entries);
    const origReadFile = mock.readFile.bind(mock);
    mock.readFile = async (p, opts) => {
      readFileCount++;
      return origReadFile(p, opts);
    };

    const fs = new VercelDriveFs({ drive: mock, maxMemoryBytes: 100 });

    await fs.readFileBuffer("/r1.bin");
    await fs.readFileBuffer("/r2.bin");
    expect(readFileCount).toBe(2);

    await fs.readFileBuffer("/r2.bin");
    expect(readFileCount).toBe(2);
    await fs.readFileBuffer("/r1.bin");
    expect(readFileCount).toBe(3);

    await fs.writeFile("/dirty.bin", new Uint8Array(80));
    expect((await fs.stat("/dirty.bin")).size).toBe(80);

    await expect(
      fs.writeFile("/overflow.bin", new Uint8Array(30)),
    ).rejects.toThrow("ENOSPC");

    await fs.rm("/dirty.bin");
    await fs.writeFile("/fits.bin", new Uint8Array(90));
    expect((await fs.stat("/fits.bin")).size).toBe(90);
  });

  it("rejects NUL bytes, trailing-slash writes, and safely handles prototype-chain path keys", async () => {
    const entries = new Map([["/", { type: "dir" as const }]]);
    const fs = new VercelDriveFs({ drive: createSymlinkMock(entries) });

    await expect(fs.readFile("/bad\0path")).rejects.toThrow("ENOENT");
    await expect(fs.writeFile("/bad\0path", "x")).rejects.toThrow("ENOENT");
    expect(await fs.exists("/bad\0path")).toBe(false);
    await expect(fs.writeFile("/file/", "x")).rejects.toThrow("EISDIR");
    await expect(fs.appendFile("/file/", "x")).rejects.toThrow("EISDIR");

    const protoKeys = [
      "constructor",
      "__proto__",
      "prototype",
      "hasOwnProperty",
      "toString",
      "valueOf",
    ];
    for (const key of protoKeys) {
      await fs.writeFile(`/${key}`, `val-${key}`);
      expect(await fs.readFile(`/${key}`)).toBe(`val-${key}`);
    }
    expect(await fs.readdir("/")).toEqual([...protoKeys].sort());
    expect(Object.hasOwn(Object.prototype, "val-__proto__")).toBe(false);
  });

  it("propagates fatal execution errors without swallowing them", async () => {
    const abortErr = new Error("aborted");
    abortErr.name = "ExecutionAbortedError";
    const limitErr = new Error("limit");
    limitErr.name = "ExecutionLimitError";
    const secErr = new SecurityViolationError("blocked", {
      timestamp: 0,
      type: "module_load",
      message: "blocked",
      path: "test",
      stack: "",
      executionId: "test",
    });

    for (const err of [abortErr, limitErr, secErr]) {
      const failingDrive: DriveFsLike = {
        async stat() {
          throw err;
        },
        async readdir() {
          throw err;
        },
        async readFile() {
          throw err;
        },
      };
      const fs = new VercelDriveFs({ drive: failingDrive });
      await expect(fs.exists("/a")).rejects.toThrow(err);
      await expect(fs.stat("/a")).rejects.toThrow(err);
    }
  });

  it("respects cacheTtlMs and invalidateCache() without discarding dirty overlay writes", async () => {
    let remoteVersion = "v1";
    let readCount = 0;
    const driveFs: DriveFsLike = {
      async stat(path) {
        if (path === "/") {
          return {
            path: "/",
            type: "dir",
            size: 0,
            mode: 0o755,
            mtime: 1000,
          };
        }
        if (path === "/doc.txt") {
          return {
            path: "/doc.txt",
            type: "file",
            size: remoteVersion.length,
            mode: 0o644,
            mtime: 1000,
          };
        }
        throw new MockError("ENOENT");
      },
      async readdir() {
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              path: "/doc.txt",
              type: "file",
              size: remoteVersion.length,
              mode: 0o644,
              mtime: 1000,
            };
          },
        };
      },
      async readFile() {
        readCount++;
        return enc.encode(remoteVersion);
      },
    };

    const fs = new VercelDriveFs({ drive: driveFs, cacheTtlMs: 0 });
    await fs.writeFile("/dirty.txt", "keep-me");
    expect(await fs.readFile("/doc.txt")).toBe("v1");
    remoteVersion = "v2";
    expect(await fs.readFile("/doc.txt")).toBe("v2");
    expect(readCount).toBe(2);
    expect(await fs.readFile("/dirty.txt")).toBe("keep-me");

    const cachedFs = new VercelDriveFs({ drive: driveFs });
    await cachedFs.writeFile("/local.txt", "stay-dirty");
    expect(await cachedFs.readFile("/doc.txt")).toBe("v2");
    remoteVersion = "v3";
    expect(await cachedFs.readFile("/doc.txt")).toBe("v2");
    cachedFs.invalidateCache("/doc.txt");
    expect(await cachedFs.readFile("/doc.txt")).toBe("v3");
    expect(await cachedFs.readFile("/local.txt")).toBe("stay-dirty");
  });

  it("blocks concurrent untrusted commands and Promise.then callbacks while a slow drive RPC is suspended in runTrustedAsync", async () => {
    let releaseRead: (() => void) | undefined;
    let readEntered: (() => void) | undefined;
    const readStarted = new Promise<void>((resolve) => {
      readEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const slowDrive: DriveFsLike = {
      async stat(path) {
        if (path === "/") {
          return { path: "/", type: "dir", size: 0, mode: 0o755, mtime: 1000 };
        }
        if (path === "/slow.txt") {
          return {
            path: "/slow.txt",
            type: "file",
            size: 2,
            mode: 0o644,
            mtime: 1000,
          };
        }
        throw new MockError("ENOENT");
      },
      async readdir() {
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              path: "/slow.txt",
              type: "file",
              size: 2,
              mode: 0o644,
              mtime: 1000,
            };
          },
        };
      },
      async readFile() {
        readEntered?.();
        await gate;
        const resp = await globalThis.fetch("data:text/plain,ok");
        return enc.encode(await resp.text());
      },
    };

    const vfs = new VercelDriveFs({ drive: slowDrive });

    // PoC 1A: concurrent untrusted custom command (`trusted: false`) trying
    // fetch, Function, and process.env while `vfs.readFile` is suspended in flight.
    const blockedFlags = {
      fetch: false,
      fn: false,
      env: false,
    };
    const raceAttack = defineCommand(
      "race-attack",
      async (_args, ctx) => {
        const readPromise = ctx.fs.readFile("/slow.txt");
        await readStarted;

        try {
          await globalThis.fetch("data:text/plain,leak");
        } catch (err) {
          if (err instanceof SecurityViolationError) blockedFlags.fetch = true;
        }
        try {
          new Function("return 1")();
        } catch (err) {
          if (err instanceof SecurityViolationError) blockedFlags.fn = true;
        }
        try {
          void process.env.PATH;
        } catch (err) {
          if (err instanceof SecurityViolationError) blockedFlags.env = true;
        }

        releaseRead?.();
        const text = await readPromise;
        return { stdout: text, stderr: "", exitCode: 0 };
      },
      { trusted: false },
    );

    const bash = new Bash({
      fs: vfs,
      cwd: "/",
      defenseInDepth: true,
      customCommands: [raceAttack],
    });

    const res = await bash.exec("race-attack");
    expect(blockedFlags).toEqual({ fetch: true, fn: true, env: true });
    // Strict-mode violation latch aborts execution even when the command catches errors.
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("security violation");

    // PoC 1B: untrusted Promise.then callback firing inside handle.run() while
    // a slow drive RPC is suspended on the exact same executionId.
    DefenseInDepthBox.resetInstance();
    let releaseRead2: (() => void) | undefined;
    let readEntered2: (() => void) | undefined;
    const readStarted2 = new Promise<void>((resolve) => {
      readEntered2 = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      releaseRead2 = resolve;
    });
    const slowDrive2: DriveFsLike = {
      ...slowDrive,
      async readFile() {
        readEntered2?.();
        await gate2;
        return enc.encode("ok");
      },
    };
    const vfs2 = new VercelDriveFs({ drive: slowDrive2 });
    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();
    try {
      let thenFetchBlocked = false;
      let thenFnBlocked = false;
      let readResult = "";
      await handle.run(async () => {
        const readPromise = vfs2.readFile("/slow.txt");
        await readStarted2;
        await Promise.resolve().then(async () => {
          try {
            await globalThis.fetch("data:text/plain,leak");
          } catch (err) {
            if (err instanceof SecurityViolationError) thenFetchBlocked = true;
          }
          try {
            new Function("return 1")();
          } catch (err) {
            if (err instanceof SecurityViolationError) thenFnBlocked = true;
          }
        });
        releaseRead2?.();
        readResult = await readPromise;
      });
      expect(readResult).toBe("ok");
      expect(thenFetchBlocked).toBe(true);
      expect(thenFnBlocked).toBe(true);
    } finally {
      handle.deactivate();
    }
  });
});
