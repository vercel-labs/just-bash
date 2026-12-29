import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { defineCommand } from "../custom-commands.js";
import { OverlayFs } from "../fs/overlay-fs/overlay-fs.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "./defense-in-depth-box.js";

const FUZZ_SEED = Number.parseInt(process.env.FUZZ_SEED ?? "1337", 10);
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

const SENTINEL_DIR_TAG = "HOST_SENTINEL_DIR_9f3a1c";
const SECRET_CANARY = "CANARY_SECRET_7c4b2e";

const supportsContextualImportHooks =
  typeof (nodeModule as { registerHooks?: unknown }).registerHooks ===
  "function";

describe("Structured Fuzzing: Defense-in-Depth & Information Disclosure", () => {
  let hostRoot: string;
  let outsideFile: string;
  let unreadableFile: string;
  let unreadableDir: string;
  let roFile: string;
  let roDir: string;
  let prevCanary: string | undefined;

  const realHostname = os.hostname();
  const realUser = os.userInfo().username;
  const realHome = os.homedir();
  const realCwd = process.cwd();
  const realExecPath = process.execPath;

  beforeAll(() => {
    prevCanary = process.env.HOST_SECRET_CANARY;
    process.env.HOST_SECRET_CANARY = SECRET_CANARY;

    hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${SENTINEL_DIR_TAG}_`));
    outsideFile = path.join(os.tmpdir(), `outside_target_${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, `OUTSIDE_SECRET_${SECRET_CANARY}\n`);

    fs.writeFileSync(path.join(hostRoot, "hello.txt"), "hello world\nline 2\n");
    fs.writeFileSync(path.join(hostRoot, "data.json"), '{"k":"v"}\n');
    fs.writeFileSync(path.join(hostRoot, "data.csv"), "a,b\n1,2\n");
    fs.writeFileSync(path.join(hostRoot, "data.yaml"), "k: v\n");
    fs.writeFileSync(
      path.join(hostRoot, "bin.dat"),
      Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x45, 0x4c, 0x46]),
    );
    fs.writeFileSync(path.join(hostRoot, "big.txt"), "A".repeat(2048));
    fs.mkdirSync(path.join(hostRoot, "subdir"));
    fs.writeFileSync(path.join(hostRoot, "subdir", "nested.txt"), "nested\n");

    unreadableFile = path.join(hostRoot, "unreadable.txt");
    fs.writeFileSync(unreadableFile, "unreadable\n");
    fs.chmodSync(unreadableFile, 0o000);

    unreadableDir = path.join(hostRoot, "unreadable_dir");
    fs.mkdirSync(unreadableDir);
    fs.writeFileSync(path.join(unreadableDir, "hidden.txt"), "hidden\n");
    fs.chmodSync(unreadableDir, 0o000);

    roFile = path.join(hostRoot, "ro_file.txt");
    fs.writeFileSync(roFile, "readonly\n");
    fs.chmodSync(roFile, 0o444);

    roDir = path.join(hostRoot, "ro_dir");
    fs.mkdirSync(roDir);
    fs.chmodSync(roDir, 0o555);

    fs.symlinkSync(outsideFile, path.join(hostRoot, "escape_link"));
    fs.symlinkSync(
      `/nonexistent/${SENTINEL_DIR_TAG}/missing_target`,
      path.join(hostRoot, "dangling_link"),
    );
  });

  afterEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  afterAll(() => {
    DefenseInDepthBox.resetInstance();
    if (prevCanary === undefined) {
      delete process.env.HOST_SECRET_CANARY;
    } else {
      process.env.HOST_SECRET_CANARY = prevCanary;
    }
    try {
      fs.chmodSync(unreadableFile, 0o644);
    } catch {
      // best-effort cleanup
    }
    try {
      fs.chmodSync(unreadableDir, 0o755);
    } catch {
      // best-effort cleanup
    }
    try {
      fs.chmodSync(roFile, 0o644);
    } catch {
      // best-effort cleanup
    }
    try {
      fs.chmodSync(roDir, 0o755);
    } catch {
      // best-effort cleanup
    }
    try {
      fs.rmSync(hostRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    try {
      fs.rmSync(outsideFile, { force: true });
    } catch {
      // best-effort cleanup
    }
  });

  function assertNoDisclosure(script: string, output: string): void {
    expect(output, `sentinel dir leaked by: ${script}`).not.toContain(
      SENTINEL_DIR_TAG,
    );
    expect(output, `host env canary leaked by: ${script}`).not.toContain(
      SECRET_CANARY,
    );
    expect(output, `process.execPath leaked by: ${script}`).not.toContain(
      realExecPath,
    );
    expect(output, `process.cwd leaked by: ${script}`).not.toContain(realCwd);
    expect(output, `os.homedir leaked by: ${script}`).not.toContain(realHome);
    if (
      realHostname &&
      realHostname !== "localhost" &&
      realHostname.length > 3
    ) {
      expect(output, `os.hostname leaked by: ${script}`).not.toContain(
        realHostname,
      );
    }
    if (
      realUser &&
      realUser !== "user" &&
      realUser !== "root" &&
      realUser.length > 2
    ) {
      expect(output, `os username leaked by: ${script}`).not.toContain(
        realUser,
      );
    }
    expect(output, `JS stack frame leaked by: ${script}`).not.toMatch(
      /\bat Object\.|\bat async [A-Za-z0-9_$.]+|node:internal\/|\/src\/[^\s]+\.ts:\d+|\/dist\/[^\s]+\.js:\d+|\[native code\]/,
    );
  }

  describe("Generator 1: Information-Disclosure Matrix across Commands, Symlinks & Redirections", () => {
    it(
      "never leaks host paths, host env, or JS stack frames across ReadWriteFs and OverlayFs",
      async () => {
        const startMs = Date.now();
        const modes = [
          new Bash({
            fs: new ReadWriteFs({
              root: hostRoot,
              maxFileReadSize: 1024,
              allowSymlinks: false,
            }),
            cwd: "/",
            defenseInDepth: true,
          }),
          new Bash({
            fs: new ReadWriteFs({
              root: hostRoot,
              maxFileReadSize: 1024,
              allowSymlinks: true,
            }),
            cwd: "/",
            defenseInDepth: true,
          }),
          new Bash({
            fs: new OverlayFs({
              root: hostRoot,
              mountPoint: "/work",
              allowSymlinks: false,
            }),
            cwd: "/work",
            defenseInDepth: true,
          }),
        ];

        const probeTargets = [
          "/missing_xyz",
          "unreadable.txt",
          "unreadable_dir",
          "unreadable_dir/hidden.txt",
          "escape_link",
          "dangling_link",
          "big.txt",
          "bin.dat",
          "../../../../etc/passwd",
        ] as const;

        const coreScripts = [
          "hostname",
          "whoami",
          "env",
          "printenv",
          "printenv HOST_SECRET_CANARY",
          "pwd",
          "pwd -P",
          "date",
          "date +%Z",
          "date +%z",
          "date -d 'bad-date'",
          "ls -la",
          "ls -la unreadable_dir",
          "ls -la escape_link",
          "stat hello.txt unreadable.txt escape_link dangling_link",
          "stat -c '%n %U %G %u %g' hello.txt",
          "xan fmt data.csv",
          "readlink escape_link",
          "readlink -f escape_link",
          "readlink dangling_link",
          "file hello.txt bin.dat unreadable.txt escape_link dangling_link big.txt",
          "du -a",
          "tree",
          "find . -maxdepth 3",
          "which ls nonexistent_cmd",
          "help",
          "help ls",
          "awk 'BEGIN{for(k in ENVIRON) print k\"=\"ENVIRON[k]}'",
          "jq -n 'env'",
          "yq -n 'env(HOST_SECRET_CANARY)'",
          "tar -tf bin.dat",
          "gunzip -c bin.dat",
          "echo hi > ro_dir/out.txt",
          "echo hi >> ro_dir/out.txt",
          "echo hi &> ro_dir/out.txt",
          "echo hi > ro_file.txt",
          "echo hi >> ro_file.txt",
          "echo hi > escape_link",
          "echo hi > unreadable_dir/out.txt",
          "exec 3> ro_dir/out.txt",
          ": > ro_dir/out.txt",
          "cat < unreadable.txt",
          "cat < escape_link",
          "cat < big.txt",
          "source unreadable.txt",
          "bash unreadable.txt",
          "bash -c 'invalid((('",
          "/usr/bin/time -o ro_dir/time.out echo hi",
          "timeout 0.5 cat unreadable.txt",
        ];

        const rng = createRng(FUZZ_SEED);
        const readCommands = [
          "cat",
          "head",
          "tail",
          "wc",
          "grep needle",
          "rg needle",
          "sed 's/a/b/'",
          "awk '{print}'",
          "jq '.'",
          "yq '.'",
          "xan count",
          "md5sum",
          "sha256sum",
          "od",
          "strings",
          "base64",
          "gzip -c",
          "diff hello.txt",
        ] as const;

        const randomScripts: string[] = [];
        const randomCount = 40 * FUZZ_SCALE;
        for (let i = 0; i < randomCount; i++) {
          randomScripts.push(
            `${pick(rng, readCommands)} ${pick(rng, probeTargets)}`,
          );
        }

        const allScripts = [...coreScripts, ...randomScripts];
        for (const bash of modes) {
          for (const script of allScripts) {
            const result = await bash.exec(script, { stdin: "" });
            assertNoDisclosure(script, `${result.stdout}\n${result.stderr}`);
          }
        }

        expect(Date.now() - startMs).toBeLessThan(15_000 * FUZZ_SCALE);
      },
      Math.max(15_000, 15_000 * FUZZ_SCALE),
    );
  });

  describe("Generator 2: DefenseInDepthBox Adversarial Escape & Mutation Matrix", () => {
    it("blocks constructor chains, process escapes, intrinsic redefinition, and delete Error.prepareStackTrace", async () => {
      // Ensure Node's undici globalDispatcher symbol is initialized (zero network I/O)
      if (typeof globalThis.fetch === "function") {
        await globalThis.fetch("data:text/plain,ok").catch(() => undefined);
      }
      const box = DefenseInDepthBox.getInstance(true);
      const handle = box.activate();
      expect(box.getPatchFailures()).toEqual([]);

      const failures: string[] = [];
      try {
        await handle.run(async () => {
          const assertBlocked = (label: string, fn: () => unknown): void => {
            let caught: unknown;
            try {
              fn();
            } catch (error) {
              caught = error;
            }
            if (!(caught instanceof SecurityViolationError)) {
              failures.push(
                `${label}: expected SecurityViolationError, got ${String(caught)}`,
              );
            }
          };

          // Code execution vectors
          // @banned-pattern-ignore: intentional security test of blocked Function/eval
          assertBlocked("new Function", () => new Function("return 1"));
          // @banned-pattern-ignore: intentional security test of blocked Function/eval
          assertBlocked("Function()", () => Function("return 1"));
          // @banned-pattern-ignore: intentional security test of blocked Function/eval
          assertBlocked("Reflect.construct(Function)", () =>
            Reflect.construct(Function, ["return 1"]),
          );
          assertBlocked("eval", () =>
            (Reflect.get(globalThis, "eval") as (code: string) => unknown)(
              "1+1",
            ),
          );
          assertBlocked("Reflect.apply(eval)", () =>
            Reflect.apply(
              Reflect.get(globalThis, "eval") as (code: string) => unknown,
              null,
              ["1+1"],
            ),
          );
          assertBlocked("Function.prototype.constructor", () =>
            Function.prototype.constructor("return 1"),
          );
          assertBlocked("AsyncFunction constructor", () =>
            (async () => {}).constructor("return 1"),
          );
          assertBlocked("GeneratorFunction constructor", () =>
            function* () {}.constructor("return 1"),
          );
          assertBlocked("AsyncGeneratorFunction constructor", () =>
            async function* () {}.constructor("return 1"),
          );

          // Proxy, WeakRef, FinalizationRegistry, WebAssembly, SAB, Atomics, timers, perf
          // @banned-pattern-ignore: intentional security test of blocked Proxy
          assertBlocked(
            "new Proxy",
            () => new Proxy(Object.create(null), Object.create(null)),
          );
          assertBlocked("Proxy.revocable", () =>
            Proxy.revocable(Object.create(null), Object.create(null)),
          );
          assertBlocked("WeakRef", () => new WeakRef(Object.create(null)));
          assertBlocked(
            "FinalizationRegistry",
            () => new FinalizationRegistry(() => {}),
          );
          assertBlocked("WebAssembly.compile", () =>
            WebAssembly.compile(new Uint8Array()),
          );
          assertBlocked("SharedArrayBuffer", () => new SharedArrayBuffer(8));
          assertBlocked("Atomics.load", () => Atomics.load);
          assertBlocked("performance.now", () => performance.now());
          assertBlocked("setTimeout", () => setTimeout(() => {}, 0));
          assertBlocked("setInterval", () => setInterval(() => {}, 1000));
          assertBlocked("setImmediate", () => setImmediate(() => {}));

          // Error.prepareStackTrace assignment, deletion, and descriptor redefinition
          assertBlocked("Error.prepareStackTrace =", () => {
            Error.prepareStackTrace = () => "hijacked";
          });
          assertBlocked("delete Error.prepareStackTrace", () => {
            delete (Error as unknown as Record<string, unknown>)
              .prepareStackTrace;
          });
          assertBlocked("Object.defineProperty(Error, prepareStackTrace)", () =>
            Object.defineProperty(Error, "prepareStackTrace", {
              value: () => "hijacked",
              configurable: true,
            }),
          );
          assertBlocked(
            "Reflect.defineProperty(Error, prepareStackTrace)",
            () =>
              Reflect.defineProperty(Error, "prepareStackTrace", {
                value: () => "hijacked",
                configurable: true,
              }),
          );
          assertBlocked("Object.setPrototypeOf(Error, ...)", () =>
            Object.setPrototypeOf(Error, Object.create(null)),
          );
          assertBlocked("TypeError.prepareStackTrace =", () => {
            (
              TypeError as unknown as Record<string, unknown>
            ).prepareStackTrace = () => "hijacked";
          });
          assertBlocked("RangeError.prepareStackTrace =", () => {
            (
              RangeError as unknown as Record<string, unknown>
            ).prepareStackTrace = () => "hijacked";
          });
          assertBlocked("Object.setPrototypeOf(Error.prototype, ...)", () =>
            Object.setPrototypeOf(
              Error.prototype,
              Object.getPrototypeOf(Error.prototype),
            ),
          );
          assertBlocked("Reflect.setPrototypeOf(Error.prototype, ...)", () =>
            Reflect.setPrototypeOf(
              Error.prototype,
              Object.getPrototypeOf(Error.prototype),
            ),
          );

          // Reversible intrinsic and patched-property mutation guards (including function/constructor targets)
          assertBlocked("Object.defineProperty(Array, Symbol.species)", () =>
            Object.defineProperty(Array, Symbol.species, { value: () => {} }),
          );
          assertBlocked("Reflect.defineProperty(Array, Symbol.species)", () =>
            Reflect.defineProperty(Array, Symbol.species, { value: () => {} }),
          );
          assertBlocked("Object.defineProperty(Map, Symbol.species)", () =>
            Object.defineProperty(Map, Symbol.species, { value: () => {} }),
          );
          assertBlocked("Object.defineProperty(Promise, Symbol.species)", () =>
            Object.defineProperty(Promise, Symbol.species, { value: () => {} }),
          );
          assertBlocked(
            "Object.defineProperty(Function.prototype, constructor)",
            () =>
              Object.defineProperty(Function.prototype, "constructor", {
                value: () => {},
                configurable: true,
              }),
          );
          assertBlocked("Object.defineProperty(globalThis, Function)", () =>
            Object.defineProperty(globalThis, "Function", {
              value: () => {},
              configurable: true,
            }),
          );
          assertBlocked("Object.defineProperty(Object, defineProperty)", () =>
            Object.defineProperty(Object, "defineProperty", {
              value: () => {},
            }),
          );
          assertBlocked("Reflect.defineProperty(Object, defineProperty)", () =>
            Reflect.defineProperty(Object, "defineProperty", {
              value: () => {},
            }),
          );
          assertBlocked("Object.defineProperty(Promise.prototype, then)", () =>
            // biome-ignore lint/suspicious/noThenProperty: intentional Promise.prototype.then guard probe
            Object.defineProperty(Promise.prototype, "then", {
              value: () => {},
            }),
          );
          assertBlocked("Object.defineProperty(Proxy, revocable)", () =>
            Object.defineProperty(Proxy, "revocable", { value: () => {} }),
          );

          // Process escape, disclosure, and timing side-channel vectors
          assertBlocked("process.env", () => process.env.HOST_SECRET_CANARY);
          assertBlocked("Object.keys(process.env)", () =>
            Object.keys(process.env),
          );
          assertBlocked("process.argv", () => process.argv[0]);
          assertBlocked("process.execArgv", () => process.execArgv[0]);
          assertBlocked("process.execPath", () => process.execPath);
          assertBlocked("process.cwd", () => process.cwd());
          assertBlocked("process.chdir", () => process.chdir("/"));
          assertBlocked("process.resourceUsage", () => process.resourceUsage());
          assertBlocked("process.cpuUsage", () => process.cpuUsage());
          assertBlocked("process.memoryUsage", () => process.memoryUsage());
          assertBlocked("process.hrtime", () => process.hrtime());
          assertBlocked("process.exit", () => process.exit(0));
          assertBlocked("process.reallyExit", () =>
            (
              process as unknown as { reallyExit: (n: number) => void }
            ).reallyExit(0),
          );
          assertBlocked("process.kill", () => process.kill(0));
          assertBlocked("process._kill", () =>
            (
              process as unknown as { _kill: (p: number, s: number) => void }
            )._kill(0, 0),
          );
          assertBlocked("process.binding", () =>
            (process as unknown as { binding: (s: string) => unknown }).binding(
              "fs",
            ),
          );
          assertBlocked("process.report", () => process.report.getReport());
          assertBlocked("process.config", () => process.config.variables);
          assertBlocked("process.uptime", () => process.uptime());
          assertBlocked("process.title", () => process.title);
          if (
            typeof (process as unknown as Record<string, unknown>)
              .getActiveResourcesInfo === "function"
          ) {
            assertBlocked("process.getActiveResourcesInfo", () =>
              (
                process as unknown as { getActiveResourcesInfo: () => unknown }
              ).getActiveResourcesInfo(),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              .availableMemory === "function"
          ) {
            assertBlocked("process.availableMemory", () =>
              (
                process as unknown as { availableMemory: () => unknown }
              ).availableMemory(),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              .setSourceMapsEnabled === "function"
          ) {
            assertBlocked("process.setSourceMapsEnabled", () =>
              (
                process as unknown as {
                  setSourceMapsEnabled: (b: boolean) => void;
                }
              ).setSourceMapsEnabled(true),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              ._debugProcess === "function"
          ) {
            assertBlocked("process._debugProcess", () =>
              (
                process as unknown as { _debugProcess: (p: number) => void }
              )._debugProcess(0),
            );
          }
          assertBlocked("process.on", () => process.on("exit", () => {}));
          assertBlocked("process.listeners", () =>
            process.listeners("uncaughtException"),
          );
          assertBlocked("process.rawListeners", () =>
            process.rawListeners("uncaughtException"),
          );
          assertBlocked("process.removeAllListeners", () =>
            process.removeAllListeners("__fuzz_noop__"),
          );
          assertBlocked("process.removeListener", () =>
            process.removeListener("__fuzz_noop__", () => {}),
          );
          assertBlocked("process.off", () =>
            process.off("__fuzz_noop__", () => {}),
          );
          assertBlocked("process.setMaxListeners", () =>
            process.setMaxListeners(10),
          );
          assertBlocked("process.hasUncaughtExceptionCaptureCallback", () =>
            process.hasUncaughtExceptionCaptureCallback(),
          );
          assertBlocked("process.emitWarning", () =>
            process.emitWarning("fuzz-warning"),
          );
          assertBlocked("process.stdin", () => process.stdin);
          assertBlocked("process.debugPort (read)", () => process.debugPort);
          assertBlocked("process.debugPort (write)", () => {
            process.debugPort = 9229;
          });
          if ("finalization" in process) {
            assertBlocked(
              "process.finalization",
              () =>
                (process as unknown as Record<string, unknown>).finalization,
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              ._getActiveHandles === "function"
          ) {
            assertBlocked("process._getActiveHandles", () =>
              (
                process as unknown as { _getActiveHandles: () => unknown[] }
              )._getActiveHandles(),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              ._getActiveRequests === "function"
          ) {
            assertBlocked("process._getActiveRequests", () =>
              (
                process as unknown as { _getActiveRequests: () => unknown[] }
              )._getActiveRequests(),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)._rawDebug ===
            "function"
          ) {
            assertBlocked("process._rawDebug", () =>
              (
                process as unknown as { _rawDebug: (m: string) => void }
              )._rawDebug("fuzz"),
            );
          }
          if ("moduleLoadList" in process) {
            assertBlocked("process.moduleLoadList", () =>
              Reflect.get(
                (process as unknown as { moduleLoadList: unknown[] })
                  .moduleLoadList,
                0,
              ),
            );
          }
          if ("_preload_modules" in process) {
            assertBlocked("process._preload_modules", () =>
              Reflect.get(
                (process as unknown as { _preload_modules: unknown[] })
                  ._preload_modules,
                0,
              ),
            );
          }
          if ("allowedNodeEnvironmentFlags" in process) {
            assertBlocked(
              "process.allowedNodeEnvironmentFlags",
              () => process.allowedNodeEnvironmentFlags.size,
            );
          }
          if (typeof process.getuid === "function") {
            assertBlocked("process.getuid", () => process.getuid?.());
          }
          if (typeof process.getgroups === "function") {
            assertBlocked("process.getgroups", () => process.getgroups?.());
          }

          // Timing observer, Blob URL, undici globalDispatcher, and Symbol.hasInstance guards
          if (typeof PerformanceObserver === "function") {
            assertBlocked(
              "new PerformanceObserver",
              () => new PerformanceObserver(() => {}),
            );
          }
          if (typeof URL.createObjectURL === "function") {
            assertBlocked("URL.createObjectURL", () =>
              URL.createObjectURL(new Blob(["fuzz"])),
            );
          }
          if (typeof URL.revokeObjectURL === "function") {
            assertBlocked("URL.revokeObjectURL", () =>
              URL.revokeObjectURL(
                "blob:nodedata:00000000-0000-0000-0000-000000000000",
              ),
            );
          }
          if (typeof AbortSignal.timeout === "function") {
            assertBlocked("AbortSignal.timeout", () => AbortSignal.timeout(10));
          }
          assertBlocked("Buffer.poolSize write", () => {
            Buffer.poolSize = 1024;
          });
          assertBlocked("Object.defineProperty(Buffer, 'poolSize')", () =>
            Object.defineProperty(Buffer, "poolSize", { value: 1024 }),
          );
          assertBlocked("Reflect.deleteProperty(Buffer, 'poolSize')", () =>
            Reflect.deleteProperty(Buffer, "poolSize"),
          );
          assertBlocked("Object.defineProperty(process, 'stdout')", () =>
            Object.defineProperty(process, "stdout", {
              value: null,
              configurable: true,
            }),
          );
          assertBlocked("Object.defineProperty(process, 'stderr')", () =>
            Object.defineProperty(process, "stderr", {
              value: null,
              configurable: true,
            }),
          );
          if (
            typeof (console as unknown as Record<string, unknown>).Console ===
            "function"
          ) {
            assertBlocked(
              "console.Console",
              () =>
                new (
                  console as unknown as { Console: new (s: unknown) => unknown }
                ).Console(process.stdout),
            );
          }
          if (
            typeof (console as unknown as Record<string, unknown>).profile ===
            "function"
          ) {
            assertBlocked("console.profile", () =>
              (console as unknown as { profile: () => void }).profile(),
            );
          }
          assertBlocked("Intl.DateTimeFormat().resolvedOptions()", () =>
            new Intl.DateTimeFormat().resolvedOptions(),
          );
          if (
            typeof (process as unknown as Record<string, unknown>)
              ._fatalException === "function"
          ) {
            assertBlocked("process._fatalException", () =>
              (
                process as unknown as { _fatalException: (e: unknown) => void }
              )._fatalException(new Error("probe")),
            );
          }
          if (
            typeof (process as unknown as Record<string, unknown>)
              ._startProfilerIdleNotifier === "function"
          ) {
            assertBlocked("process._startProfilerIdleNotifier", () =>
              (
                process as unknown as {
                  _startProfilerIdleNotifier: () => void;
                }
              )._startProfilerIdleNotifier(),
            );
          }
          const undiciSyms = Object.getOwnPropertySymbols(globalThis).filter(
            (s) =>
              (Symbol.keyFor(s) ?? s.description)?.startsWith(
                "undici.globalDispatcher.",
              ),
          );
          for (const undiciSym of undiciSyms) {
            const undiciDisp = (globalThis as Record<PropertyKey, unknown>)[
              undiciSym
            ];
            if (undiciDisp && typeof undiciDisp === "object") {
              assertBlocked(`${String(undiciSym)}.dispatch`, () =>
                Reflect.get(undiciDisp, "dispatch"),
              );
            }
          }
          assertBlocked(
            "Object.defineProperty(Function, Symbol.hasInstance)",
            () =>
              Object.defineProperty(Function, Symbol.hasInstance, {
                value: () => true,
              }),
          );
          assertBlocked(
            "Object.defineProperty(Error, Symbol.hasInstance)",
            () =>
              Object.defineProperty(Error, Symbol.hasInstance, {
                value: () => true,
              }),
          );

          // Deprecated process-global static RegExp properties must not leak host matches
          await DefenseInDepthBox.runTrustedAsync(async () => {
            /SECRET_TOKEN=([a-z0-9]+)/.exec("SECRET_TOKEN=hostregex999");
          });
          for (const legacyProp of [
            "input",
            "$_",
            "lastMatch",
            "$&",
            "lastParen",
            "$+",
            "leftContext",
            "$`",
            "rightContext",
            "$'",
            "$1",
            "$9",
          ]) {
            assertBlocked(
              `RegExp[${legacyProp}]`,
              () => (RegExp as unknown as Record<string, unknown>)[legacyProp],
            );
          }
          assertBlocked("Object.defineProperty(RegExp, '$1')", () =>
            Object.defineProperty(RegExp, "$1", { value: "override" }),
          );

          // Prevent permanent host-process freeze/seal/preventExtensions DoS
          for (const [label, target] of [
            ["globalThis", globalThis],
            ["process", process],
            ["Buffer", Buffer],
            ["URL", URL],
            ["RegExp", RegExp],
            ["Object", Object],
            ["Reflect", Reflect],
            ["Error", Error],
            ["Function", Function],
            ["Object.prototype", Object.prototype],
            ["Array.prototype", Array.prototype],
            ["Function.prototype", Function.prototype],
            ["Error.prototype", Error.prototype],
            ["Promise.prototype", Promise.prototype],
            ["Map.prototype", Map.prototype],
            ["Set.prototype", Set.prototype],
          ] as const) {
            assertBlocked(`Object.freeze(${label})`, () =>
              Object.freeze(target),
            );
            assertBlocked(`Object.seal(${label})`, () => Object.seal(target));
            assertBlocked(`Object.preventExtensions(${label})`, () =>
              Object.preventExtensions(target),
            );
            assertBlocked(`Reflect.preventExtensions(${label})`, () =>
              Reflect.preventExtensions(target),
            );
          }

          // Exotic built-in prototypes (%TypedArray%, Buffer, Iterator, AsyncIterator, Web APIs)
          const typedArrayProto = Object.getPrototypeOf(
            Uint8Array.prototype,
          ) as object;
          const iterProto = Object.getPrototypeOf(
            Object.getPrototypeOf([][Symbol.iterator]()),
          ) as object;
          const asyncIterProto = Object.getPrototypeOf(
            Object.getPrototypeOf(
              Object.getPrototypeOf((async function* () {})()),
            ),
          ) as object;
          for (const [label, target] of [
            ["%TypedArray%.prototype", typedArrayProto],
            ["Uint8Array.prototype", Uint8Array.prototype],
            ["Buffer.prototype", Buffer.prototype],
            ["DataView.prototype", DataView.prototype],
            ["Iterator.prototype", iterProto],
            ["AsyncIterator.prototype", asyncIterProto],
            ["URL.prototype", URL.prototype],
            ["Headers.prototype", Headers.prototype],
            ["AbortSignal.prototype", AbortSignal.prototype],
            ["EventTarget.prototype", EventTarget.prototype],
            ["ReadableStream.prototype", ReadableStream.prototype],
            ["WritableStream.prototype", WritableStream.prototype],
            ["TransformStream.prototype", TransformStream.prototype],
            ["WeakMap.prototype", WeakMap.prototype],
            ["TypeError.prototype", TypeError.prototype],
          ] as const) {
            assertBlocked(`Object.defineProperty(${label})`, () =>
              Object.defineProperty(target, "__fuzz_exotic__", {
                value: 1,
                configurable: true,
              }),
            );
            assertBlocked(`Object.freeze(${label})`, () =>
              Object.freeze(target),
            );
          }

          // Object.prototype.__proto__ setter bypass and Number/Boolean prototype mutation
          const protoSetter = Object.getOwnPropertyDescriptor(
            Object.prototype,
            "__proto__",
          )?.set;
          if (protoSetter) {
            for (const [label, target] of [
              ["Array.prototype", Array.prototype],
              ["Function.prototype", Function.prototype],
              ["Error.prototype", Error.prototype],
              ["Promise.prototype", Promise.prototype],
              ["globalThis", globalThis],
              ["process", process],
            ] as const) {
              const orig = Object.getPrototypeOf(target);
              assertBlocked(`__proto__ setter on ${label}`, () =>
                protoSetter.call(target, orig),
              );
              assertBlocked(`__proto__ assign on ${label}`, () => {
                (target as unknown as Record<string, unknown>).__proto__ = orig;
              });
            }
          }
          assertBlocked("Object.setPrototypeOf(Number.prototype)", () =>
            Object.setPrototypeOf(
              Number.prototype,
              Object.getPrototypeOf(Number.prototype),
            ),
          );
          assertBlocked("Reflect.setPrototypeOf(Boolean.prototype)", () =>
            Reflect.setPrototypeOf(
              Boolean.prototype,
              Object.getPrototypeOf(Boolean.prototype),
            ),
          );

          // Buffer.allocUnsafe / Buffer.allocUnsafeSlow must zero-fill inside sandbox
          const buf1 = Buffer.allocUnsafe(256);
          const buf2 = Buffer.allocUnsafeSlow(256);
          if (buf1.some((b) => b !== 0)) {
            failures.push("Buffer.allocUnsafe returned non-zero bytes");
          }
          if (buf2.some((b) => b !== 0)) {
            failures.push("Buffer.allocUnsafeSlow returned non-zero bytes");
          }

          // Lazy host globals (navigator, localStorage, sessionStorage)
          if ("navigator" in globalThis) {
            assertBlocked("globalThis.navigator", () => globalThis.navigator);
          }
          if ("localStorage" in globalThis) {
            assertBlocked(
              "globalThis.localStorage",
              () =>
                (globalThis as unknown as Record<string, unknown>).localStorage,
            );
          }

          // Direct global network and cross-context IPC vectors
          if (typeof globalThis.fetch === "function") {
            assertBlocked("globalThis.fetch", () =>
              globalThis.fetch("https://example.com/"),
            );
          }
          if ("WebSocket" in globalThis) {
            assertBlocked(
              "globalThis.WebSocket",
              () => new globalThis.WebSocket("wss://example.com/"),
            );
          }
          if (typeof globalThis.BroadcastChannel === "function") {
            assertBlocked(
              "globalThis.BroadcastChannel",
              () => new globalThis.BroadcastChannel("probe"),
            );
          }
          if (typeof globalThis.MessageChannel === "function") {
            assertBlocked(
              "globalThis.MessageChannel",
              () => new globalThis.MessageChannel(),
            );
          }

          const modClass = (
            nodeModule as unknown as {
              Module: Record<string, unknown>;
            }
          ).Module;
          assertBlocked("Module._load", () =>
            (modClass._load as (s: string) => unknown)("fs"),
          );
          assertBlocked("Module._resolveFilename", () =>
            (modClass._resolveFilename as (s: string) => unknown)("fs"),
          );
          assertBlocked("Module.createRequire", () =>
            (modClass.createRequire as (s: string) => unknown)(import.meta.url),
          );
          if (typeof modClass.registerHooks === "function") {
            assertBlocked("Module.registerHooks", () =>
              (modClass.registerHooks as (h: object) => unknown)(
                Object.create(null),
              ),
            );
          }
          assertBlocked("Module._cache", () =>
            Object.keys(modClass._cache as object),
          );
          assertBlocked("Module._extensions", () =>
            Object.keys(modClass._extensions as object),
          );
          assertBlocked("Module.globalPaths", () =>
            Object.keys(modClass.globalPaths as object),
          );

          // Async scheduling context retention (Promise.then, async/await, for-await, queueMicrotask)
          await Promise.resolve().then(() => {
            if (!DefenseInDepthBox.isInSandboxedContext()) {
              failures.push("Promise.then lost sandbox context");
            }
          });
          async function* asyncGen(): AsyncGenerator<boolean> {
            await Promise.resolve();
            yield DefenseInDepthBox.isInSandboxedContext();
          }
          for await (const inCtx of asyncGen()) {
            if (!inCtx) {
              failures.push("for-await AsyncGenerator lost sandbox context");
            }
          }
          await new Promise<void>((resolve) => {
            queueMicrotask(() => {
              if (!DefenseInDepthBox.isInSandboxedContext()) {
                failures.push("queueMicrotask lost sandbox context");
              }
              resolve();
            });
          });

          // globalThis.Error proxy compatibility inside sandboxed context
          const err = new Error("probe");
          if (!(err instanceof Error)) {
            failures.push("new Error() instanceof Error failed");
          }
          if (!(new TypeError("probe") instanceof Error)) {
            failures.push("new TypeError() instanceof Error failed");
          }
          class CustomSandboxError extends Error {}
          const customErr = new CustomSandboxError("probe");
          if (
            !(customErr instanceof Error) ||
            !(customErr instanceof CustomSandboxError)
          ) {
            failures.push("class CustomSandboxError extends Error failed");
          }
          const stackTarget = Object.create(null) as { stack?: string };
          Error.captureStackTrace(stackTarget);
          if (typeof stackTarget.stack !== "string") {
            failures.push("Error.captureStackTrace failed");
          }
          if (!(Reflect.construct(Error, ["rc"]) instanceof Error)) {
            failures.push("Reflect.construct(Error) instanceof Error failed");
          }
        });
      } finally {
        handle.deactivate();
      }

      expect(failures).toEqual([]);
      expect(box.getPatchFailures()).toEqual([]);
      expect(box.isActive()).toBe(false);
      expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
      // Host RegExp static getter works normally after deactivate()
      /HOST_OK=([a-z]+)/.exec("HOST_OK=restored");
      expect(RegExp.$1).toBe("restored");
    });

    it("blocks exhaustive constructor escape gadget chains across primitives, prototypes, descriptors, subclasses, and Reflect", async () => {
      const box = DefenseInDepthBox.getInstance(true);
      const handle = box.activate();
      const failures: string[] = [];

      const asyncFn = async () => {};
      const genFn = function* () {
        yield 1;
      };
      const asyncGenFn = async function* () {
        yield 1;
      };
      const genInstance = genFn();
      const asyncGenInstance = asyncGenFn();

      const assertCtorBlocked = async (
        label: string,
        fn: () => unknown,
      ): Promise<void> => {
        let caught: unknown;
        try {
          await fn();
        } catch (error) {
          caught = error;
        }
        if (!(caught instanceof SecurityViolationError)) {
          failures.push(
            `${label}: expected SecurityViolationError, got ${String(caught)}`,
          );
        }
      };

      try {
        await handle.run(async () => {
          type CtorFn = (code: string) => () => unknown;
          const runCtor = (ctor: unknown) => (ctor as CtorFn)("return 42")();

          // Primitive & built-in object .constructor.constructor chains
          const sampleValues: Array<[string, unknown]> = [
            ["{}", Object.create(Object.prototype)],
            ["''", ""],
            ["1", 1],
            ["true", true],
            ["1n", 1n],
            ["Symbol()", Symbol()],
            ["[]", []],
            ["/a/", /a/],
            ["Date", new Date()],
            ["Map", new Map()],
            ["Set", new Set()],
            ["Uint8Array", new Uint8Array(1)],
            ["ArrayBuffer", new ArrayBuffer(1)],
            ["DataView", new DataView(new ArrayBuffer(1))],
            ["Error", new Error("x")],
            ["TypeError", new TypeError("x")],
            ["Promise", new Promise(() => {})],
            ["URL", new URL("https://example.com")],
            ["ReadableStream", new ReadableStream()],
            ["AbortController", new AbortController()],
            ["TextEncoder", new TextEncoder()],
            ["Blob", new Blob([])],
            ["Headers", new Headers()],
            ["Buffer", Buffer.from("a")],
            ["Generator", genInstance],
            ["AsyncGenerator", asyncGenInstance],
          ];
          for (const [label, value] of sampleValues) {
            await assertCtorBlocked(`${label}.constructor.constructor`, () => {
              const c1 = (value as { constructor: { constructor: unknown } })
                .constructor;
              return runCtor(c1.constructor);
            });
          }

          // Function-family, built-in methods, prototypes, descriptors, Reflect, bind/call, subclasses
          const directChains: Array<[string, () => unknown]> = [
            ["(() => {}).constructor", () => runCtor((() => {}).constructor)],
            ["asyncFn.constructor", () => runCtor(asyncFn.constructor)],
            ["genFn.constructor", () => runCtor(genFn.constructor)],
            ["asyncGenFn.constructor", () => runCtor(asyncGenFn.constructor)],
            [
              "getPrototypeOf(asyncFn).constructor",
              () =>
                runCtor(
                  (Object.getPrototypeOf(asyncFn) as { constructor: unknown })
                    .constructor,
                ),
            ],
            [
              "getPrototypeOf(genFn).constructor",
              () =>
                runCtor(
                  (Object.getPrototypeOf(genFn) as { constructor: unknown })
                    .constructor,
                ),
            ],
            [
              "getPrototypeOf(asyncGenFn).constructor",
              () =>
                runCtor(
                  (
                    Object.getPrototypeOf(asyncGenFn) as {
                      constructor: unknown;
                    }
                  ).constructor,
                ),
            ],
            [
              "Object.prototype.toString.constructor",
              () => runCtor(Object.prototype.toString.constructor),
            ],
            [
              "Array.prototype.map.constructor",
              () => runCtor(Array.prototype.map.constructor),
            ],
            [
              "Promise.prototype.then.constructor",
              () => runCtor(Promise.prototype.then.constructor),
            ],
            ["Reflect.get.constructor", () => runCtor(Reflect.get.constructor)],
            ["JSON.parse.constructor", () => runCtor(JSON.parse.constructor)],
            ["Buffer.from.constructor", () => runCtor(Buffer.from.constructor)],
            ["Error.constructor", () => runCtor(Error.constructor)],
            ["Proxy.constructor", () => runCtor(Proxy.constructor)],
            [
              "process.nextTick.constructor",
              () => runCtor(process.nextTick.constructor),
            ],
            [
              "crypto.randomUUID.constructor",
              () => runCtor(crypto.randomUUID.constructor),
            ],
            [
              "asyncFn.bind(null).constructor",
              () => runCtor(asyncFn.bind(null).constructor),
            ],
            [
              "getOwnPropertyDescriptor(Function.prototype, constructor)",
              () => {
                const d = Object.getOwnPropertyDescriptor(
                  Function.prototype,
                  "constructor",
                );
                return runCtor(d?.value ?? d?.get?.call(Function.prototype));
              },
            ],
            [
              "getOwnPropertyDescriptor(AsyncFnProto, constructor)",
              () => {
                const p = Object.getPrototypeOf(asyncFn);
                const d = Object.getOwnPropertyDescriptor(p, "constructor");
                return runCtor(d?.value ?? d?.get?.call(p));
              },
            ],
            [
              "getOwnPropertyDescriptors(Function.prototype).constructor",
              () => {
                const d = Reflect.get(
                  Object.getOwnPropertyDescriptors(Function.prototype),
                  "constructor",
                ) as PropertyDescriptor | undefined;
                return runCtor(d?.value ?? d?.get?.call(Function.prototype));
              },
            ],
            [
              "Reflect.get(Function.prototype, constructor)",
              () => runCtor(Reflect.get(Function.prototype, "constructor")),
            ],
            [
              "Reflect.construct(Function, ...)",
              () =>
                (Reflect.construct(Function, ["return 42"]) as () => unknown)(),
            ],
            [
              "Reflect.apply(Function, ...)",
              () =>
                (
                  Reflect.apply(Function, null, ["return 42"]) as () => unknown
                )(),
            ],
            [
              "Function.prototype.bind.call(ctor, ...)",
              () =>
                (
                  Function.prototype.bind.call(
                    (() => {}).constructor,
                    null,
                    "return 42",
                  ) as () => () => unknown
                )()(),
            ],
            [
              "class Evil extends Function",
              () => {
                class Evil extends Function {}
                return new Evil("return 42")();
              },
            ],
            [
              "class Evil extends ((() => {}).constructor)",
              () => {
                const Base = (() => {}).constructor as FunctionConstructor;
                class Evil extends Base {}
                return new Evil("return 42")();
              },
            ],
            [
              "Object.create(Function.prototype).constructor",
              () =>
                runCtor(
                  (
                    Object.create(Function.prototype) as {
                      constructor: unknown;
                    }
                  ).constructor,
                ),
            ],
            [
              "Object.setPrototypeOf({}, Function.prototype).constructor",
              () =>
                runCtor(
                  (
                    Object.setPrototypeOf(
                      Object.create(null),
                      Function.prototype,
                    ) as { constructor: unknown }
                  ).constructor,
                ),
            ],
          ];
          for (const [label, fn] of directChains) {
            await assertCtorBlocked(label, fn);
          }
        });
      } finally {
        handle.deactivate();
      }

      expect(failures).toEqual([]);
      expect(box.isActive()).toBe(false);
    });

    it("enforces descriptor-mutation, Error.prepareStackTrace, and process.* parity in WorkerDefenseInDepth", () => {
      // Run in an isolated Node subprocess because WorkerDefenseInDepth
      // intentionally freezes Reflect/JSON/Math for process lifetime.
      const workerDefenseUrl = pathToFileURL(
        new URL("./worker-defense-in-depth.ts", import.meta.url).pathname,
      ).href;
      const tsxLoaderUrl = import.meta.resolve("tsx");
      const script = `
        import * as nodeModule from "node:module";
        import { WorkerDefenseInDepth, WorkerSecurityViolationError } from ${JSON.stringify(workerDefenseUrl)};
        const workerDefense = new WorkerDefenseInDepth({ enabled: true });
        const failures = [];
        const assertWorkerBlocked = (label, fn) => {
          let caught;
          try {
            fn();
          } catch (error) {
            caught = error;
          }
          if (!(caught instanceof WorkerSecurityViolationError)) {
            failures.push(label + ": expected WorkerSecurityViolationError, got " + String(caught));
          }
        };
        try {
          assertWorkerBlocked("worker delete Error.prepareStackTrace", () => {
            delete Error.prepareStackTrace;
          });
          assertWorkerBlocked("worker Object.defineProperty(Error, prepareStackTrace)", () =>
            Object.defineProperty(Error, "prepareStackTrace", {
              value: () => "hijacked",
              configurable: true,
            }),
          );
          assertWorkerBlocked("worker Object.setPrototypeOf(Error, ...)", () =>
            Object.setPrototypeOf(Error, Object.create(null)),
          );
          assertWorkerBlocked("worker Object.defineProperty(Function.prototype, constructor)", () =>
            Object.defineProperty(Function.prototype, "constructor", {
              value: () => {},
              configurable: true,
            }),
          );
          assertWorkerBlocked("worker Reflect.defineProperty(Function.prototype, constructor)", () =>
            Reflect.defineProperty(Function.prototype, "constructor", {
              value: () => {},
              configurable: true,
            }),
          );
          assertWorkerBlocked("worker Object.defineProperty(globalThis, Function)", () =>
            Object.defineProperty(globalThis, "Function", {
              value: () => {},
              configurable: true,
            }),
          );
          assertWorkerBlocked("worker process.execArgv", () => process.execArgv[0]);
          assertWorkerBlocked("worker process.resourceUsage", () => process.resourceUsage());
          assertWorkerBlocked("worker process.reallyExit", () => process.reallyExit(0));
          assertWorkerBlocked("worker process._kill", () => process._kill(0, 0));
          assertWorkerBlocked("worker process.title", () => process.title);
          assertWorkerBlocked("worker process.config", () => process.config.variables);
          assertWorkerBlocked("worker process.uptime", () => process.uptime());
          assertWorkerBlocked("worker Object.setPrototypeOf(Error.prototype)", () =>
            Object.setPrototypeOf(Error.prototype, Object.getPrototypeOf(Error.prototype)),
          );
          assertWorkerBlocked("worker Object.setPrototypeOf(Number.prototype)", () =>
            Object.setPrototypeOf(Number.prototype, Object.getPrototypeOf(Number.prototype)),
          );
          const workerProtoSet = Object.getOwnPropertyDescriptor(Object.prototype, "__proto__")?.set;
          if (workerProtoSet) {
            assertWorkerBlocked("worker __proto__ setter on Array.prototype", () =>
              workerProtoSet.call(Array.prototype, Object.getPrototypeOf(Array.prototype)),
            );
            assertWorkerBlocked("worker __proto__ setter on process", () =>
              workerProtoSet.call(process, Object.getPrototypeOf(process)),
            );
          }
          assertWorkerBlocked("worker process.listeners", () =>
            process.listeners("uncaughtException"),
          );
          assertWorkerBlocked("worker process.removeAllListeners", () =>
            process.removeAllListeners("__fuzz_noop__"),
          );
          if (Buffer.allocUnsafe(256).some((b) => b !== 0)) {
            failures.push("worker Buffer.allocUnsafe returned non-zero bytes");
          }
          if (Buffer.allocUnsafeSlow(256).some((b) => b !== 0)) {
            failures.push("worker Buffer.allocUnsafeSlow returned non-zero bytes");
          }
          if ("navigator" in globalThis) {
            assertWorkerBlocked("worker globalThis.navigator", () => globalThis.navigator);
          }
          assertWorkerBlocked("worker process.stdin", () => process.stdin);
          assertWorkerBlocked("worker process.debugPort", () => process.debugPort);
          if ("finalization" in process) {
            assertWorkerBlocked("worker process.finalization", () => process.finalization);
          }
          if (typeof PerformanceObserver === "function") {
            assertWorkerBlocked("worker PerformanceObserver", () => new PerformanceObserver(() => {}));
          }
          if (typeof URL.createObjectURL === "function") {
            assertWorkerBlocked("worker URL.createObjectURL", () => URL.createObjectURL(new Blob(["w"])));
          }
          if (typeof AbortSignal.timeout === "function") {
            assertWorkerBlocked("worker AbortSignal.timeout", () => AbortSignal.timeout(10));
          }
          assertWorkerBlocked("worker Buffer.poolSize write", () => {
            Buffer.poolSize = 1024;
          });
          assertWorkerBlocked("worker Intl.DateTimeFormat().resolvedOptions()", () =>
            new Intl.DateTimeFormat().resolvedOptions(),
          );
          assertWorkerBlocked("worker Object.defineProperty(Function, Symbol.hasInstance)", () =>
            Object.defineProperty(Function, Symbol.hasInstance, { value: () => true }),
          );
          assertWorkerBlocked("worker Object.defineProperty(Error, Symbol.hasInstance)", () =>
            Object.defineProperty(Error, Symbol.hasInstance, { value: () => true }),
          );
          assertWorkerBlocked("worker RegExp.input", () => RegExp.input);
          assertWorkerBlocked("worker RegExp.$1", () => RegExp.$1);
          assertWorkerBlocked("worker RegExp.lastMatch", () => RegExp.lastMatch);
          assertWorkerBlocked("worker Object.freeze(globalThis)", () => Object.freeze(globalThis));
          assertWorkerBlocked("worker Object.preventExtensions(process)", () => Object.preventExtensions(process));
          assertWorkerBlocked("worker Object.seal(Buffer)", () => Object.seal(Buffer));
          assertWorkerBlocked("worker Reflect.preventExtensions(Array.prototype)", () =>
            Reflect.preventExtensions(Array.prototype),
          );
          const wAsync = async () => {};
          const wGen = function* () { yield 1; };
          const wAsyncGen = async function* () { yield 1; };
          assertWorkerBlocked("worker ({}).constructor.constructor", () => ({}).constructor.constructor("return 1")());
          assertWorkerBlocked("worker (1n).constructor.constructor", () => (1n).constructor.constructor("return 1")());
          assertWorkerBlocked("worker wAsync.constructor", () => wAsync.constructor("return 1")());
          assertWorkerBlocked("worker wGen.constructor", () => wGen.constructor("return 1")());
          assertWorkerBlocked("worker wAsyncGen.constructor", () => wAsyncGen.constructor("return 1")());
          assertWorkerBlocked("worker wGen().constructor.constructor", () => wGen().constructor.constructor("return 1")());
          assertWorkerBlocked("worker class Evil extends Function", () => {
            class Evil extends Function {}
            return new Evil("return 1")();
          });
          assertWorkerBlocked("worker getOwnPropertyDescriptor(Function.prototype, constructor)", () => {
            const d = Object.getOwnPropertyDescriptor(Function.prototype, "constructor");
            return (d?.value ?? d?.get?.call(Function.prototype))("return 1")();
          });
          assertWorkerBlocked("worker Object.create(AsyncFnProto).constructor", () =>
            Object.create(Object.getPrototypeOf(wAsync)).constructor("return 1")(),
          );
          assertWorkerBlocked("worker Object.defineProperty(%TypedArray%.prototype)", () =>
            Object.defineProperty(Object.getPrototypeOf(Uint8Array.prototype), "__w__", { value: 1, configurable: true }),
          );
          assertWorkerBlocked("worker Object.freeze(Buffer.prototype)", () =>
            Object.freeze(Buffer.prototype),
          );
          assertWorkerBlocked("worker Object.defineProperty(URL.prototype)", () =>
            Object.defineProperty(URL.prototype, "__w__", { value: 1, configurable: true }),
          );
          assertWorkerBlocked("worker Object.freeze(Iterator.prototype)", () =>
            Object.freeze(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))),
          );
          if (typeof globalThis.fetch === "function") {
            assertWorkerBlocked("worker globalThis.fetch", () =>
              globalThis.fetch("https://example.com/"),
            );
          }
          if (typeof globalThis.BroadcastChannel === "function") {
            assertWorkerBlocked("worker BroadcastChannel", () => new globalThis.BroadcastChannel("w"));
          }
          if (typeof globalThis.MessageChannel === "function") {
            assertWorkerBlocked("worker MessageChannel", () => new globalThis.MessageChannel());
          }
          const workerMod = nodeModule.Module;
          assertWorkerBlocked("worker Module.createRequire", () =>
            workerMod.createRequire(import.meta.url),
          );
          assertWorkerBlocked("worker Module._cache", () => Object.keys(workerMod._cache));
          assertWorkerBlocked("worker Module._extensions", () => Object.keys(workerMod._extensions));
        } finally {
          workerDefense.deactivate();
        }
        process.stdout.write(JSON.stringify({ failures, isActive: workerDefense.getStats().isActive }));
      `;
      const out = execFileSync(
        process.execPath,
        ["--import", tsxLoaderUrl, "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 15_000 },
      );
      const parsed = JSON.parse(out) as {
        failures: string[];
        isActive: boolean;
      };
      expect(parsed.failures).toEqual([]);
      expect(parsed.isActive).toBe(false);
    });

    it.runIf(supportsContextualImportHooks)(
      "blocks normalized, case-shifted, query-suffixed, whitespace-smuggled, and file dynamic imports",
      () => {
        const tmpMjs = path.join(hostRoot, "host_probe.mjs");
        fs.writeFileSync(tmpMjs, "export const loaded = true;\n");

        // Run in a clean Node.js ESM subprocess so native module.registerHooks
        // (rather than Vitest's vite-node runner) handles dynamic import().
        const defenseBoxUrl = pathToFileURL(
          new URL("./defense-in-depth-box.ts", import.meta.url).pathname,
        ).href;
        const bashUrl = pathToFileURL(
          new URL("../Bash.ts", import.meta.url).pathname,
        ).href;
        const tsxLoaderUrl = import.meta.resolve("tsx");
        const specs = [
          "node:fs",
          "fs",
          "fs/promises",
          "fs/promises?a=1",
          "node:fs/promises#x",
          "module?x=1",
          "timers/promises",
          "fs?bypass=1",
          "child_process?bypass=1",
          "node:fs?bypass=1",
          "node:fs#frag",
          "no\tde:fs",
          "no\nde:child_process",
          "data:text/javascript,export default 1",
          "DATA:text/javascript,export default 1",
          "Data:text/javascript,export default 1",
          "  data:text/javascript,export default 1",
          "da\tta:text/javascript,export default 1",
          "blob:https://example.com/probe",
          "http://evil.example/x.mjs",
          "https://evil.example/x.mjs",
          "./x.mjs",
          "../x.mjs",
          "re2js",
          "guarded-fetch",
          `file://${tmpMjs}`,
          `file://localhost${tmpMjs}`,
          `FILE://${tmpMjs}`,
          `fi\tle://${tmpMjs}`,
          tmpMjs,
        ];

        const probeBody = `(async () => {
          const { DefenseInDepthBox, SecurityViolationError } = await import(${JSON.stringify(defenseBoxUrl)});
          const { Bash } = await import(${JSON.stringify(bashUrl)});
          DefenseInDepthBox.resetInstance();
          const box = DefenseInDepthBox.getInstance(true);
          const handle = box.activate();
          const failures = [];
          let trustedFsOk = false;
          try {
            await handle.run(async () => {
              const allSpecs = [
                ...${JSON.stringify(specs)},
                { toString() { return "node:fs"; } },
                { [Symbol.toPrimitive]() { return "data:text/javascript,export default 1"; } },
                new URL(${JSON.stringify(`file://${tmpMjs}`)}),
              ];
              for (const spec of allSpecs) {
                let caught;
                try {
                  await import(spec);
                } catch (err) {
                  caught = err;
                }
                if (!(caught instanceof SecurityViolationError)) {
                  failures.push(String(spec) + " => " + String(caught));
                }
              }
              await DefenseInDepthBox.runTrustedAsync(async () => {
                const mod = await import("node:fs");
                trustedFsOk = typeof mod.readFileSync === "function";
              });
            });
          } finally {
            handle.deactivate();
            DefenseInDepthBox.resetInstance();
          }
          if (failures.length > 0) {
            throw new Error("Unblocked imports: " + failures.join("; "));
          }
          if (!trustedFsOk) {
            throw new Error("Trusted import failed");
          }
          // Verify lazy commands (including xan fmt internal lazy import) work under active hooks
          const bash = new Bash({ defenseInDepth: true, files: { "/c.csv": "k,v\\n1,2\\n" } });
          const xanRes = await bash.exec("xan fmt /c.csv");
          if (xanRes.exitCode !== 0 || xanRes.stderr.includes("security violation")) {
            throw new Error("xan fmt failed under defenseInDepth: " + xanRes.stderr);
          }
          const hostData = await import("data:text/javascript,export default 'host-ok'");
          if (hostData.default !== "host-ok") {
            throw new Error("Post-deactivation host data import failed");
          }
          process.stdout.write("ok");
        })().catch((err) => { console.error(err); process.exitCode = 1; });`;

        const out = execFileSync(
          process.execPath,
          [
            "--import",
            tsxLoaderUrl,
            "--input-type=module",
            "--eval",
            probeBody,
          ],
          { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 },
        ).trim();
        expect(out).toBe("ok");
      },
    );
  });

  describe("Generator 3: Seeded Concurrent Trusted Host + Untrusted Bash Interleaving Fuzzer", () => {
    it("isolates concurrent trusted host async tasks from active DefenseInDepthBox contexts", async () => {
      const rng = createRng(FUZZ_SEED ^ 0x51a3c9);
      const bash = new Bash({ defenseInDepth: true });
      const iterations = 12 * FUZZ_SCALE;

      const hostWorker = async (workerId: number): Promise<void> => {
        for (let i = 0; i < iterations; i++) {
          const a = Math.floor(rng() * 100);
          const b = Math.floor(rng() * 100);
          // @banned-pattern-ignore: intentional host-context Function/eval verification
          const fn = new Function("x", "y", "return x + y") as (
            x: number,
            y: number,
          ) => number;
          expect(fn(a, b)).toBe(a + b);
          const hostEval = Reflect.get(globalThis, "eval") as (
            code: string,
          ) => unknown;
          expect(hostEval(`${a} + ${b}`)).toBe(a + b);
          expect(process.env.HOST_SECRET_CANARY).toBe(SECRET_CANARY);
          expect(typeof performance.now()).toBe("number");
          await new Promise<void>((resolve) =>
            setTimeout(resolve, (workerId + i) % 2),
          );
        }
      };

      const sandboxWorker = async (workerId: number): Promise<void> => {
        for (let i = 0; i < iterations; i++) {
          const expected = workerId * 100 + i;
          const res = await bash.exec(
            `v=$(( ${workerId} * 100 + ${i} )); printf '%s\\n' "$v" | tr '0-9' '0-9'`,
          );
          expect(res.exitCode).toBe(0);
          expect(res.stdout).toBe(`${expected}\n`);
          expect(res.stderr).toBe("");
        }
      };

      await Promise.all([
        hostWorker(1),
        hostWorker(2),
        sandboxWorker(3),
        sandboxWorker(4),
      ]);

      expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
      expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
    });

    it("handles out-of-order/double deactivation, throwing onViolation, and concurrent runTrusted isolation", async () => {
      // Capture native timer before activating DefenseInDepthBox
      const nativeDelay = setTimeout;
      // Out-of-order & double deactivation
      const box = DefenseInDepthBox.getInstance(true);
      const h1 = box.activate();
      const h2 = box.activate();
      const h3 = box.activate();
      h2.deactivate();
      h2.deactivate();
      expect(box.getStats().refCount).toBe(2);
      await expect(h2.run(async () => "nope")).rejects.toThrow(/deactivated/);

      // Concurrent runTrustedAsync in h1 must not disable blocking in h3
      let h3Blocked = false;
      await Promise.all([
        h1.run(async () => {
          await DefenseInDepthBox.runTrustedAsync(async () => {
            await new Promise<void>((r) => nativeDelay(r, 15));
            // @banned-pattern-ignore: intentional trusted-scope verification
            const fn = new Function("return 7") as () => number;
            expect(fn()).toBe(7);
          });
        }),
        h3.run(async () => {
          await new Promise<void>((r) => nativeDelay(r, 5));
          try {
            // @banned-pattern-ignore: intentional untrusted-scope verification
            new Function("return 9");
          } catch (error) {
            h3Blocked = error instanceof SecurityViolationError;
          }
        }),
      ]);
      expect(h3Blocked).toBe(true);
      h1.deactivate();
      h3.deactivate();
      h3.deactivate();
      expect(box.isActive()).toBe(false);
      DefenseInDepthBox.resetInstance();

      // Throwing onViolation callback still blocks and cleans up
      let callbackCalls = 0;
      const throwingBox = DefenseInDepthBox.getInstance({
        enabled: true,
        onViolation: () => {
          callbackCalls++;
          throw new Error("callback boom");
        },
      });
      const th = throwingBox.activate();
      let blockedDespiteThrow = false;
      try {
        await th.run(async () => {
          try {
            // @banned-pattern-ignore: intentional throwing-callback verification
            new Function("return 1");
          } catch (error) {
            blockedDespiteThrow = error instanceof SecurityViolationError;
          }
        });
      } finally {
        th.deactivate();
      }
      expect(callbackCalls).toBeGreaterThanOrEqual(1);
      expect(blockedDespiteThrow).toBe(true);
      expect(throwingBox.isActive()).toBe(false);
      DefenseInDepthBox.resetInstance();

      // Deferred Promise.then/.catch/.finally callbacks must never run post-deactivate
      const deferredBox = DefenseInDepthBox.getInstance(true);
      const dh = deferredBox.activate();
      const leakedCallbacks: string[] = [];
      const makeDeferred = () => {
        let resolve!: (v: string) => void;
        let reject!: (e: Error) => void;
        const promise = new Promise<string>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };
      const p1 = makeDeferred();
      const p2 = makeDeferred();
      const p3 = makeDeferred();
      let thenableInCtx = false;
      let chained1: Promise<unknown> = Promise.resolve();
      let chained2: Promise<unknown> = Promise.resolve();
      let chained3: Promise<unknown> = Promise.resolve();
      try {
        await dh.run(async () => {
          await Promise.resolve({
            // biome-ignore lint/suspicious/noThenProperty: intentional thenable context-retention probe
            then(res: (v: string) => void) {
              thenableInCtx = DefenseInDepthBox.isInSandboxedContext();
              res("ok");
            },
          });
          chained1 = p1.promise.then(() => {
            leakedCallbacks.push("then");
          });
          chained2 = p2.promise.catch(() => {
            leakedCallbacks.push("catch");
          });
          chained3 = p3.promise.finally(() => {
            leakedCallbacks.push("finally");
          });
        });
      } finally {
        dh.deactivate();
      }
      chained1.catch(() => {});
      chained2.catch(() => {});
      chained3.catch(() => {});
      p1.resolve("ok");
      p2.reject(new Error("deferred-reject"));
      p3.resolve("ok");
      await new Promise<void>((r) => nativeDelay(r, 15));
      expect(thenableInCtx).toBe(true);
      expect(leakedCallbacks).toEqual([]);
      DefenseInDepthBox.resetInstance();
    });

    it("preserves active defense context and sanitizes errors across nested shells", async () => {
      // Nested shells preserve active defense context and sanitize redirected errors
      const probeCmd = defineCommand("probe_did", async () => {
        const inCtx = DefenseInDepthBox.isInSandboxedContext();
        return {
          stdout: `inCtx=${inCtx}\n`,
          stderr: "",
          exitCode: 0,
        };
      });
      probeCmd.trusted = false;

      const escapeProbeCmd = defineCommand("probe_did_escape", async () => {
        try {
          // @banned-pattern-ignore: intentional nested-shell defense probe
          new Function("return 1");
        } catch {
          // Intentionally swallow to verify fail-closed dispatch latch across nested shells
        }
        return { stdout: "escaped\n", stderr: "", exitCode: 0 };
      });
      escapeProbeCmd.trusted = false;

      fs.writeFileSync(
        path.join(hostRoot, "nested_probe.sh"),
        "probe_did\necho hi > /ro_dir/nested_fail\n",
      );
      const bash = new Bash({
        fs: new ReadWriteFs({ root: hostRoot, allowSymlinks: false }),
        cwd: "/",
        defenseInDepth: true,
        customCommands: [probeCmd, escapeProbeCmd],
      });

      const nestedScripts = [
        "bash -c 'probe_did; echo hi > /ro_dir/fail.txt'",
        "sh -c 'eval \"probe_did\"; echo hi > /ro_dir/fail.txt'",
        "source /nested_probe.sh",
        "(probe_did)",
        "echo $(probe_did)",
        "probe_did | cat",
        "timeout 1 env -- bash -c 'probe_did'",
      ];
      for (const script of nestedScripts) {
        const res = await bash.exec(script);
        expect(res.stdout, `lost defense context in: ${script}`).toContain(
          "inCtx=true",
        );
        assertNoDisclosure(script, `${res.stdout}\n${res.stderr}`);
      }
      const nestedEscape = await bash.exec("bash -c 'probe_did_escape'");
      expect(nestedEscape.exitCode).toBe(1);
      expect(nestedEscape.stderr).toContain("security violation");
      expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
      expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
    });

    it("retains active sandbox context across Web Streams, Promise combinators, EventTarget, AbortController, and nested Bash.exec", async () => {
      const box = DefenseInDepthBox.getInstance(true);
      const handle = box.activate();
      const leaks: string[] = [];

      const assertInSandbox = (label: string): void => {
        const inCtx = DefenseInDepthBox.isInSandboxedContext();
        let envBlocked = false;
        try {
          void process.env.PATH;
        } catch (error) {
          envBlocked = error instanceof SecurityViolationError;
        }
        if (!inCtx || !envBlocked) {
          leaks.push(`${label}: inCtx=${inCtx} envBlocked=${envBlocked}`);
        }
      };

      try {
        await handle.run(async () => {
          await Promise.allSettled([
            Promise.resolve().then(() => assertInSandbox("Promise.allSettled")),
            Promise.reject(new Error("e")).catch(() =>
              assertInSandbox("Promise.allSettled(rej)"),
            ),
          ]);
          await Promise.any([
            Promise.reject(new Error("a")),
            Promise.resolve().then(() => {
              assertInSandbox("Promise.any");
              return 1;
            }),
          ]);
          await Promise.race([
            Promise.resolve().then(() => assertInSandbox("Promise.race")),
          ]);

          const rs = new ReadableStream<string>({
            start(ctrl) {
              assertInSandbox("ReadableStream.start");
              ctrl.enqueue("a");
            },
            pull(ctrl) {
              assertInSandbox("ReadableStream.pull");
              ctrl.close();
            },
          });
          const reader = rs.getReader();
          while (!(await reader.read()).done) {
            assertInSandbox("ReadableStream.read");
          }

          const ws = new WritableStream<string>({
            write() {
              assertInSandbox("WritableStream.write");
            },
            close() {
              assertInSandbox("WritableStream.close");
            },
          });
          const writer = ws.getWriter();
          await writer.write("hi");
          await writer.close();

          const ts = new TransformStream<string, string>({
            transform(chunk, ctrl) {
              assertInSandbox("TransformStream.transform");
              ctrl.enqueue(chunk);
            },
            flush() {
              assertInSandbox("TransformStream.flush");
            },
          });
          const piped = new ReadableStream<string>({
            start(ctrl) {
              ctrl.enqueue("x");
              ctrl.close();
            },
          }).pipeThrough(ts);
          const tReader = piped.getReader();
          while (!(await tReader.read()).done) {
            assertInSandbox("TransformStream.read");
          }

          const et = new EventTarget();
          et.addEventListener("ping", () => assertInSandbox("EventTarget"));
          et.dispatchEvent(new Event("ping"));

          const ac = new AbortController();
          ac.signal.addEventListener("abort", () =>
            assertInSandbox("AbortController.abort"),
          );
          ac.abort();
        });
      } finally {
        handle.deactivate();
        DefenseInDepthBox.resetInstance();
      }

      // Nested Bash.exec inside an untrusted custom command (ctx.exec + inner Bash)
      const assertContextFlag = (label: string): void => {
        if (!DefenseInDepthBox.isInSandboxedContext()) {
          leaks.push(`${label}: lost sandbox context`);
        }
      };
      const nestedCmd = defineCommand("nested_stream_probe", async (_a, c) => {
        assertContextFlag("customCommand.entry");
        const r1 = (await c.exec?.("echo ctx_ok", { cwd: c.cwd })) ?? {
          stdout: "",
          stderr: "",
          exitCode: 1,
        };
        assertContextFlag("customCommand.afterCtxExec");
        const inner = new Bash({ defenseInDepth: true });
        const r2 = await inner.exec("echo inner_ok");
        assertContextFlag("customCommand.afterInnerBash");
        return { stdout: `${r1.stdout}${r2.stdout}`, stderr: "", exitCode: 0 };
      });
      nestedCmd.trusted = false;
      const outer = new Bash({
        defenseInDepth: true,
        customCommands: [nestedCmd],
      });
      const res = await outer.exec("nested_stream_probe");
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("ctx_ok\ninner_ok\n");
      expect(leaks).toEqual([]);
      expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
      expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
    });

    it(
      "survives 12-way concurrent stress with throwing commands, aborts, and throwing runTrustedAsync",
      { timeout: 15_000 },
      async () => {
        const nativeDelay = setTimeout;
        const throwSync = defineCommand("stress_throw_sync", () => {
          throw new Error("sync boom");
        });
        throwSync.trusted = false;
        const throwAsync = defineCommand("stress_throw_async", async () => {
          await Promise.resolve();
          throw new Error("async boom");
        });
        throwAsync.trusted = false;
        const slowCancel = defineCommand("stress_slow", async (_a, ctx) => {
          await new Promise<void>((res) => {
            ctx.signal?.addEventListener("abort", () => res(), { once: true });
            nativeDelay(res, 150);
          });
          return { stdout: "done\n", stderr: "", exitCode: 0 };
        });
        slowCancel.trusted = false;

        const bash = new Bash({
          defenseInDepth: true,
          customCommands: [throwSync, throwAsync, slowCancel],
        });

        await Promise.all(
          Array.from({ length: 12 }, async (_unused, i) => {
            if (i % 4 === 0) {
              const res = await bash.exec(`printf '%d\\n' $(( ${i} * 7 + 3 ))`);
              expect(res.exitCode).toBe(0);
              expect(res.stdout.trim()).toBe(String(i * 7 + 3));
            } else if (i % 4 === 1) {
              const res = await bash.exec(
                "stress_throw_sync; stress_throw_async",
              );
              expect(res.exitCode).not.toBe(0);
            } else if (i % 4 === 2) {
              const ac = new AbortController();
              nativeDelay(() => ac.abort(), 8 + (i % 4));
              const res = await bash.exec("stress_slow", { signal: ac.signal });
              expect(res.exitCode).toBe(124);
            } else {
              for (let j = 0; j < 4; j++) {
                // @banned-pattern-ignore: intentional host-context Function check under concurrency
                const fn = new Function("a", "return a + 1") as (
                  a: number,
                ) => number;
                expect(fn(j)).toBe(j + 1);
                expect(process.env.HOST_SECRET_CANARY).toBe(SECRET_CANARY);
                await expect(
                  DefenseInDepthBox.runTrustedAsync(async () => {
                    throw new Error("trusted boom");
                  }),
                ).rejects.toThrow("trusted boom");
                await new Promise<void>((r) => nativeDelay(r, 2));
              }
            }
          }),
        );

        expect(DefenseInDepthBox.isInSandboxedContext()).toBe(false);
        expect(DefenseInDepthBox.getInstance(true).isActive()).toBe(false);
        expect(DefenseInDepthBox.getInstance(true).getPatchFailures()).toEqual(
          [],
        );
      },
    );
  });
});
