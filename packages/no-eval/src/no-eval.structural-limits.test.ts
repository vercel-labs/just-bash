import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { NoEvalBox, NoEvalViolationError, withNoEvalSync } from "./index.js";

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
const browserModuleUrl = pathToFileURL(
  path.join(packageDirectory, "dist", "browser.js"),
).href;

// Minimal valid WebAssembly binary header (magic + version 1)
const minimalWasmHeader = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

function runNodeModule(script: string): string {
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("no-eval structural limits", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  describe("capability-scoped allowEval ambient inheritance", () => {
    it("allows an Error.prepareStackTrace hook to run Function inside guard.allowEval without holding the handle", () => {
      const output = runNodeModule(`
        import { installNoEval } from ${JSON.stringify(indexModuleUrl)};

        const guard = installNoEval({ logViolations: false });

        // Default prepareStackTrace mode ("sanitize") allows assigning a formatter.
        Error.prepareStackTrace = () => new Function("return 1")();

        // Any .stack read inside allowEval invokes the formatter inside optOutAls.
        const value = guard.allowEval(() => new Error("trace").stack, {
          types: ["function_constructor"],
        });

        console.log(String(value));
      `);

      expect(output).toBe("1");
    });

    it("allows a Promise.prototype.then wrapper to run Function inside guard.allowEvalAsync without holding the handle", () => {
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
  });

  describe("no-eval/audit mutation and lock interaction", () => {
    it("mutates global descriptors in audit mode and causes a later no-eval/lock import to no-op while reporting locked", () => {
      const output = runNodeModule(`
        import ${JSON.stringify(auditModuleUrl)};
        import { handle as lockHandle } from ${JSON.stringify(lockModuleUrl)};
        import { isNoEvalLocked } from ${JSON.stringify(indexModuleUrl)};

        const customTimer = () => 0;
        globalThis.setTimeout = customTimer;
        const timerWriteDropped = globalThis.setTimeout !== customTimer;

        let assignThrew = false;
        try {
          Object.assign = Object.assign;
        } catch (error) {
          assignThrew = error instanceof TypeError;
        }

        const evalResult = (0, eval)("2 + 2");
        console.log(JSON.stringify({
          locked: isNoEvalLocked(),
          handleLocked: lockHandle.isLocked(),
          patchFailures: lockHandle.getPatchFailures().length,
          timerWriteDropped,
          assignThrew,
          evalResult,
        }));
      `);

      expect(JSON.parse(output)).toStrictEqual({
        locked: true,
        handleLocked: true,
        patchFailures: 0,
        timerWriteDropped: true,
        assignThrew: true,
        evalResult: 4,
      });
    });
  });

  describe("reversible NoEvalBox scope boundaries", () => {
    it("exposes raw Error via NoEvalViolationError and allows Annex B __defineGetter__ on configurable descriptors", () => {
      const result = withNoEvalSync(
        () => {
          let deletedPrepareStackTrace = false;
          try {
            new Function("return 1")();
          } catch (error) {
            if (error instanceof NoEvalViolationError) {
              const rawError = Object.getPrototypeOf(error.constructor) as {
                prepareStackTrace?: unknown;
              };
              deletedPrepareStackTrace = delete rawError.prepareStackTrace;
            }
          }

          let defineGetterSucceeded = false;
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
          defineGetterSucceeded =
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

    it("drops outer blockWebAssembly and allows inner auditMode to disable outer blocking in nested scopes", () => {
      const result = withNoEvalSync(
        () => {
          const innerWasm = withNoEvalSync(
            () =>
              new WebAssembly.Module(minimalWasmHeader) instanceof
              WebAssembly.Module,
          );
          const innerAudit = withNoEvalSync(() => new Function("return 1")(), {
            auditMode: true,
            logViolations: false,
          });
          return { innerWasm, innerAudit };
        },
        { blockWebAssembly: true, logViolations: false },
      );

      expect(result).toStrictEqual({
        innerWasm: true,
        innerAudit: 1,
      });
    });

    it("runs stale handle.run() unprotected after forceDeactivate and reverts unrelated concurrent global writes on deactivate", () => {
      const box = NoEvalBox.getInstance({ logViolations: false });
      const staleHandle = box.activate();
      box.forceDeactivate();
      const staleResult = staleHandle.run(() => new Function("return 1")());

      const originalSetTimeout = globalThis.setTimeout;
      const originalAssign = Object.assign;
      const customTimer = (() => 0) as unknown as typeof globalThis.setTimeout;
      const wrappedAssign = ((target: object, ...sources: unknown[]): object =>
        originalAssign(target, ...sources)) as typeof Object.assign;
      const activeHandle = box.activate();
      let visibleDuringScope = false;
      let assignThrewOutsideScope = false;
      let revertedAfterScope = false;

      try {
        try {
          // Unrelated work outside activeHandle.run() while another request holds the box
          globalThis.setTimeout = customTimer;
          visibleDuringScope = globalThis.setTimeout === customTimer;
          try {
            Object.assign = wrappedAssign;
          } catch (error) {
            assignThrewOutsideScope = error instanceof TypeError;
          }
        } finally {
          activeHandle.deactivate();
        }
        revertedAfterScope = globalThis.setTimeout === originalSetTimeout;
      } finally {
        globalThis.setTimeout = originalSetTimeout;
        Object.assign = originalAssign;
      }

      expect({
        staleResult,
        visibleDuringScope,
        assignThrewOutsideScope,
        revertedAfterScope,
      }).toStrictEqual({
        staleResult: 1,
        visibleDuringScope: true,
        assignThrewOutsideScope: true,
        revertedAfterScope: true,
      });
    });
  });

  describe("browser and edge-light bundle", () => {
    it("fails open silently in withNoEval and withNoEvalSync when AsyncLocalStorage is unavailable", () => {
      const output = runNodeModule(`
        import {
          NoEvalBox,
          withNoEval,
          withNoEvalSync,
        } from ${JSON.stringify(browserModuleUrl)};

        const syncResult = withNoEvalSync(() => new Function("return 1")());
        const asyncResult = await withNoEval(() => (0, eval)("2 + 2"));
        const violations = NoEvalBox.getInstance().getViolations().length;

        console.log(JSON.stringify({ syncResult, asyncResult, violations }));
      `);

      expect(JSON.parse(output)).toStrictEqual({
        syncResult: 1,
        asyncResult: 4,
        violations: 0,
      });
    });
  });
});
