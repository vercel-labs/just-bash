import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadWriteFs } from "./read-write-fs.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("ReadWriteFs overlapping-root readers-writer synchronization", () => {
  let workDir: string;
  let root: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rwfs-concurrency-"));
    root = path.join(workDir, "root");
    fs.mkdirSync(root, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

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
