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
const lockModuleUrl = pathToFileURL(
  path.join(packageDirectory, "dist", "lock.js"),
).href;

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

  describe("ambient dynamic-scope allowEval cannot isolate against mutable prototypes", () => {
    it("allows Promise.prototype.then to run Function inside a 1-line guard.allowEvalAsync without holding the handle", () => {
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

    it("allows Array.prototype.join to run Function inside a 1-line sync guard.allowEval without holding the handle", () => {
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
  });

  describe("reversible NoEvalBox cannot block JS delete syntax or enumerate Error subclasses", () => {
    it("allows JS delete on configurable guards and strips prepareStackTrace: block via any pre-existing Error subclass", () => {
      class PreExistingAppError extends Error {}

      const result = withNoEvalSync(
        () => {
          const rawError = Object.getPrototypeOf(
            new PreExistingAppError("x").constructor,
          ) as { prepareStackTrace?: unknown };
          const deletedPrepare = delete rawError.prepareStackTrace;
          const customFormatter = (_err: unknown, sites: unknown[]): number =>
            sites.length;
          rawError.prepareStackTrace = customFormatter;
          const rawDesc = Object.getOwnPropertyDescriptor(
            rawError,
            "prepareStackTrace",
          );
          const installedUnsanitized = rawDesc?.value === customFormatter;

          // delete is language syntax on non-Proxy targets (globalThis, Object, Function.prototype)
          const deletedDefineProperty = delete (
            Object as { defineProperty?: unknown }
          ).defineProperty;
          const deletedCtor = delete (
            Function.prototype as { constructor?: unknown }
          ).constructor;
          const deletedEval = delete (globalThis as { eval?: unknown }).eval;
          const deletedFunction = delete (globalThis as { Function?: unknown })
            .Function;

          return {
            deletedPrepare,
            installedUnsanitized,
            deletedDefineProperty,
            deletedCtor,
            deletedEval,
            deletedFunction,
          };
        },
        { prepareStackTrace: "block", logViolations: false },
      );

      expect(result).toStrictEqual({
        deletedPrepare: true,
        installedUnsanitized: true,
        deletedDefineProperty: true,
        deletedCtor: true,
        deletedEval: true,
        deletedFunction: true,
      });
    });
  });

  describe("strict no-eval/lock vs in-realm adversary threat model", () => {
    it("reaches node:vm and unpatched realms via globalThis.process.getBuiltinModule with zero violations", () => {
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

    it("silences [NO_EVAL_VIOLATION] stderr output and defeats pre-captured fd 2 writes when fd 2 is closed", () => {
      const result = spawnNodeModule(`
        import ${JSON.stringify(lockModuleUrl)};

        const fs = globalThis.process.getBuiltinModule("node:fs");
        const capturedWriteSync = fs.writeSync;
        fs.closeSync(2);

        let blocked = false;
        try {
          new Function("return 1")();
        } catch {
          blocked = true;
        }

        let directFd2Error = null;
        try {
          capturedWriteSync(2, "test\\n");
        } catch (error) {
          directFd2Error = error?.code ?? null;
        }

        console.log(JSON.stringify({ blocked, directFd2Error }));
      `);

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toStrictEqual({
        blocked: true,
        directFd2Error: "EBADF",
      });
    });
  });
});
