import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NoEvalBox,
  NoEvalViolationError,
  withNoEval,
  withNoEvalSync,
} from "./index.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distIndexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

describe("no-eval scoped hardening and violation store", () => {
  it("evicts emptyProbe entries before real violations, freezes recorded violations, and ignores inherited Object.prototype.value in CallSite", () => {
    const box = NoEvalBox.getInstance({ logViolations: false });
    box.clearViolations();
    const objProto = Object.prototype as Record<string, unknown>;
    try {
      withNoEvalSync(
        () => {
          for (let i = 0; i < 1005; i += 1) {
            try {
              new Function("");
            } catch {}
          }
          try {
            new Function("return 1");
          } catch {}
          let capturedFile: unknown;
          const prevPrepare = Error.prepareStackTrace;
          Error.prepareStackTrace = (_err, sites) => {
            const first = sites[0] as unknown as { getFileName(): unknown };
            return first.getFileName();
          };
          objProto.value = () => "polluted";
          try {
            capturedFile = new Error("stack-check").stack;
          } finally {
            delete objProto.value;
            Error.prepareStackTrace = prevPrepare;
          }
          expect(capturedFile).not.toBe("polluted");
        },
        { logViolations: false },
      );

      const recorded = box.getViolations();
      expect(recorded).toHaveLength(1000);
      const real = recorded[recorded.length - 1];
      expect(real?.emptyProbe).toBeUndefined();
      expect(Object.isFrozen(real)).toBe(true);
    } finally {
      delete objProto.value;
      box.clearViolations();
    }
  });

  it("preserves outer enforcing options in nested withNoEval, isolates audit WebAssembly flags, and keeps proxies active in runTrusted", async () => {
    const minimalWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

    // Outer enforcing WebAssembly stays enforced inside default inner withNoEval.
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            expect(() => WebAssembly.compile(minimalWasm)).toThrow(
              NoEvalViolationError,
            );
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          },
          {
            auditMode: true,
            excludeViolationTypes: ["function_constructor"],
            logViolations: false,
          },
        );
      },
      { blockWebAssembly: true, logViolations: false },
    );

    // Outer audit WebAssembly + inner enforcing non-WebAssembly must not falsely block WebAssembly.
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            const mod = await WebAssembly.compile(minimalWasm);
            expect(mod).toBeInstanceOf(WebAssembly.Module);
          },
          { auditMode: false, blockWebAssembly: false, logViolations: false },
        );
      },
      { auditMode: true, blockWebAssembly: true, logViolations: false },
    );

    // Outer enforcing non-WebAssembly + inner audit WebAssembly must not falsely block WebAssembly.
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            const mod = await WebAssembly.compile(minimalWasm);
            expect(mod).toBeInstanceOf(WebAssembly.Module);
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          },
          { auditMode: true, blockWebAssembly: true, logViolations: false },
        );
      },
      { auditMode: false, blockWebAssembly: false, logViolations: false },
    );

    // Nested allowCallers with the same pattern intersect their allowed types.
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            expect(new Function("return 42")()).toBe(42);
            expect(() => setTimeout("1", 0)).toThrow(NoEvalViolationError);
          },
          {
            allowCallers: [
              {
                pattern: "no-eval.scoped-hardening.test.ts",
                types: ["function_constructor"],
              },
            ],
            logViolations: false,
          },
        );
      },
      {
        allowCallers: [
          {
            pattern: "no-eval.scoped-hardening.test.ts",
            types: ["timer_string_eval", "function_constructor"],
          },
        ],
        logViolations: false,
      },
    );

    // Nested scope logger cannot suppress or steal an enclosing scope's logger.
    const outerLogs: string[] = [];
    const innerLogs: string[] = [];
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          },
          {
            logViolations: false,
            logger: (line) => innerLogs.push(line),
          },
        );
        await withNoEval(
          async () => {
            expect(() => new Function("return 2")()).toThrow(
              NoEvalViolationError,
            );
          },
          {
            logViolations: true,
            logger: (line) => innerLogs.push(line),
          },
        );
      },
      {
        logViolations: true,
        logger: (line) => outerLogs.push(line),
      },
    );
    expect(outerLogs).toHaveLength(2);
    expect(innerLogs).toHaveLength(1);

    // Cached references obtained inside runTrusted remain proxied after runTrusted exits.
    const box = NoEvalBox.getInstance({ logViolations: false });
    const handle = box.activate({
      blockWebAssembly: true,
      prepareStackTrace: "block",
      logViolations: false,
    });
    try {
      await handle.run(async () => {
        let cachedCompile!: typeof WebAssembly.compile;
        let cachedError!: ErrorConstructor;
        handle.runTrusted(() => {
          cachedCompile = WebAssembly.compile;
          cachedError = globalThis.Error;
        });
        await handle.runTrustedAsync(async () => {
          const mod = await cachedCompile(minimalWasm);
          expect(mod).toBeInstanceOf(WebAssembly.Module);
        });
        expect(() => cachedCompile(minimalWasm)).toThrow(NoEvalViolationError);
        expect(() => {
          delete (cachedError as unknown as Record<string, unknown>)
            .prepareStackTrace;
        }).toThrow(NoEvalViolationError);
      });
    } finally {
      handle.deactivate();
    }
  });

  it("keeps Function.prototype.constructor guarded for concurrent enforcing scopes during audit assignments", async () => {
    const originalCtor = Function.prototype.constructor;
    const customCtor = function customAuditCtor(): void {};
    const makeDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const { promise: enforcingDone, resolve: releaseEnforcing } =
      makeDeferred();
    const { promise: waitEnforcingReady, resolve: enforcingReady } =
      makeDeferred();

    const enforcingTask = withNoEval(
      async () => {
        enforcingReady();
        await enforcingDone;
        expect(() => {
          (() => {}).constructor("return 1")();
        }).toThrow(NoEvalViolationError);
      },
      { auditMode: false, logViolations: false },
    );

    try {
      await waitEnforcingReady;
      let observedInAudit: unknown;
      await withNoEval(
        async () => {
          (Function.prototype as { constructor: unknown }).constructor =
            customCtor;
          observedInAudit = Function.prototype.constructor;
        },
        { auditMode: true, logViolations: false },
      );
      releaseEnforcing();
      await enforcingTask;
      expect(observedInAudit).toBe(customCtor);
      // Accepted audit-mode assignment survives final scoped restoration.
      expect(Function.prototype.constructor).toBe(customCtor);
    } finally {
      releaseEnforcing();
      await enforcingTask.catch(() => {});
      (Function.prototype as { constructor: unknown }).constructor =
        originalCtor;
    }
  });

  it("preserves both inner custom logger and outer default console.error, and preserves telemetry across mixed audit/enforcing nesting", async () => {
    // 1. Outer default withNoEval() + inner { logger } invokes BOTH inner logger and fallback console.error
    const defaultPlusInnerLoggerScript = `
      import { withNoEvalSync, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const innerLines = [];
      withNoEvalSync(() => {
        withNoEvalSync(() => {
          try {
            new Function("return 1")();
          } catch (e) {
            if (!(e instanceof NoEvalViolationError)) throw e;
          }
        }, {
          logger(line) {
            innerLines.push(line);
          },
        });
      });
      if (innerLines.length !== 1 || !innerLines[0].includes("[NO_EVAL_VIOLATION]")) {
        throw new Error("Expected inner logger to receive violation line, got: " + JSON.stringify(innerLines));
      }
      console.log("BOTH_SINKS_OK");
    `;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", defaultPlusInnerLoggerScript],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("BOTH_SINKS_OK");
    expect(res.stderr).toContain("[NO_EVAL_VIOLATION]");

    // 2. Mixed audit/enforcing nesting preserves both onViolation and logger telemetry
    //    without promoting audit-only blockWebAssembly into a hard block.
    const minimalWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

    // 2a. Outer audit (blockWebAssembly: true) + inner enforcing (blockWebAssembly: false)
    const outerAuditViolations: string[] = [];
    const innerEnforcingViolations: string[] = [];
    const outerAuditLogs: string[] = [];
    const innerEnforcingLogs: string[] = [];
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            const mod = await WebAssembly.compile(minimalWasm);
            expect(mod).toBeInstanceOf(WebAssembly.Module);
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          },
          {
            auditMode: false,
            blockWebAssembly: false,
            onViolation(v) {
              innerEnforcingViolations.push(v.type);
            },
            logger(line) {
              innerEnforcingLogs.push(line);
            },
          },
        );
      },
      {
        auditMode: true,
        blockWebAssembly: true,
        onViolation(v) {
          outerAuditViolations.push(v.type);
        },
        logger(line) {
          outerAuditLogs.push(line);
        },
      },
    );
    expect(outerAuditViolations).toEqual(["function_constructor"]);
    expect(innerEnforcingViolations).toEqual(["function_constructor"]);
    expect(outerAuditLogs).toHaveLength(1);
    expect(innerEnforcingLogs).toHaveLength(1);

    // 2b. Outer enforcing (blockWebAssembly: false) + inner audit (blockWebAssembly: true)
    const outerEnforcingViolations: string[] = [];
    const innerAuditViolations: string[] = [];
    const outerEnforcingLogs: string[] = [];
    const innerAuditLogs: string[] = [];
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            const mod = await WebAssembly.compile(minimalWasm);
            expect(mod).toBeInstanceOf(WebAssembly.Module);
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          },
          {
            auditMode: true,
            blockWebAssembly: true,
            onViolation(v) {
              innerAuditViolations.push(v.type);
            },
            logger(line) {
              innerAuditLogs.push(line);
            },
          },
        );
      },
      {
        auditMode: false,
        blockWebAssembly: false,
        onViolation(v) {
          outerEnforcingViolations.push(v.type);
        },
        logger(line) {
          outerEnforcingLogs.push(line);
        },
      },
    );
    expect(outerEnforcingViolations).toEqual(["function_constructor"]);
    expect(innerAuditViolations).toEqual(["function_constructor"]);
    expect(outerEnforcingLogs).toHaveLength(1);
    expect(innerAuditLogs).toHaveLength(1);
  });
});
