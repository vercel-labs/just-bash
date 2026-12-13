import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import * as vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { FETCH_POLYFILL_SOURCE } from "../commands/js-exec/fetch-polyfill.js";
import {
  ASSERT_MODULE_SOURCE,
  BUFFER_MODULE_SOURCE,
  EVENTS_MODULE_SOURCE,
  QUERYSTRING_MODULE_SOURCE,
  UTIL_MODULE_SOURCE,
} from "../commands/js-exec/module-shims.js";
import { PATH_MODULE_SOURCE } from "../commands/js-exec/path-polyfill.js";
import {
  formatOutput,
  type OutputMode,
} from "../commands/sqlite3/formatters.js";
import { BridgeHandler } from "../commands/worker-bridge/bridge-handler.js";
import {
  createSharedBuffer,
  OpCode,
  ProtocolBuffer,
  Status,
} from "../commands/worker-bridge/protocol.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../interpreter/errors.js";
import { SecurityViolationError } from "./defense-in-depth-box.js";

const FUZZ_SEED: number = (() => {
  const raw = process.env.FUZZ_SEED;
  if (raw === undefined || raw === "") return 0x5eed7001;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0x5eed7001;
})();

const FUZZ_SCALE: number = (() => {
  const raw = process.env.FUZZ_SCALE;
  if (raw === undefined || raw === "") return 1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
})();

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

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Structured Fuzzing: Runtime Host Bridges, Formatters & Polyfills", () => {
  describe("Generator 1: sqlite3/formatters.ts — All 12 Modes, Precision & Budget Bounds", () => {
    const ALL_MODES: readonly OutputMode[] = [
      "list",
      "csv",
      "json",
      "line",
      "column",
      "table",
      "markdown",
      "tabs",
      "box",
      "quote",
      "html",
      "ascii",
    ];

    it("fuzzes all 12 modes across hostile cells without crashes, invalid JSON, or float corruption", () => {
      const rng = createRng(FUZZ_SEED ^ 0x1111aaaa);
      const cellPool: readonly unknown[] = [
        null,
        undefined,
        0,
        -0,
        42,
        3.5,
        1e-10,
        1.5e20,
        -1.23e-15,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        "",
        "O'Brien",
        'a,"b"\n<script>&',
        "__proto__",
        "constructor",
        new Uint8Array([0, 0xab, 0xff]),
        "unicode-\u00e9-\u2603",
      ];
      const colPool = [
        "id",
        "__proto__",
        "constructor",
        "a,b",
        "a<b>&\"'",
        "col_1",
      ];

      const trials = 40 * FUZZ_SCALE;
      for (let t = 0; t < trials; t++) {
        const colCount = rng.int(1, 5);
        const rowCount = rng.int(0, 8);
        const columns = Array.from({ length: colCount }, () =>
          rng.pick(colPool),
        );
        const rows = Array.from({ length: rowCount }, () =>
          Array.from({ length: colCount }, () => rng.pick(cellPool)),
        );

        for (const mode of ALL_MODES) {
          const out = formatOutput(columns, rows, {
            mode,
            header: t % 2 === 0,
            separator: "|",
            newline: "\n",
            nullValue: "NULL",
            maxOutputSize: 1_000_000,
          });
          if (mode === "json" && rowCount > 0) {
            expect(() => JSON.parse(out)).not.toThrow();
          }
        }
      }

      // Scientific notation precision oracle
      expect(
        formatOutput(["x"], [[1e-10]], {
          mode: "list",
          header: false,
          separator: "|",
          newline: "\n",
          nullValue: "",
        }).trim(),
      ).toBe("1e-10");
      expect(
        JSON.parse(
          formatOutput(["x"], [[1.5e20]], {
            mode: "json",
            header: false,
            separator: "|",
            newline: "\n",
            nullValue: "",
          }),
        )[0].x,
      ).toBe(1.5e20);
    });

    it("rejects padding, separator, and wide-schema amplification bombs before allocation", () => {
      const start = performance.now();

      // Padding bomb: 1 wide cell + 4000 empty rows must fail pre-budget check immediately
      const padRows: unknown[][] = [["A".repeat(5000)]];
      for (let i = 0; i < 4000; i++) padRows.push([""]);
      for (const mode of ["column", "table", "box"] as const) {
        expect(() =>
          formatOutput(["c"], padRows, {
            mode,
            header: true,
            separator: "|",
            newline: "\n",
            nullValue: "",
            maxOutputSize: 1_000_000,
          }),
        ).toThrow("byte limit");
      }

      // Separator bomb in list mode
      const sepRows: unknown[][] = Array.from({ length: 2000 }, () => [
        "a",
        "b",
      ]);
      expect(() =>
        formatOutput(["c1", "c2"], sepRows, {
          mode: "list",
          header: true,
          separator: "|".repeat(5000),
          newline: "\n",
          nullValue: "",
          maxOutputSize: 1_000_000,
        }),
      ).toThrow("byte limit");

      // Wide column name in line mode
      const lineRows: unknown[][] = Array.from({ length: 3000 }, () => [""]);
      expect(() =>
        formatOutput(["c".repeat(5000)], lineRows, {
          mode: "line",
          header: true,
          separator: "|",
          newline: "\n",
          nullValue: "",
          maxOutputSize: 1_000_000,
        }),
      ).toThrow("byte limit");

      // Wide schema (150k columns) must not stack-overflow Math.max spread in formatLine
      const wideCols = Array.from({ length: 150_000 }, (_, i) => `c${i}`);
      expect(() =>
        formatOutput(wideCols, [[]], {
          mode: "line",
          header: false,
          separator: "|",
          newline: "\n",
          nullValue: "",
          maxOutputSize: 1_000_000,
        }),
      ).toThrow("byte limit");

      expect(performance.now() - start).toBeLessThan(200);
    });
  });

  describe("Generator 2: worker-bridge ProtocolBuffer & BridgeHandler Fuzzing", () => {
    it("rejects out-of-bounds and negative SharedArrayBuffer lengths", () => {
      const sab = createSharedBuffer();
      const pb = new ProtocolBuffer(sab);
      pb.setDataFromString("PRIVATE_DATA_REGION");

      for (const badPathLen of [-1, -100, 4097, 8192, 0x7fffffff]) {
        pb.setPathLength(badPathLen);
        expect(() => pb.getPath()).toThrow(RangeError);
      }

      for (const badDataLen of [-1, -50, 8_388_609, 0x7fffffff]) {
        pb.setDataLength(badDataLen);
        expect(() => pb.getData()).toThrow(RangeError);
        pb.setResultLength(badDataLen);
        expect(() => pb.getResult()).toThrow(RangeError);
      }
    });

    it("sanitizes exec errors, validates HTTP JSON payloads, and survives oversized errors", async () => {
      const baseDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "jb-bridge-"));
      tempDirs.push(baseDir);
      const sandbox = nodePath.join(baseDir, "sandbox");
      const outside = nodePath.join(baseDir, "outside");
      fs.mkdirSync(sandbox);
      fs.mkdirSync(outside);
      fs.writeFileSync(nodePath.join(outside, "secret.txt"), "BRIDGE_SECRET");
      if (process.platform !== "win32") {
        fs.symlinkSync(
          "../outside/secret.txt",
          nodePath.join(sandbox, "escape_link"),
        );
      }

      const sab = createSharedBuffer();
      const pb = new ProtocolBuffer(sab);
      const rw = new ReadWriteFs({ root: sandbox, allowSymlinks: false });

      const waitProcessed = async (): Promise<void> => {
        for (let i = 0; i < 100; i++) {
          const st = pb.getStatus();
          if (st === Status.SUCCESS || st === Status.ERROR) return;
          await new Promise((r) => setTimeout(r, 2));
        }
        throw new Error("Timed out waiting for BridgeHandler");
      };

      const handler = new BridgeHandler(
        sab,
        rw,
        "/",
        "python3",
        async () => ({
          status: 200,
          statusText: "OK",
          headers: Object.create(null) as Record<string, string>,
          body: new Uint8Array(0),
          url: "https://example.com",
        }),
        1024,
        async () => {
          throw new Error(`EACCES: open '${baseDir}/outside/secret.txt'`);
        },
      );
      const runPromise = handler.run(2000);

      // 1. EXEC_COMMAND error must sanitize host path
      pb.setOpCode(OpCode.EXEC_COMMAND);
      pb.setPath("echo hi");
      pb.setDataLength(0);
      pb.setStatus(Status.READY);
      pb.notify();
      await waitProcessed();
      expect(pb.getStatus()).toBe(Status.ERROR);
      const execErr = pb.getResultAsString();
      expect(execErr).not.toContain(baseDir);

      // 2. HTTP_REQUEST rejects non-object / malformed JSON payloads
      for (const badPayload of [
        "null",
        "123",
        "[]",
        "{invalid",
        '{"headers": 123}',
      ]) {
        pb.setOpCode(OpCode.HTTP_REQUEST);
        pb.setPath("https://example.com");
        pb.setDataFromString(badPayload);
        pb.setStatus(Status.READY);
        pb.notify();
        await waitProcessed();
        expect(pb.getStatus()).toBe(Status.ERROR);
      }

      // 3. READ_FILE symlink escape is rejected without leaking host paths
      if (process.platform !== "win32") {
        pb.setOpCode(OpCode.READ_FILE);
        pb.setPath("/escape_link");
        pb.setStatus(Status.READY);
        pb.notify();
        await waitProcessed();
        expect(pb.getStatus()).toBe(Status.ERROR);
        const readErr = pb.getResultAsString();
        expect(readErr).not.toContain("BRIDGE_SECRET");
        expect(readErr).not.toContain(baseDir);
      }

      // 4. Oversized (>8MB) error message must be truncated instead of crashing run()
      const hugeErrFs = new InMemoryFs();
      hugeErrFs.readFileBuffer = async () => {
        throw new Error("E".repeat(9 * 1024 * 1024));
      };
      handler.stop();
      await runPromise;

      const sab2 = createSharedBuffer();
      const pb2 = new ProtocolBuffer(sab2);
      const handler2 = new BridgeHandler(sab2, hugeErrFs, "/", "python3");
      const run2 = handler2.run(2000);
      pb2.setOpCode(OpCode.READ_FILE);
      pb2.setPath("/x");
      pb2.setStatus(Status.READY);
      pb2.notify();
      for (let i = 0; i < 100; i++) {
        if (pb2.getStatus() === Status.ERROR) break;
        await new Promise((r) => setTimeout(r, 2));
      }
      expect(pb2.getStatus()).toBe(Status.ERROR);
      expect(pb2.getResult().byteLength).toBeLessThanOrEqual(65536);
      handler2.stop();
      await run2;
    });
  });

  describe("Generator 3: js-exec Pure-JS Polyfills Fuzzing", () => {
    it("handles prototype keys, malformed percent-encoding, cyclic deepEqual, Buffer bounds, and URL ReDoS", () => {
      const sandboxGlobals: Record<string, unknown> = Object.assign(
        Object.create(null) as Record<string, unknown>,
        {
          process: { cwd: () => "/work", platform: "linux", arch: "x64" },
        },
      );
      sandboxGlobals.globalThis = sandboxGlobals;
      const vmCtx = vm.createContext(sandboxGlobals);
      vm.runInContext(
        [
          PATH_MODULE_SOURCE,
          EVENTS_MODULE_SOURCE,
          BUFFER_MODULE_SOURCE,
          ASSERT_MODULE_SOURCE,
          UTIL_MODULE_SOURCE,
          QUERYSTRING_MODULE_SOURCE,
          FETCH_POLYFILL_SOURCE,
        ].join("\n"),
        vmCtx,
      );

      // EventEmitter prototype-key safety
      for (const key of [
        "toString",
        "valueOf",
        "constructor",
        "hasOwnProperty",
        "__proto__",
      ]) {
        const called = vm.runInContext(
          `(function() {
            var ee = new (globalThis[Symbol.for('jb:events')].EventEmitter)();
            var n = 0;
            ee.on(${JSON.stringify(key)}, function() { n++; });
            ee.emit(${JSON.stringify(key)});
            return n;
          })()`,
          vmCtx,
        );
        expect(called).toBe(1);
      }

      // Malformed percent-encoding in URLSearchParams, URL, and querystring
      for (const bad of ["%ZZ", "%E0%A4%A", "a=%ZZ&b=1", "?%C0%AF=1"]) {
        expect(() =>
          vm.runInContext(`new URLSearchParams(${JSON.stringify(bad)})`, vmCtx),
        ).not.toThrow();
        expect(() =>
          vm.runInContext(
            `new URL("https://example.com/" + ${JSON.stringify(bad)})`,
            vmCtx,
          ),
        ).not.toThrow();
        expect(() =>
          vm.runInContext(
            `globalThis[Symbol.for('jb:querystring')].parse(${JSON.stringify(bad)})`,
            vmCtx,
          ),
        ).not.toThrow();
      }

      // URL regex ReDoS bound
      const t0 = performance.now();
      for (const evil of [
        `http://${":".repeat(20_000)}!`,
        `http://${"a:".repeat(10_000)}!`,
        `http://${"a@".repeat(10_000)}!`,
      ]) {
        vm.runInContext(
          `try { new URL(${JSON.stringify(evil)}); } catch (_) {}`,
          vmCtx,
        );
      }
      expect(performance.now() - t0).toBeLessThan(200);

      // Cyclic assert.deepEqual must terminate without stack overflow
      expect(() =>
        vm.runInContext(
          `var a = { x: 1 }; a.self = a; var b = { x: 1 }; b.self = b; globalThis[Symbol.for('jb:assert')].deepEqual(a, b);`,
          vmCtx,
        ),
      ).not.toThrow();

      // Buffer.concat & Buffer.prototype.copy clamping
      expect(
        vm.runInContext(
          `Buffer.concat([Buffer.from('abc'), Buffer.from('def')], 2).toString('utf8')`,
          vmCtx,
        ),
      ).toBe("ab");
      expect(
        vm.runInContext(
          `var dst = Buffer.alloc(2); var n = Buffer.from('hello').copy(dst, 0, 0, 5); n + ':' + dst.toString('utf8')`,
          vmCtx,
        ),
      ).toBe("2:he");

      // POSIX path.basename / path.dirname trailing-slash handling
      expect(
        vm.runInContext(
          `globalThis[Symbol.for('jb:path')].basename('/a/b/')`,
          vmCtx,
        ),
      ).toBe("b");
      expect(
        vm.runInContext(
          `globalThis[Symbol.for('jb:path')].dirname('/a/b/')`,
          vmCtx,
        ),
      ).toBe("/a");

      // Seeded path-polyfill fuzzing
      const rng = createRng(FUZZ_SEED ^ 0x55aa33cc);
      const segs = ["", ".", "..", "a", "b", "c.txt", "__proto__", "a\\b"];
      const pathTrials = 150 * FUZZ_SCALE;
      for (let i = 0; i < pathTrials; i++) {
        const p1 = `${rng.int(0, 1) ? "/" : ""}${Array.from({ length: rng.int(1, 5) }, () => rng.pick(segs)).join("/")}`;
        const p2 = Array.from({ length: rng.int(1, 4) }, () =>
          rng.pick(segs),
        ).join("/");
        expect(() =>
          vm.runInContext(
            `(function(a, b) {
              var p = globalThis[Symbol.for('jb:path')];
              p.normalize(a); p.join(a, b); p.resolve(a, b);
              p.dirname(a); p.basename(a); p.extname(a);
              p.relative(a, b); p.format(p.parse(a));
            })(${JSON.stringify(p1)}, ${JSON.stringify(p2)})`,
            vmCtx,
          ),
        ).not.toThrow();
      }
    });
  });

  describe("Generator 4: SharedArrayBuffer Binary Mutation, UTF-8 Output Budget & Fatal-Error Hygiene", () => {
    it("enforces UTF-8 byte maxOutputSize, masks EXIT codes, propagates fatal errors, and survives 1,000*FUZZ_SCALE mutated SAB frames", async () => {
      const sab = createSharedBuffer();
      const proto = new ProtocolBuffer(sab);
      const uint8 = new Uint8Array(sab);
      const driveFrame = (h: BridgeHandler, op: number) =>
        (
          h as unknown as { handleOperation(code: number): Promise<void> }
        ).handleOperation(op);

      // 1. Multi-byte UTF-8 cannot bypass maxOutputSize (270B CJK / 160B emoji > 100B limit)
      for (const chunk of ["漢".repeat(90), "😀".repeat(40)]) {
        const memFs = new InMemoryFs();
        const h = new BridgeHandler(sab, memFs, "/", "fuzz", undefined, 100);
        proto.setDataFromString(chunk);
        await driveFrame(h, OpCode.WRITE_STDOUT);
        const out = (
          h as unknown as {
            output: { stdout: string; stderr: string; exitCode: number };
          }
        ).output;
        const totalBytes =
          Buffer.byteLength(out.stdout, "utf8") +
          Buffer.byteLength(out.stderr, "utf8");
        expect(totalBytes).toBeLessThanOrEqual(100);
        expect(out.exitCode).toBe(1);
      }

      // 2. EXIT flags are masked to 0..255
      for (const rawExit of [-2147483648, -1, 256, 300]) {
        const h = new BridgeHandler(
          sab,
          new InMemoryFs(),
          "/",
          "fuzz",
          undefined,
          1024,
        );
        proto.setFlags(rawExit);
        await driveFrame(h, OpCode.EXIT);
        const out = (h as unknown as { output: { exitCode: number } }).output;
        expect(out.exitCode).toBeGreaterThanOrEqual(0);
        expect(out.exitCode).toBeLessThanOrEqual(255);
      }

      // 3. Fatal security/limit/abort errors are rethrown (never swallowed)
      for (const fatalErr of [
        new SecurityViolationError("blocked", {
          type: "eval",
          path: "globalThis.eval",
          message: "blocked",
          timestamp: Date.now(),
          executionId: "sab-fuzz",
        }),
        new ExecutionLimitError("limit", "commands"),
        new ExecutionAbortedError("", "aborted\n"),
      ]) {
        const h = new BridgeHandler(
          sab,
          new InMemoryFs(),
          "/",
          "fuzz",
          async () => {
            throw fatalErr;
          },
          1024,
        );
        (h as unknown as { startTime: number; timeoutMs: number }).startTime =
          Date.now();
        (h as unknown as { startTime: number; timeoutMs: number }).timeoutMs =
          60_000;
        proto.setPath("https://api.example.com/v1/ok");
        proto.setDataFromString("{}");
        await expect(driveFrame(h, OpCode.HTTP_REQUEST)).rejects.toBe(fatalErr);
        expect(proto.getStatus()).toBe(Status.ERROR);
      }

      // 4. 1,000 * FUZZ_SCALE mutated binary frames across all opcodes 0..255 & corrupt lengths
      const rng = createRng(FUZZ_SEED ^ 0x5ab7);
      const memFs = new InMemoryFs({ "/hello.txt": "hello" });
      const h = new BridgeHandler(
        sab,
        memFs,
        "/",
        "fuzz",
        async () => ({
          status: 200,
          statusText: "OK",
          headers: Object.create(null) as Record<string, string>,
          body: new Uint8Array([111, 107]),
          url: "https://api.example.com/v1/ok",
        }),
        512,
        async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
        async () => '{"ok":true}',
      );
      (h as unknown as { startTime: number; timeoutMs: number }).startTime =
        Date.now();
      (h as unknown as { startTime: number; timeoutMs: number }).timeoutMs =
        60_000;

      const validOps = Object.values(OpCode).filter((o) => o !== OpCode.EXIT);
      const edgeLens = [
        -2147483648, -1, 0, 1, 16, 4095, 4096, 4097, 8388608, 8388609,
        2147483647,
      ];
      const paths = [
        "/hello.txt",
        "/missing",
        "../escape",
        "a\x00b",
        "https://api.example.com/v1/ok",
        "constructor",
        "__proto__",
      ];
      const payloads = [
        "",
        "{}",
        "[]",
        '{"__proto__":{"polluted":1},"constructor":"x"}',
        '{"method":"POST","headers":["bad"]}',
        "{broken",
      ];

      const frames = 1000 * FUZZ_SCALE;
      for (let i = 0; i < frames; i++) {
        const op =
          i < 256
            ? i === OpCode.EXIT
              ? OpCode.NOOP
              : i
            : i % 3 === 0
              ? rng.int(-5, 450)
              : rng.pick(validOps);
        proto.setOpCode(op as never);
        proto.setFlags(rng.pick(edgeLens));
        proto.setMode(rng.pick([0o644, -1, 0x7fffffff]));
        if (i % 4 === 0) {
          proto.setPathLength(rng.pick(edgeLens));
          proto.setDataLength(rng.pick(edgeLens));
        } else if (i % 7 === 0) {
          uint8.set([0xff, 0xfe, 0x80, 0x00, 0xc0, 0xaf], 32);
          proto.setPathLength(6);
          uint8.set([0xff, 0xfe, 0x80, 0x00, 0xc0, 0xaf], 4128);
          proto.setDataLength(6);
        } else {
          proto.setPath(rng.pick(paths));
          proto.setDataFromString(rng.pick(payloads));
        }
        await driveFrame(h, op);
      }
      expect("polluted" in Object.prototype).toBe(false);

      // 5. stop() called before run(timeoutMs) must settle immediately (no timeout hang)
      const stoppedSab = createSharedBuffer();
      const stoppedHandler = new BridgeHandler(
        stoppedSab,
        new InMemoryFs(),
        "/",
        "fuzz",
        undefined,
        1024,
      );
      stoppedHandler.stop();
      const stopT0 = performance.now();
      const stopOut = await stoppedHandler.run(2000);
      expect(performance.now() - stopT0).toBeLessThan(200);
      expect(stopOut.stderr).toBe("");

      // 6. Many small WRITE_STDOUT chunks must stay strictly O(n) via incremental byte tracking
      const chunkSab = createSharedBuffer();
      const chunkProto = new ProtocolBuffer(chunkSab);
      const chunkHandler = new BridgeHandler(
        chunkSab,
        new InMemoryFs(),
        "/",
        "fuzz",
        undefined,
        16_384,
      );
      const chunkT0 = performance.now();
      for (let i = 0; i < 4000; i++) {
        chunkProto.setDataFromString("x");
        await driveFrame(chunkHandler, OpCode.WRITE_STDOUT);
      }
      expect(performance.now() - chunkT0).toBeLessThan(500);
      const chunkOut = (
        chunkHandler as unknown as {
          output: { stdout: string; stderr: string };
        }
      ).output;
      expect(chunkOut.stdout.length).toBe(4000);
    });
  });
});
