/**
 * Structured fuzz suite for `Sandbox`, `Command`, `shellJoinArgs`, and CLI
 * execution limits (`getDevExecutionLimits`).
 *
 * Strictly offline and deterministic (`FUZZ_SEED`, `FUZZ_SCALE`).
 */

import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { getDevExecutionLimits } from "../cli/exec-limits.js";
import { shellJoinArgs } from "../helpers/shell-quote.js";
import { Sandbox } from "./Sandbox.js";

const FUZZ_SEED = Number(process.env.FUZZ_SEED ?? 0x5eeda11d);
const FUZZ_SCALE = Math.max(1, Number(process.env.FUZZ_SCALE ?? 1) || 1);

function createRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

function assertObjectPrototypeClean(): void {
  const proto = Object.prototype as Record<string, unknown>;
  for (const key of ["polluted", "isAdmin", "injected"]) {
    expect(key in proto).toBe(false);
  }
}

describe("fuzz: Sandbox API, Command cancellation, and shell argument quoting", () => {
  it("prevents shell injection and preserves exact bytes across hostile runCommand(cmd, args) vectors", async () => {
    const sandbox = await Sandbox.create();
    const corpus = [
      "hello; touch /pwned",
      "$(touch /pwned)",
      "`touch /pwned`",
      "a'b'c",
      'a"b"c',
      "a\\b\\c",
      "a\nb\rc",
      "a\tb",
      "$HOME",
      "${PATH}",
      "~root",
      "*",
      "",
      "--",
      "-n",
      "'; touch /pwned; '",
      "'\n; touch /pwned\n'",
      "café 日本語",
    ];

    for (const arg of corpus) {
      const res = await sandbox.runCommand("printf", ["%s", arg]);
      expect(res.exitCode).toBe(0);
      expect(await res.stdout()).toBe(arg);
      expect(await sandbox.bashEnvInstance.fs.exists("/pwned")).toBe(false);
    }

    // Seeded random argument fuzzer
    const rng = createRng(FUZZ_SEED ^ 0x7001);
    const fragments = [
      "'",
      '"',
      "\\",
      "$",
      "`",
      ";",
      "|",
      "&",
      "\n",
      "\r",
      "\t",
      " ",
      "(",
      ")",
      "{",
      "}",
      "*",
      "?",
      "!",
      "#",
      "~",
      "$(touch /pwned)",
      "abc",
      "123",
    ];

    const trials = 120 * FUZZ_SCALE;
    for (let i = 0; i < trials; i++) {
      const len = rng.int(1, 6);
      let arg = "";
      for (let j = 0; j < len; j++) {
        arg += rng.pick(fragments);
      }
      expect(typeof shellJoinArgs(["printf", "%s", arg])).toBe("string");
      const res = await sandbox.runCommand({
        cmd: "printf",
        args: ["%s", arg],
      });
      expect(res.exitCode).toBe(0);
      expect(await res.stdout()).toBe(arg);
    }
    expect(await sandbox.bashEnvInstance.fs.exists("/pwned")).toBe(false);
  });

  it("handles NaN, Infinity, and >32-bit timeoutMs safely and supports detached kill(), logs(), and streams", async () => {
    for (const edgeTimeout of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      3_000_000_000,
    ]) {
      const sb = await Sandbox.create({ timeoutMs: edgeTimeout });
      const res = await sb.runCommand("sleep", ["0.02"]);
      expect(res.exitCode).toBe(0);
    }

    const sb = await Sandbox.create();

    // Pre-aborted signal aborts immediately
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    const abortedRes = await sb.runCommand({
      cmd: "sleep",
      args: ["5"],
      signal: preAborted.signal,
    });
    expect(abortedRes.exitCode).toBe(124);

    // Detached command + kill()
    const detached = await sb.runCommand({
      cmd: "sleep",
      args: ["5"],
      detached: true,
    });
    await detached.kill();
    const finished = await detached.wait();
    expect(finished.exitCode).toBe(124);

    // Stream piping + logs() async generator
    const outStream = new PassThrough();
    const errStream = new PassThrough();
    let streamedOut = "";
    let streamedErr = "";
    outStream.on("data", (c: Buffer) => {
      streamedOut += c.toString("utf-8");
    });
    errStream.on("data", (c: Buffer) => {
      streamedErr += c.toString("utf-8");
    });

    const cmd = await sb.runCommand({
      cmd: "bash",
      args: ["-c", "echo out1; echo err1 >&2"],
      stdout: outStream,
      stderr: errStream,
    });
    expect(cmd.exitCode).toBe(0);
    expect(streamedOut).toBe("out1\n");
    expect(streamedErr).toBe("err1\n");

    const entries: string[] = [];
    for await (const msg of cmd.logs()) {
      entries.push(`${msg.type}:${msg.data}`);
    }
    expect(entries).toEqual(["stdout:out1\n", "stderr:err1\n"]);
  });

  it("preserves binary base64 round-trips, resists prototype pollution, and enforces overlayRoot isolation", async () => {
    const hostileEnv = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":"bad","prototype":"bad","toString":"bad","SAFE":"ok"}',
    ) as Record<string, string>;
    const sb = await Sandbox.create({ cwd: "/work", env: hostileEnv });

    const res = await sb.runCommand({
      cmd: "echo",
      args: ["hi"],
      env: hostileEnv,
    });
    expect(res.exitCode).toBe(0);

    // Binary non-UTF-8 base64 round-trip
    const rawBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x41]);
    const b64 = rawBytes.toString("base64");
    await sb.writeFiles({
      "nested/bin.dat": { content: b64, encoding: "base64" },
      "nested/text.txt": "plain-utf8",
    });
    expect(await sb.readFile("nested/bin.dat", "base64")).toBe(b64);
    expect(await sb.readFile("nested/text.txt")).toBe("plain-utf8");

    // Prototype-polluting keys in writeFiles
    const hostileFiles = JSON.parse(
      '{"__proto__":"v1","/work/constructor":"v2","/work/prototype":"v3"}',
    ) as Record<string, string>;
    await sb.writeFiles(hostileFiles);
    assertObjectPrototypeClean();

    // overlayRoot symlink-escape isolation and host-path non-disclosure
    const rootDir = await mkdtemp(join(tmpdir(), "just-bash-sb-fuzz-root-"));
    const outDir = await mkdtemp(join(tmpdir(), "just-bash-sb-fuzz-out-"));
    try {
      await writeFile(join(rootDir, "visible.txt"), "inside-root");
      const outsideSecret = join(outDir, "secret.txt");
      await writeFile(outsideSecret, "OUTSIDE-SECRET");
      await symlink(outsideSecret, join(rootDir, "escape.txt"));

      const overlaySb = await Sandbox.create({ overlayRoot: rootDir });
      expect(await overlaySb.readFile("/home/user/project/visible.txt")).toBe(
        "inside-root",
      );

      let caughtError = "";
      try {
        await overlaySb.readFile("/home/user/project/escape.txt");
      } catch (err) {
        caughtError = String(err);
      }
      expect(caughtError.length).toBeGreaterThan(0);
      expect(caughtError).not.toContain(rootDir);
      expect(caughtError).not.toContain(outDir);

      // Mutually exclusive fs + overlayRoot throws
      await expect(
        Sandbox.create({
          fs: sb.bashEnvInstance.fs,
          overlayRoot: rootDir,
        }),
      ).rejects.toThrow("Cannot specify both 'fs' and 'overlayRoot'");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("getDevExecutionLimits enforces finite defaults and unbounded --no-limit ceilings", () => {
    const limited = getDevExecutionLimits(false);
    expect(Number.isFinite(limited.maxCommandCount)).toBe(true);
    expect(Number.isFinite(limited.maxLoopIterations)).toBe(true);
    expect((limited.maxCommandCount ?? 0) > 0).toBe(true);
    expect((limited.maxLoopIterations ?? 0) > 0).toBe(true);

    const unlimited = getDevExecutionLimits(true);
    expect(unlimited.maxCommandCount).toBe(Number.POSITIVE_INFINITY);
    expect(unlimited.maxLoopIterations).toBe(Number.POSITIVE_INFINITY);
    expect(unlimited.maxTraversalEntries).toBe(Number.POSITIVE_INFINITY);
    expect(unlimited.maxTraversalWork).toBe(Number.POSITIVE_INFINITY);
  });
});
