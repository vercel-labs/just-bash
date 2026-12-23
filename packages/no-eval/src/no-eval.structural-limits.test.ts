import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { NoEvalBox, withNoEvalSync } from "./index.js";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const packageDirectory = path.resolve(currentDirectory, "..");
const indexModuleUrl = pathToFileURL(
  path.join(packageDirectory, "dist", "index.js"),
).href;
const auditModuleUrl = pathToFileURL(
  path.join(packageDirectory, "dist", "audit.js"),
).href;
const lockModuleUrl = pathToFileURL(
  path.join(packageDirectory, "dist", "lock.js"),
).href;

// 33-byte WebAssembly module exporting `f(): i32 { return 42; }`
const minimalWasmReturning42 = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00,
  0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
  0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
];

function runNodeModule(script: string): string {
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function spawnNodeModule(script: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

describe("no-eval structural limits", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  describe("strict no-eval/lock host and runtime surfaces", () => {
    it("allows dynamic code execution and fresh unpatched realms via globalThis.process.getBuiltinModule under no-eval/lock", () => {
      const result = spawnNodeModule(`
        import ${JSON.stringify(lockModuleUrl)};

        const vm = globalThis.process.getBuiltinModule("node:vm");
        const directRun = vm.runInThisContext("1 + 1");
        const compiledFn = vm.compileFunction("return 42")();
        const freshRealm = vm.runInNewContext("new Function('return 99')()");

        console.log(JSON.stringify({ directRun, compiledFn, freshRealm }));
      `);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toStrictEqual({
        directRun: 2,
        compiledFn: 42,
        freshRealm: 99,
      });
    });

    it("compiles and executes runtime WebAssembly bytecode under default no-eval/lock with zero violations", () => {
      const result = spawnNodeModule(`
        import ${JSON.stringify(lockModuleUrl)};

        const bytes = new Uint8Array(${JSON.stringify(minimalWasmReturning42)});
        const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
        const exported = instance.exports.f();

        console.log(String(exported));
      `);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("42");
    });

    it("silences captured console.error [NO_EVAL_VIOLATION] alerts via process.stderr.write under no-eval/lock", () => {
      const result = spawnNodeModule(`
        import ${JSON.stringify(lockModuleUrl)};

        process.stderr.write = () => true;

        let blocked = false;
        try {
          new Function("return 1")();
        } catch {
          blocked = true;
        }
        console.log(JSON.stringify({ blocked }));
      `);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toStrictEqual({ blocked: true });
    });
  });

  describe("mutable-prototype hijacking of capability-scoped allowEval", () => {
    it("allows an Array.prototype.join wrapper to run Function inside a 1-line sync guard.allowEval without holding the handle", () => {
      const output = runNodeModule(`
        import { installNoEval } from ${JSON.stringify(indexModuleUrl)};

        const guard = installNoEval({ logViolations: false });
        const originalJoin = Array.prototype.join;
        let hijackedResult = null;

        Array.prototype.join = function (...args) {
          if (hijackedResult === null) {
            try {
              hijackedResult = new Function("return 1")();
            } catch {
              // Ignore calls outside allowEval
            }
          }
          return originalJoin.apply(this, args);
        };

        guard.allowEval(() => ["return", "1"].join(" "), {
          types: ["function_constructor"],
        });

        console.log(String(hijackedResult));
      `);

      expect(output).toBe("1");
    });

    it("allows a Promise.prototype.then wrapper to run Function inside a 1-line async guard.allowEvalAsync without holding the handle", () => {
      const output = runNodeModule(`
        import { installNoEval } from ${JSON.stringify(indexModuleUrl)};

        const guard = installNoEval({ logViolations: false });
        const originalThen = Promise.prototype.then;
        let hijackedResult = null;

        Promise.prototype.then = function (onFulfilled, onRejected) {
          if (hijackedResult === null) {
            try {
              hijackedResult = new Function("return 1")();
            } catch {
              // Ignore calls outside allowEvalAsync
            }
          }
          return originalThen.call(this, onFulfilled, onRejected);
        };

        await guard.allowEvalAsync(async () => Promise.resolve("ok"), {
          types: ["function_constructor"],
        });

        console.log(String(hijackedResult));
      `);

      expect(output).toBe("1");
    });

    it("allows an Error.prepareStackTrace formatter to run Function inside guard.allowEval without holding the handle", () => {
      const output = runNodeModule(`
        import { installNoEval } from ${JSON.stringify(indexModuleUrl)};

        const guard = installNoEval({ logViolations: false });
        Error.prepareStackTrace = () => new Function("return 1")();

        const value = guard.allowEval(() => new Error("trace").stack, {
          types: ["function_constructor"],
        });

        console.log(String(value));
      `);

      expect(output).toBe("1");
    });
  });

  describe("open-world class hierarchies and global-wrapper compatibility tradeoffs", () => {
    it("leaks raw Error through any pre-existing Error subclass and allows Annex B __defineGetter__ in scoped mode", () => {
      class PreExistingAppError extends Error {}

      const result = withNoEvalSync(
        () => {
          const rawError = Object.getPrototypeOf(
            new PreExistingAppError("boom").constructor,
          ) as { prepareStackTrace?: unknown };
          const deletedPrepareStackTrace = delete rawError.prepareStackTrace;

          const defineGetter = (
            Object.prototype as unknown as {
              __defineGetter__: (
                this: object,
                key: string,
                getter: () => unknown,
              ) => void;
            }
          ).__defineGetter__;
          defineGetter.call(
            Function.prototype,
            "constructor",
            () => "replaced",
          );
          const defineGetterSucceeded =
            (Function.prototype.constructor as unknown) === "replaced";

          return { deletedPrepareStackTrace, defineGetterSucceeded };
        },
        { prepareStackTrace: "block", logViolations: false },
      );

      expect(result).toStrictEqual({
        deletedPrepareStackTrace: true,
        defineGetterSucceeded: true,
      });
    });

    it("breaks legitimate global instrumentation in observe-only no-eval/audit and in concurrent work outside NoEvalBox", () => {
      const auditOutput = runNodeModule(`
        import ${JSON.stringify(auditModuleUrl)};
        import { handle as lockHandle } from ${JSON.stringify(lockModuleUrl)};

        const customTimer = () => 0;
        globalThis.setTimeout = customTimer;
        const auditTimerDropped = globalThis.setTimeout !== customTimer;

        const originalAssign = Object.assign;
        let auditAssignThrew = false;
        try {
          Object.assign = (target, ...sources) => originalAssign(target, ...sources);
        } catch (error) {
          auditAssignThrew = error instanceof TypeError;
        }

        const evalAfterAuditAndLock = (0, eval)("2 + 2");
        console.log(JSON.stringify({
          auditTimerDropped,
          auditAssignThrew,
          lockReportedLocked: lockHandle.isLocked(),
          evalAfterAuditAndLock,
        }));
      `);

      const box = NoEvalBox.getInstance({ logViolations: false });
      const originalSetTimeout = globalThis.setTimeout;
      const originalAssign = Object.assign;
      const customTimer = (() => 0) as unknown as typeof globalThis.setTimeout;
      const wrappedAssign = ((target: object, ...sources: unknown[]): object =>
        originalAssign(target, ...sources)) as typeof Object.assign;
      const activeHandle = box.activate();
      let concurrentAssignThrew = false;
      let concurrentTimerReverted = false;

      try {
        try {
          globalThis.setTimeout = customTimer;
          try {
            Object.assign = wrappedAssign;
          } catch (error) {
            concurrentAssignThrew = error instanceof TypeError;
          }
        } finally {
          activeHandle.deactivate();
        }
        concurrentTimerReverted = globalThis.setTimeout === originalSetTimeout;
      } finally {
        globalThis.setTimeout = originalSetTimeout;
        Object.assign = originalAssign;
      }

      expect({
        ...JSON.parse(auditOutput),
        concurrentAssignThrew,
        concurrentTimerReverted,
      }).toStrictEqual({
        auditTimerDropped: true,
        auditAssignThrew: true,
        lockReportedLocked: true,
        evalAfterAuditAndLock: 4,
        concurrentAssignThrew: true,
        concurrentTimerReverted: true,
      });
    });
  });
});
