/** A host-supplied runner for executable files the shell cannot interpret. */

import { describe, expect, it } from "vitest";
import { Bash } from "./Bash.js";
import type { BinaryExecutor as BrowserBinaryExecutor } from "./browser.js";
import type { BinaryExecutor } from "./index.js";
import type {
  BinaryExecContext,
  BinaryExecResult,
  IFileSystem,
} from "./types.js";

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];

/** What a recorded test program does. */
interface ProgramSpec {
  stdout?: string;
  stdoutHex?: string;
  stderr?: string;
  exit?: number;
  echoStdin?: boolean;
}

interface RecordedCall {
  path: string;
  argv0: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: number[];
  fs: IFileSystem;
  signal?: AbortSignal;
}

function hexBytes(hex: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out.push(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

/**
 * An executable image: ELF magic followed by the program's spec. A test
 * program is admitted by the magic bytes exactly as a real one would be.
 */
function program(spec: ProgramSpec): Uint8Array {
  return Uint8Array.from([
    ...ELF_MAGIC,
    ...new TextEncoder().encode(JSON.stringify(spec)),
  ]);
}

function isElf(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 && ELF_MAGIC.every((byte, index) => bytes[index] === byte)
  );
}

/** A shell whose /prog is an executable running a recorded test program. */
function createEnv(spec: ProgramSpec, calls: RecordedCall[] = []): Bash {
  return new Bash({
    files: { "/prog": { content: program(spec), mode: 0o755 } },
    cwd: "/",
    binaryExecutor: createExecutor(calls),
  });
}

/**
 * Stand-in for a host emulator: records every call, declines files that are
 * not programs, and otherwise performs the recorded program.
 */
function createExecutor(calls: RecordedCall[] = []): BinaryExecutor {
  return async (
    bytes: Uint8Array,
    ctx: BinaryExecContext,
  ): Promise<BinaryExecResult | null> => {
    calls.push({
      path: ctx.path,
      argv0: ctx.argv0,
      args: [...ctx.args],
      cwd: ctx.cwd,
      env: ctx.env,
      stdin: Array.from(ctx.stdin),
      fs: ctx.fs,
      signal: ctx.signal,
    });
    if (!isElf(bytes)) return null;
    const spec = JSON.parse(
      new TextDecoder().decode(bytes.subarray(4)),
    ) as ProgramSpec;
    const stdout: number[] = spec.echoStdin ? Array.from(ctx.stdin) : [];
    if (spec.stdout) stdout.push(...new TextEncoder().encode(spec.stdout));
    if (spec.stdoutHex) stdout.push(...hexBytes(spec.stdoutHex));
    const stderr: Uint8Array = spec.stderr
      ? new TextEncoder().encode(spec.stderr)
      : new Uint8Array(0);
    return {
      stdout: Uint8Array.from(stdout),
      stderr,
      exitCode: spec.exit ?? 0,
    };
  };
}

describe("binaryExecutor", () => {
  it("runs an executable found by explicit path", async () => {
    const calls: RecordedCall[] = [];
    const env = new Bash({
      files: {
        "/work/prog": { content: program({ stdout: "hello\n" }), mode: 0o755 },
        "/work/fail": { content: program({ exit: 3 }), mode: 0o755 },
      },
      cwd: "/work",
      binaryExecutor: createExecutor(calls),
    });

    const result = await env.exec("./prog a 'b c'");

    expect(result.stdout).toBe("hello\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/work/prog");
    expect(calls[0].argv0).toBe("./prog");
    expect(calls[0].args).toEqual(["a", "b c"]);
    expect(calls[0].cwd).toBe("/work");
    expect(calls[0].fs).toBe(env.fs);

    // The program's exit status becomes the command's.
    expect((await env.exec("./fail")).exitCode).toBe(3);
  });

  it("passes the exported environment, not the whole shell state", async () => {
    const calls: RecordedCall[] = [];
    const env = new Bash({
      files: { "/prog": { content: program({ stdout: "" }), mode: 0o755 } },
      cwd: "/",
      env: { GREETING: "hi" },
      binaryExecutor: createExecutor(calls),
    });

    await env.exec("unexported=1; PREFIX=bar ./prog");

    expect(calls[0].env.GREETING).toBe("hi");
    expect(calls[0].env.PREFIX).toBe("bar");
    expect(calls[0].env.unexported).toBeUndefined();
  });

  it("leaves files the executor declines to the script path", async () => {
    const calls: RecordedCall[] = [];
    const env = new Bash({
      files: {
        "/prog": { content: "#!/bin/bash\necho script\n", mode: 0o755 },
      },
      cwd: "/",
      binaryExecutor: createExecutor(calls),
    });

    const result = await env.exec("./prog");

    expect(result.stdout).toBe("script\n");
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/prog");
  });

  it("runs an executable on PATH instead of the command it shadows", async () => {
    const calls: RecordedCall[] = [];
    const env = new Bash({
      files: {
        "/opt/bin/cat": {
          content: program({ stdout: "emulated cat\n", echoStdin: true }),
          mode: 0o755,
        },
      },
      env: { PATH: "/opt/bin:/usr/bin:/bin" },
      binaryExecutor: createExecutor(calls),
    });

    const result = await env.exec("printf 'from pipe\\n' | cat /nonexistent");

    expect(result.stdout).toBe("from pipe\nemulated cat\n");
    expect(result.stderr).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/opt/bin/cat");
    expect(calls[0].argv0).toBe("cat");
    expect(calls[0].stdin).toEqual(
      Array.from(new TextEncoder().encode("from pipe\n")),
    );
  });

  it("receives redirected stdin as bytes", async () => {
    const calls: RecordedCall[] = [];
    const env = new Bash({
      files: {
        "/prog": { content: program({ echoStdin: true }), mode: 0o755 },
        "/in.txt": "hi\n",
      },
      cwd: "/",
      binaryExecutor: createExecutor(calls),
    });

    const result = await env.exec("./prog < /in.txt");

    expect(result.stdout).toBe("hi\n");
    expect(calls[0].stdin).toEqual([0x68, 0x69, 0x0a]);
  });

  it("feeds program output to the next stage of a pipeline", async () => {
    const env = createEnv({ stdout: "alpha\nbeta\n" });

    const result = await env.exec("./prog | grep beta");

    expect(result.stdout).toBe("beta\n");
    expect(result.exitCode).toBe(0);
  });

  it("keeps program output bytes intact through a pipeline", async () => {
    // 0xff is not valid UTF-8, so a text round trip would replace it.
    const env = createEnv({ stdoutHex: "ff00fe" });

    await env.exec("./prog | cat > /out.bin");

    expect(Array.from(await env.fs.readFileBuffer("/out.bin"))).toEqual([
      0xff, 0x00, 0xfe,
    ]);
  });

  it("writes program output through redirections", async () => {
    const env = createEnv({ stdout: "out\n", stderr: "err\n", exit: 2 });

    const result = await env.exec("./prog > /o.txt 2> /e.txt");

    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(2);
    expect(await env.fs.readFile("/o.txt")).toBe("out\n");
    expect(await env.fs.readFile("/e.txt")).toBe("err\n");
  });

  it("captures program output with command substitution", async () => {
    const env = createEnv({ stdout: "captured\n" });

    const result = await env.exec('msg=$(./prog)\nprintf "<%s>" "$msg"');

    expect(result.stdout).toBe("<captured>");
    expect(result.exitCode).toBe(0);
  });

  it("passes the execution abort signal to the executor", async () => {
    const controller = new AbortController();
    const seen: { signal?: AbortSignal; abortedDuringRun: boolean } = {
      abortedDuringRun: false,
    };
    // Same type as the browser entry point, which must export it too.
    const executor: BrowserBinaryExecutor = async (_bytes, ctx) => {
      seen.signal = ctx.signal;
      controller.abort();
      seen.abortedDuringRun = ctx.signal?.aborted === true;
      return { exitCode: 0 };
    };
    const env = new Bash({
      files: { "/prog": { content: program({}), mode: 0o755 } },
      cwd: "/",
      binaryExecutor: executor,
    });

    await env.exec("./prog", { signal: controller.signal });

    expect(seen.signal).toBe(controller.signal);
    expect(seen.abortedDuringRun).toBe(true);
  });

  it("runs scripts as before when no executor is configured", async () => {
    const env = new Bash({
      files: { "/prog": { content: "#!/bin/bash\necho plain\n", mode: 0o755 } },
      cwd: "/",
    });

    const result = await env.exec("./prog");

    expect(result.stdout).toBe("plain\n");
  });
});
