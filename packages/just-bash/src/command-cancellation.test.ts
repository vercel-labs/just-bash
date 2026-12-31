import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Bash } from "./Bash.js";
import { defineCommand } from "./custom-commands.js";
import { InMemoryFs } from "./fs/in-memory-fs/index.js";

const FILE_COUNT = 300;
// The global is blocked while a script runs.
const hostSetTimeout = setTimeout;

/**
 * Keeps the thread busy for 5ms per read, like a scan over larger files. Every
 * call still settles as a microtask, so the event loop never turns by itself.
 */
class BusyFs extends InMemoryFs {
  reads = 0;
  onFirstRead: (() => void) | undefined;

  override async readFileBuffer(path: string): Promise<Uint8Array> {
    if (this.reads++ === 0) this.onFirstRead?.();
    const end = Date.now() + 5;
    while (Date.now() < end) {}
    return super.readFileBuffer(path);
  }
}

function busyFs(): BusyFs {
  const files: Record<string, string> = Object.create(null);
  for (let i = 0; i < FILE_COUNT; i++) files[`/data/${i}.txt`] = "needle\n";
  return new BusyFs(files);
}

describe("cancelling commands on an in-memory filesystem", () => {
  beforeAll(async () => {
    // Commands load on first use, which would count against the deadline.
    await new Bash().exec("echo x | grep x | wc -l; cat /dev/null");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops a single command at the execution deadline", async () => {
    const fs = busyFs();
    const bash = new Bash({ fs, executionLimits: { maxExecutionTimeMs: 300 } });

    const result = await bash.exec("grep -r needle /data");

    expect(result).toMatchObject({
      stdout: "",
      stderr: "bash: grep exceeded its execution deadline\n",
      exitCode: 124,
    });
    expect(fs.reads).toBeGreaterThan(0);
    expect(fs.reads).toBeLessThan(FILE_COUNT);
  });

  it("stops a single command when a host timer aborts the signal", async () => {
    const fs = busyFs();
    const bash = new Bash({ fs });
    const controller = new AbortController();
    fs.onFirstRead = () => hostSetTimeout(() => controller.abort(), 10);

    const result = await bash.exec("grep -r needle /data", {
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      stdout: "",
      stderr: "bash: execution aborted\n",
      exitCode: 124,
    });
    expect(fs.reads).toBeLessThan(FILE_COUNT);
  });

  it("lets a host timer abort a loop of short commands", async () => {
    const fs = busyFs();
    const bash = new Bash({ fs });
    const controller = new AbortController();
    fs.onFirstRead = () => hostSetTimeout(() => controller.abort(), 10);

    const result = await bash.exec(
      "for f in /data/*.txt; do cat $f >/dev/null; done",
      { signal: controller.signal },
    );

    expect(result.exitCode).toBe(124);
    expect(fs.reads).toBeLessThan(FILE_COUNT);
  });

  it("does not change the result of a command that is not cancelled", async () => {
    const fs = busyFs();
    const bash = new Bash({ fs });

    const result = await bash.exec("grep -rl needle /data | wc -l");

    expect(result).toMatchObject({
      stdout: `${FILE_COUNT}\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(fs.reads).toBe(FILE_COUNT);
  });

  it("finishes a call that the command did not wait for", async () => {
    let outcome = "pending";
    const bash = new Bash({
      executionLimits: { maxExecutionTimeMs: Number.POSITIVE_INFINITY },
      customCommands: [
        defineCommand("detached", async (_args, ctx) => {
          ctx.fs.stat("/").then(
            () => {
              outcome = "finished";
            },
            (error: unknown) => {
              outcome = `rejected: ${error}`;
            },
          );
          return { stdout: "done\n", stderr: "", exitCode: 0 };
        }),
      ],
    });
    // Every look at the clock is one interval later, so the stat has to wait
    // for an event-loop turn.
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 50;
      return now;
    });

    const result = await bash.exec("detached");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result).toMatchObject({ stdout: "done\n", stderr: "", exitCode: 0 });
    expect(outcome).toBe("finished");
  });
});
