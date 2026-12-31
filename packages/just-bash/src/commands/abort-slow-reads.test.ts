import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import type { DirentEntry, FsStat } from "../fs/interface.js";

// Taken before any command runs: the defense-in-depth box blocks the global
// during an execution, and a real disk's reads settle on the host's own timers.
const hostSetTimeout = setTimeout;
const pause = () =>
  new Promise<void>((resolve) => hostSetTimeout(resolve, 250));

/** Every read takes 250ms, longer than the 100ms cleanup grace after an abort. */
class SlowFs extends InMemoryFs {
  override async stat(path: string): Promise<FsStat> {
    await pause();
    return await super.stat(path);
  }
  override async lstat(path: string): Promise<FsStat> {
    await pause();
    return await super.lstat(path);
  }
  override async readdir(path: string): Promise<string[]> {
    await pause();
    return await super.readdir(path);
  }
  override async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    await pause();
    return await super.readdirWithFileTypes(path);
  }
  override async readFileBuffer(path: string): Promise<Uint8Array> {
    await pause();
    return await super.readFileBuffer(path);
  }
}

describe("commands that end with slow reads in flight", () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", record);
  });

  afterEach(() => {
    process.off("unhandledRejection", record);
  });

  it.each([
    "grep hello /t/a /t/b /t/c /t/d",
    "grep -r hello /t",
    "fgrep hello /t/a /t/b /t/c /t/d",
    "egrep hello /t/a /t/b /t/c /t/d",
    "rg hello /t",
    "tar -cf /o.tar /t",
    "tree /t",
    "ls -R /t",
    "du /t",
    "cp -r /t /u",
    "head /t/a",
    "bash /run",
  ])("leaves no unhandled rejection when aborted: %s", async (command) => {
    const files = {
      "/run": "cat /t/a /t/b",
      "/t/a": "hello",
      "/t/b": "",
      "/t/c": "",
      "/t/d": "",
    };
    const exits = await Promise.all(
      // Abort during the first read, the second, and the third.
      [100, 350, 600].map(async (abortAfterMs) => {
        const controller = new AbortController();
        hostSetTimeout(() => controller.abort(), abortAfterMs);
        const bash = new Bash({ fs: new SlowFs(files) });
        const result = await bash.exec(command, { signal: controller.signal });
        return result.exitCode;
      }),
    );
    // Long enough for every read still in flight to settle.
    await new Promise((resolve) => hostSetTimeout(resolve, 400));

    expect(exits).toEqual([124, 124, 124]);
    expect(unhandled).toEqual([]);
  });

  it.each([
    "shopt -s globstar; echo /t/**/*",
    "echo /t/*/*/*",
  ])("leaves no unhandled rejection when a glob hits its limit: %s", async (command) => {
    const files = Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [`/t/d${i}/e/f`, ""]),
    );
    const bash = new Bash({
      fs: new SlowFs(files),
      executionLimits: { maxGlobOperations: 30 },
    });
    const result = await bash.exec(command);
    // Long enough for every read still in flight to settle.
    await new Promise((resolve) => hostSetTimeout(resolve, 600));

    expect(result.exitCode).toBe(126);
    expect(unhandled).toEqual([]);
  });
});
