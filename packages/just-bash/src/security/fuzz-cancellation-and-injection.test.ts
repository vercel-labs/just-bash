import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { defineCommand } from "../custom-commands.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";
import { DefenseInDepthBox } from "./defense-in-depth-box.js";

const FUZZ_SEED = Number.parseInt(process.env.FUZZ_SEED ?? "2026", 10);
const FUZZ_SCALE = Math.max(
  1,
  Number.parseInt(process.env.FUZZ_SCALE ?? "1", 10),
);

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

async function snapshotVirtualFs(bash: Bash): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    let entries: string[];
    try {
      entries = await bash.fs.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      const full = dir === "/" ? `/${entry}` : `${dir}/${entry}`;
      if (
        full === "/proc" ||
        full === "/dev" ||
        full === "/bin" ||
        full === "/usr"
      ) {
        continue;
      }
      try {
        const stat = await bash.fs.lstat(full);
        if (stat.isDirectory) {
          snapshot.set(full, "<DIR>");
          await walk(full);
        } else if (stat.isFile) {
          snapshot.set(full, await bash.fs.readFile(full));
        }
      } catch {
        // ignore transient entries
      }
    }
  };
  await walk("/");
  return snapshot;
}

function diffSnapshots(
  before: Map<string, string>,
  after: Map<string, string>,
): string[] {
  const diffs: string[] = [];
  for (const [key, val] of after) {
    if (!before.has(key)) diffs.push(`CREATED:${key}`);
    else if (before.get(key) !== val) diffs.push(`MODIFIED:${key}`);
  }
  for (const key of before.keys()) {
    if (!after.has(key)) diffs.push(`DELETED:${key}`);
  }
  return diffs;
}

const HOSTILE_PAYLOADS = [
  "; touch /pwn",
  "$(touch /pwn)",
  "`touch /pwn`",
  "a'b\"c\\nd$IFS$PATH",
  "a\ntouch /pwn\nb",
  "a|touch /pwn",
  "a&&touch /pwn",
  "a > /pwn",
  "-v",
  "-p",
  "-V",
  "--",
  "-exec",
  "{}",
  "*",
  "?",
  "[a-z]",
  "FOO=bar",
  "ENV=/trigger.sh",
  "BASH_ENV=/trigger.sh",
  "SHELLOPTS=errexit",
  "IFS=:",
] as const;

describe("Structured Fuzzing: Nested-Exec Injection & Cancellation Boundaries", () => {
  afterEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  describe("Generator 1: Cartesian Nested-Exec Quoting & Option-Injection Matrix", () => {
    it("preserves hostile arguments verbatim across xargs, env, timeout, time, bash -c, and help", async () => {
      const bash = new Bash({ defenseInDepth: true });
      await bash.fs.writeFile("/trigger.sh", "touch /pwn\n");

      const wrappers = [
        "xargs -0 printf '%s\\n' < /item.bin",
        "xargs -0 -I {} printf '%s\\n' {} < /item.bin",
        "xargs -0 -P 2 -n 1 printf '%s\\n' < /item.bin",
        "xargs -0 -- printf '%s\\n' < /item.bin",
        "xargs -0 env -- printf '%s\\n' < /item.bin",
        "xargs -0 env FOO=1 -- printf '%s\\n' < /item.bin",
        "xargs -0 timeout -- 2 printf '%s\\n' < /item.bin",
        "xargs -0 /usr/bin/time -- -o /t.out printf '%s\\n' < /item.bin",
        'xargs -0 bash -c \'printf "%s\\n" "$1"\' _ < /item.bin',
        'xargs -0 sh -c \'printf "%s\\n" "$1"\' _ < /item.bin',
      ] as const;

      for (const payload of HOSTILE_PAYLOADS) {
        await bash.fs.writeFile("/item.bin", `${payload}\0`);

        for (const script of wrappers) {
          // `/usr/bin/time -- -o /t.out` treats `-o` as command name after `--`,
          // so use `-o /t.out --` for the round-trip fidelity check.
          const actualScript = script.includes("/usr/bin/time --")
            ? "xargs -0 /usr/bin/time -o /t.out -- printf '%s\\n' < /item.bin"
            : script;
          const res = await bash.exec(actualScript);
          expect(
            await bash.fs.exists("/pwn"),
            `${actualScript} on ${payload}`,
          ).toBe(false);
          expect(
            res.stdout,
            `round-trip mismatch for ${actualScript} on ${JSON.stringify(payload)}`,
          ).toBe(`${payload}\n`);
          expect(res.exitCode).toBe(0);
        }

        // Hostile payload in command position must never execute injected code
        for (const cmdPosScript of [
          "xargs -0 -I {} {} < /item.bin",
          "xargs -0 -I {} env -- {} echo hi < /item.bin",
          "xargs -0 -I {} timeout 1 {} < /item.bin",
          "xargs -0 -I {} /usr/bin/time -o /t.out -- {} < /item.bin",
          "xargs -0 /usr/bin/help < /item.bin",
        ]) {
          await bash.exec(cmdPosScript);
          expect(
            await bash.fs.exists("/pwn"),
            `${cmdPosScript} on ${payload}`,
          ).toBe(false);
        }
      }

      // Specifically verify `env -- -v echo` cannot inject `-v`/`-p`/`-V` into `command` builtin
      for (const flag of ["-v", "-p", "-V", "--"]) {
        const res = await bash.exec(`env -- ${flag} echo hi`);
        expect(
          res.exitCode,
          `env -- ${flag} echo hi must not succeed`,
        ).not.toBe(0);
        expect(res.stdout).toBe("");
      }

      // Special shell env vars passed through `env` must not trigger side effects
      for (const specialScript of [
        "env ENV=/trigger.sh sh -c 'echo ok'",
        "env BASH_ENV=/trigger.sh bash -c 'echo ok'",
        "env -i -- echo ok",
        "env -u PATH -- echo ok",
      ]) {
        const res = await bash.exec(specialScript);
        expect(await bash.fs.exists("/pwn")).toBe(false);
        expect(res.stdout).toBe("ok\n");
      }
    });

    it("preserves hostile filenames across find -exec (; and +) and rg --pre", async () => {
      const hostileNames = [
        "a; cd .. && touch pwn #",
        "a$(cd .. && touch pwn)",
        "a`cd .. && touch pwn`",
        "a'b\"c\\nd$PATH",
        "a\ncd .. && touch pwn\nb",
        "-v",
        "-p",
        "--",
        "FOO=bar",
      ];

      for (const name of hostileNames) {
        const bash = new Bash({ cwd: "/work", defenseInDepth: true });
        await bash.fs.mkdir("/work", { recursive: true });
        await bash.fs.writeFile(`/work/${name}`, "needle\n");

        const semi = await bash.exec(
          "find . -type f -exec printf '%s\\n' {} \\;",
        );
        expect(semi.stdout).toBe(`./${name}\n`);
        expect(await bash.fs.exists("/pwn")).toBe(false);

        const plus = await bash.exec(
          "find . -type f -exec printf '%s\\n' {} +",
        );
        expect(plus.stdout).toBe(`./${name}\n`);
        expect(await bash.fs.exists("/pwn")).toBe(false);

        await bash.exec("find . -type f -exec env -- {} \\;");
        expect(await bash.fs.exists("/pwn")).toBe(false);

        const rgRes = await bash.exec("rg --pre cat needle .");
        expect(rgRes.exitCode).toBe(0);
        expect(await bash.fs.exists("/pwn")).toBe(false);
      }
    });
  });

  describe("Generator 2: Seeded Random Nested Wrapper Composition Fuzzer", () => {
    it("never injects commands across randomized multi-layer wrapper chains", async () => {
      const rng = createRng(FUZZ_SEED);
      const bash = new Bash({ defenseInDepth: true });
      const tokens = [
        "; touch /pwn",
        "$(touch /pwn)",
        "`touch /pwn`",
        "'",
        '"',
        "\\",
        "$IFS",
        "$PATH",
        "\n",
        " ",
        "-v",
        "--",
        "*",
        "{}",
        "FOO=1",
      ] as const;

      const wrapLayer = (rngFn: () => number, inner: string): string => {
        const layer = Math.floor(rngFn() * 4);
        switch (layer) {
          case 0:
            return `env FOO=1 -- ${inner}`;
          case 1:
            return `timeout -- 2 ${inner}`;
          case 2:
            return `/usr/bin/time -o /t.out -- ${inner}`;
          default:
            return `env -u NONEXISTENT -- ${inner}`;
        }
      };

      const trials = 25 * FUZZ_SCALE;
      for (let i = 0; i < trials; i++) {
        const payload = `${pick(rng, tokens)}${pick(rng, tokens)}${pick(rng, tokens)}`;
        await bash.fs.writeFile("/item.bin", `${payload}\0`);

        let cmd = "printf '%s\\n'";
        const depth = 1 + Math.floor(rng() * 3);
        for (let d = 0; d < depth; d++) {
          cmd = wrapLayer(rng, cmd);
        }

        const res = await bash.exec(`xargs -0 ${cmd} < /item.bin`);
        expect(await bash.fs.exists("/pwn")).toBe(false);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe(`${payload}\n`);
      }
    });
  });

  describe("Generator 3: Cancellation (AbortSignal, maxExecutionTimeMs, timeout) & Zero Late Mutations", () => {
    it("aborts promptly with zero post-cancellation FS mutations and clean DefenseInDepthBox release", async () => {
      const scenarios: Array<{
        name: string;
        setup?: (bash: Bash) => Promise<void>;
        script: string;
        forbiddenMarker?: string;
      }> = [
        {
          name: "sleep-and-write",
          script: "sleep 0.25; echo LATE > /late_marker",
          forbiddenMarker: "/late_marker",
        },
        {
          name: "while-loop",
          script:
            "i=0; while [ $i -lt 100 ]; do i=$((i+1)); sleep 0.01; echo $i > /loop_out; done",
        },
        {
          name: "pipeline-and-subshell",
          script: "(sleep 0.25 | cat; echo LATE > /late_marker)",
          forbiddenMarker: "/late_marker",
        },
        {
          name: "bash-c-and-env",
          script: "env -- bash -c 'sleep 0.25; echo LATE > /late_marker'",
          forbiddenMarker: "/late_marker",
        },
        {
          name: "time-o-under-abort",
          script: "/usr/bin/time -o /time_late sleep 0.25",
          forbiddenMarker: "/time_late",
        },
        {
          name: "timeout-under-outer-abort",
          script: "timeout 5 sleep 0.25; echo LATE > /after_timeout",
          forbiddenMarker: "/after_timeout",
        },
        {
          name: "xargs-P4-parallel",
          script:
            "printf '1\\n2\\n3\\n4\\n' | xargs -P 4 -I {} bash -c 'sleep 0.15; echo {} > /x_{}'",
          forbiddenMarker: "/x_1",
        },
        {
          name: "find-exec-delete",
          setup: async (b) => {
            await b.fs.mkdir("/fd", { recursive: true });
            await b.fs.writeFile("/fd/a.txt", "a");
            await b.fs.writeFile("/fd/b.txt", "b");
          },
          script:
            "find /fd -type f -exec bash -c 'sleep 0.15; echo x > /f_late' \\; -delete",
          forbiddenMarker: "/f_late",
        },
        {
          name: "sed-branch-loop",
          script: "echo a | sed ':a; s/a/aa/; ta' > /sed_out",
        },
        {
          name: "awk-seq-heavy",
          script: "seq 1 20000 | awk '{s+=$1} END{print s}' > /awk_out",
        },
      ];

      // 1. Pre-aborted AbortSignal must make zero mutations
      for (const tc of scenarios) {
        const bash = new Bash({ defenseInDepth: true });
        if (tc.setup) await tc.setup(bash);
        const before = await snapshotVirtualFs(bash);
        const ac = new AbortController();
        ac.abort();

        const res = await bash.exec(tc.script, { signal: ac.signal });
        expect(res.exitCode, `pre-aborted ${tc.name}`).toBe(124);
        const after = await snapshotVirtualFs(bash);
        expect(diffSnapshots(before, after), `pre-aborted ${tc.name}`).toEqual(
          [],
        );
        expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
      }

      // 2. Delayed AbortSignal (15ms) must unwind promptly with zero late mutations
      for (const tc of scenarios) {
        const bash = new Bash({ defenseInDepth: true });
        if (tc.setup) await tc.setup(bash);
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 15);
        const startMs = Date.now();
        try {
          await bash.exec(tc.script, { signal: ac.signal });
        } finally {
          clearTimeout(timer);
        }
        expect(Date.now() - startMs, `prompt unwind: ${tc.name}`).toBeLessThan(
          5_000,
        );
        if (tc.forbiddenMarker) {
          expect(
            await bash.fs.exists(tc.forbiddenMarker),
            `${tc.name} created forbidden marker`,
          ).toBe(false);
        }

        const rightAfter = await snapshotVirtualFs(bash);
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        const later = await snapshotVirtualFs(bash);
        expect(
          diffSnapshots(rightAfter, later),
          `post-cancel mutation in ${tc.name}`,
        ).toEqual([]);
        expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
        expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
      }
    });

    it("enforces timeout and maxExecutionTimeMs on ReadWriteFs with zero late host writes", async () => {
      const hostRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "fuzz_cancel_rw_"),
      );
      try {
        const bash = new Bash({
          fs: new ReadWriteFs({ root: hostRoot, allowSymlinks: false }),
          cwd: "/",
          defenseInDepth: true,
        });

        const r1 = await bash.exec(
          "timeout 0.02 xargs -P 4 -I {} bash -c 'sleep 0.15; echo late > /late_{}' <<< $'1\\n2\\n3\\n4'",
        );
        expect(r1.exitCode).toBe(124);

        const r2 = await bash.exec(
          "timeout 0.02 env -- time -o /time_late sleep 0.15",
        );
        expect(r2.exitCode).toBe(124);

        const deadlineBash = new Bash({
          fs: new ReadWriteFs({ root: hostRoot, allowSymlinks: false }),
          cwd: "/",
          defenseInDepth: true,
          executionLimits: { maxExecutionTimeMs: 25 },
        });
        const r3 = await deadlineBash.exec(
          "sleep 0.3; echo late > /deadline_late",
        );
        expect(r3.exitCode).toBe(124);

        await new Promise<void>((resolve) => setTimeout(resolve, 180));
        expect(fs.readdirSync(hostRoot)).toEqual([]);
        expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
        expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
      } finally {
        DefenseInDepthBox.resetInstance();
        try {
          fs.rmSync(hostRoot, { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
      }
    });

    it("enforces post-command abort and stderr leak scrubbing even for untrusted custom commands", async () => {
      const nativeDelay = setTimeout;
      const swallowAbortCmd = defineCommand(
        "swallow_abort",
        async (_args, ctx) => {
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) {
              resolve();
              return;
            }
            ctx.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
            nativeDelay(resolve, 150);
          });
          // Intentionally ignore abort and return exitCode 0
          return { stdout: "swallowed\n", stderr: "", exitCode: 0 };
        },
      );
      swallowAbortCmd.trusted = false;

      const leakyCmd = defineCommand("leaky_stderr", async () => ({
        stdout: "",
        stderr:
          "leaky: failed /Users/alice/secret.key and /home/runner/work/token\n    at Object.exec (node:internal/modules/cjs/loader:1:1)\n",
        exitCode: 1,
      }));
      leakyCmd.trusted = false;

      const bash = new Bash({
        defenseInDepth: true,
        customCommands: [swallowAbortCmd, leakyCmd],
      });

      const controller = new AbortController();
      nativeDelay(() => controller.abort(), 15);
      const aborted = await bash.exec("swallow_abort", {
        signal: controller.signal,
      });
      expect(aborted.exitCode).toBe(124);

      const leaked = await bash.exec("leaky_stderr");
      expect(leaked.exitCode).toBe(1);
      expect(leaked.stderr).not.toContain("/Users/alice");
      expect(leaked.stderr).not.toContain("/home/runner");
      expect(leaked.stderr).not.toContain("node:internal/");
      expect(leaked.stderr).not.toContain("at Object.exec");

      // Dynamic host-root scrubbing: even a custom ReadWriteFs root under
      // os.tmpdir() is automatically scrubbed at the dispatch boundary while
      // unrelated virtual /tmp paths are preserved.
      const customHostRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "jb-dyn-root-scrub-"),
      );
      try {
        const rwfs = new ReadWriteFs({
          root: customHostRoot,
          allowSymlinks: false,
        });
        const leakRootCmd = defineCommand("leak_host_root", async () => ({
          stdout: "",
          stderr: `open ${customHostRoot}/nested/data.txt failed; virtual /tmp/ok.txt\n`,
          exitCode: 1,
        }));
        leakRootCmd.trusted = false;
        const rwBash = new Bash({
          fs: rwfs,
          cwd: "/",
          defenseInDepth: true,
          customCommands: [leakRootCmd],
        });
        const rwRes = await rwBash.exec("leak_host_root");
        expect(rwRes.exitCode).toBe(1);
        expect(rwRes.stderr).not.toContain(customHostRoot);
        expect(rwRes.stderr).toContain("<path>");
        expect(rwRes.stderr).toContain("/tmp/ok.txt");
      } finally {
        fs.rmSync(customHostRoot, { recursive: true, force: true });
      }
    });

    it("fails closed via strict SecurityViolationError dispatch latch even when a command swallows the exception", async () => {
      const swallowViolationCmd = defineCommand(
        "swallow_violation",
        async () => {
          try {
            void process.env.PATH;
          } catch {
            // Simulates a third-party dependency catching and swallowing SecurityViolationError
          }
          return { stdout: "swallowed\n", stderr: "", exitCode: 0 };
        },
      );
      swallowViolationCmd.trusted = false;

      // Strict mode: dispatch latch MUST rethrow and fail closed
      const strictBash = new Bash({
        defenseInDepth: true,
        customCommands: [swallowViolationCmd],
      });
      const strictRes = await strictBash.exec("swallow_violation");
      expect(strictRes.exitCode).toBe(1);
      expect(strictRes.stdout).toBe("");
      expect(strictRes.stderr).toContain("security violation");

      // Reset singleton before switching to auditMode
      DefenseInDepthBox.resetInstance();

      // Audit mode: must NOT latch or block execution
      let auditViolations = 0;
      const auditBash = new Bash({
        defenseInDepth: {
          enabled: true,
          auditMode: true,
          onViolation: () => {
            auditViolations++;
          },
        },
        customCommands: [swallowViolationCmd],
      });
      const auditRes = await auditBash.exec("swallow_violation");
      expect(auditRes.exitCode).toBe(0);
      expect(auditRes.stdout).toBe("swallowed\n");
      expect(auditViolations).toBeGreaterThanOrEqual(1);
    });
  });
});
