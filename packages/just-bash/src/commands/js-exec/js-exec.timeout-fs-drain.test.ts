import { beforeAll, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";

/**
 * A filesystem whose writes complete later, like remote storage (#780).
 * The write is released by the test after js-exec's timeout has fired.
 */
class SlowWriteFs extends InMemoryFs {
  private releaseWrite!: () => void;
  readonly released: Promise<void>;

  constructor(files: Record<string, string>) {
    super(files);
    this.released = new Promise((resolve) => {
      this.releaseWrite = resolve;
    });
  }

  release(): void {
    this.releaseWrite();
  }

  override async writeFile(
    ...args: Parameters<InMemoryFs["writeFile"]>
  ): Promise<void> {
    await this.released;
    await super.writeFile(...args);
  }
}

/** A filesystem whose writes never complete. */
class NeverWriteFs extends InMemoryFs {
  override async writeFile(
    ..._args: Parameters<InMemoryFs["writeFile"]>
  ): Promise<void> {
    await new Promise<void>(() => {});
  }
}

/**
 * A filesystem whose mutations all wait on one gate, like remote storage.
 * Covers every filesystem change js-exec can make (#780).
 */
class GatedFs extends InMemoryFs {
  private openGate!: () => void;
  readonly gate: Promise<void>;

  constructor(files: Record<string, string>) {
    super(files);
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  open(): void {
    this.openGate();
  }

  override async writeFile(
    ...args: Parameters<InMemoryFs["writeFile"]>
  ): Promise<void> {
    await this.gate;
    await super.writeFile(...args);
  }

  override async appendFile(
    ...args: Parameters<InMemoryFs["appendFile"]>
  ): Promise<void> {
    await this.gate;
    await super.appendFile(...args);
  }

  override async cp(...args: Parameters<InMemoryFs["cp"]>): Promise<void> {
    await this.gate;
    await super.cp(...args);
  }

  override async mv(...args: Parameters<InMemoryFs["mv"]>): Promise<void> {
    await this.gate;
    await super.mv(...args);
  }

  override async rm(...args: Parameters<InMemoryFs["rm"]>): Promise<void> {
    await this.gate;
    await super.rm(...args);
  }

  override async mkdir(
    ...args: Parameters<InMemoryFs["mkdir"]>
  ): Promise<void> {
    await this.gate;
    await super.mkdir(...args);
  }

  override async symlink(
    ...args: Parameters<InMemoryFs["symlink"]>
  ): Promise<void> {
    await this.gate;
    await super.symlink(...args);
  }

  override async chmod(
    ...args: Parameters<InMemoryFs["chmod"]>
  ): Promise<void> {
    await this.gate;
    await super.chmod(...args);
  }
}

describe("js-exec timeout drains in-flight filesystem changes (#780)", () => {
  // The js-exec timeout counts from dispatch, so a cold worker can eat a
  // short deadline before the guest even starts. Warm the runtime up once,
  // and give the drain cases a 1500ms timeout with the write released
  // 300ms after it, so the guest is reliably blocked in the filesystem
  // call when the timeout fires.
  beforeAll(async () => {
    const warmup = new Bash({ javascript: true });
    await warmup.exec(`js-exec -c "console.log('warm')"`);
  }, 30000);

  it("lets the next command see a write that was still running at timeout", async () => {
    const fs = new SlowWriteFs({ "/out.txt": "old\n" });
    const bash = new Bash({
      executionLimits: { maxJsTimeoutMs: 1500 },
      fs,
      javascript: true,
    });
    setTimeout(() => fs.release(), 1800);
    const result = await bash.exec(
      `js-exec -c "require('fs').writeFileSync('/out.txt', 'new\\\\n')"; echo "js-exec exit $?"; cat /out.txt`,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("js-exec exit 124\nnew\n");
    expect(result.stderr).toBe(
      "js-exec: Execution timeout: exceeded 1500ms limit\n",
    );
    expect(await fs.readFile("/out.txt")).toBe("new\n");
  });

  it.each([
    [
      "writeFileSync",
      "require('fs').writeFileSync('/out', 'new')",
      "cat /out",
      "new",
      0,
    ],
    [
      "appendFileSync",
      "require('fs').appendFileSync('/out', '+new')",
      "cat /out",
      "old+new",
      0,
    ],
    [
      "copyFileSync",
      "require('fs').copyFileSync('/src', '/out')",
      "cat /out",
      "new",
      0,
    ],
    [
      "renameSync",
      "require('fs').renameSync('/src', '/out')",
      "cat /out",
      "new",
      0,
    ],
    [
      "rmSync",
      "require('fs').rmSync('/out')",
      "cat /out 2>&1",
      "cat: /out: No such file or directory\n",
      1,
    ],
    [
      "mkdirSync",
      "require('fs').mkdirSync('/dir')",
      "ls -d /dir 2>&1",
      "/dir\n",
      0,
    ],
    [
      "symlinkSync",
      "require('fs').symlinkSync('/src', '/link')",
      "readlink /link 2>&1",
      "/src\n",
      0,
    ],
    [
      "chmodSync",
      "require('fs').chmodSync('/out', 0o600)",
      "stat -c %a /out",
      "600\n",
      0,
    ],
  ] satisfies [string, string, string, string, number][])(
    "%s: the next command sees the change that was still running at timeout",
    { timeout: 30000 },
    async (_name, code, check, expectedCheck, expectedExit) => {
      const fs = new GatedFs({ "/out": "old", "/src": "new" });
      const bash = new Bash({
        executionLimits: { maxJsTimeoutMs: 1500 },
        fs,
        javascript: true,
      });
      setTimeout(() => fs.open(), 1800);
      const result = await bash.exec(
        `js-exec -c "${code}"; echo "js-exec exit $?"; ${check}`,
      );

      expect(result.exitCode).toBe(expectedExit);
      expect(result.stdout).toBe(`js-exec exit 124\n${expectedCheck}`);
      expect(result.stderr).toBe(
        "js-exec: Execution timeout: exceeded 1500ms limit\n",
      );
    },
  );

  it("does not wait forever when the in-flight write never completes", async () => {
    const fs = new NeverWriteFs({ "/out.txt": "old\n" });
    const bash = new Bash({
      executionLimits: { maxJsTimeoutMs: 200 },
      fs,
      javascript: true,
    });
    const started = Date.now();
    const result = await bash.exec(
      `js-exec -c "require('fs').writeFileSync('/out.txt', 'new\\\\n')"; echo done`,
    );
    const elapsedMs = Date.now() - started;

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("done\n");
    expect(result.stderr).toBe(
      "js-exec: Execution timeout: exceeded 200ms limit\n",
    );
    expect(await fs.readFile("/out.txt")).toBe("old\n");
    // Timeout (200ms) + one bounded drain budget (200ms), with slack.
    expect(elapsedMs).toBeLessThan(2000);
  });
});