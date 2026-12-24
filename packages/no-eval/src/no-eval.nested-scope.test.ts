import { afterEach, describe, expect, it } from "vitest";
import {
  NoEvalBox,
  type NoEvalViolation,
  NoEvalViolationError,
  withNoEval,
  withNoEvalSync,
} from "./index.js";

function callEval(code: string): unknown {
  // biome-ignore lint/security/noGlobalEval: indirect eval test helper
  return globalThis.eval(code);
}

describe("no-eval nested scopes and concurrent tamper isolation", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  it("prevents an inner withNoEval scope from downgrading outer enforcement, features, or prepareStackTrace", async () => {
    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            expect(() => callEval("1 + 1")).toThrow(NoEvalViolationError);
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
            expect(() => setTimeout("1 + 1", 0)).toThrow(NoEvalViolationError);
            expect(() => WebAssembly.compile(new Uint8Array(0))).toThrow(
              NoEvalViolationError,
            );
            expect(() => {
              Error.prepareStackTrace = () => "hijacked";
            }).toThrow(NoEvalViolationError);
          },
          {
            auditMode: true,
            excludeViolationTypes: ["eval", "function_constructor"],
            blockStringTimers: false,
            blockWebAssembly: false,
            prepareStackTrace: "allow",
            allowCallers: [
              { pattern: "no-eval.nested-scope.test.ts", match: "stack" },
            ],
            logViolations: false,
          },
        );
      },
      {
        blockStringTimers: true,
        blockWebAssembly: true,
        prepareStackTrace: "block",
        logViolations: false,
      },
    );
  });

  it("keeps enforcing an outermost scope beyond 64 nested scopes", () => {
    const nest = (depth: number): void => {
      if (depth === 0) {
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
        return;
      }
      withNoEvalSync(() => nest(depth - 1), {
        auditMode: true,
        logViolations: false,
      });
    };

    withNoEvalSync(() => nest(70), { logViolations: false });
  });

  it("scopes handle.runTrusted and runTrustedAsync strictly to that handle's executionId", async () => {
    const box = NoEvalBox.getInstance({ logViolations: false });
    const outer = box.activate({ logViolations: false });
    const inner = box.activate({ logViolations: false });

    try {
      await outer.run(async () => {
        await inner.run(async () => {
          expect(() =>
            inner.runTrusted(() => new Function("return 1")()),
          ).toThrow(NoEvalViolationError);

          await expect(
            inner.runTrustedAsync(async () => {
              await Promise.resolve();
              return new Function("return 1")();
            }),
          ).rejects.toThrow(NoEvalViolationError);

          const allowed = outer.runTrusted(() =>
            inner.runTrusted(() => new Function("return 42")()),
          );
          expect(allowed).toBe(42);
        });
      });
    } finally {
      inner.deactivate();
      outer.deactivate();
    }
  });

  it("attributes violations to the outer enforcing scope when an inner scope is audit-only or excludes the type", () => {
    const outerViolations: NoEvalViolation[] = [];
    const innerViolations: NoEvalViolation[] = [];
    const box = NoEvalBox.getInstance({ logViolations: false });
    const outer = box.activate({
      logViolations: false,
      onViolation: (violation) => outerViolations.push(violation),
    });
    const inner = box.activate({
      auditMode: true,
      logViolations: false,
      onViolation: (violation) => innerViolations.push(violation),
    });

    try {
      outer.run(() => {
        inner.run(() => {
          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );
        });
      });
    } finally {
      inner.deactivate();
      outer.deactivate();
    }

    expect(outerViolations).toHaveLength(1);
    expect(outerViolations[0]?.executionId).toBe(outer.executionId);
    expect(innerViolations).toHaveLength(0);
  });

  it("keeps shared descriptor tamper guards intact when a concurrent audit or permissive scope runs alongside an enforcing scope", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origCompile = WebAssembly.compile;
    let auditCaughtEvalRedefine = false;
    let auditCaughtWasmRedefine = false;
    let auditCaughtPrepareDelete = false;

    await Promise.all([
      withNoEval(
        async () => {
          await new Promise((resolve) => origSetTimeout(resolve, 15));
          expect(() => callEval("1 + 1")).toThrow(NoEvalViolationError);
          expect(() => WebAssembly.compile(new Uint8Array(0))).toThrow(
            NoEvalViolationError,
          );
          let leakedFn: unknown = "unset";
          const prev = Error.prepareStackTrace;
          try {
            Error.prepareStackTrace = (_err, sites) => {
              leakedFn = sites[0]?.getFunction?.();
              return "ok";
            };
            void new Error("probe").stack;
          } finally {
            Error.prepareStackTrace = prev;
          }
          expect(leakedFn).toBeUndefined();
        },
        {
          blockWebAssembly: true,
          prepareStackTrace: "sanitize",
          logViolations: false,
        },
      ),
      withNoEval(
        async () => {
          await new Promise((resolve) => origSetTimeout(resolve, 5));
          try {
            Object.defineProperty(globalThis, "eval", {
              value: () => 123,
              configurable: true,
              writable: true,
            });
          } catch (error) {
            auditCaughtEvalRedefine = error instanceof NoEvalViolationError;
          }
          try {
            Object.defineProperty(WebAssembly, "compile", {
              value: origCompile,
              configurable: true,
              writable: true,
            });
          } catch (error) {
            auditCaughtWasmRedefine = error instanceof NoEvalViolationError;
          }
          try {
            delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
          } catch (error) {
            auditCaughtPrepareDelete = error instanceof NoEvalViolationError;
          }
        },
        {
          auditMode: true,
          blockWebAssembly: false,
          prepareStackTrace: "allow",
          excludeViolationTypes: [
            "tamper_attempt",
            "error_prepare_stack_trace",
          ],
          logViolations: false,
        },
      ),
    ]);

    expect(auditCaughtEvalRedefine).toBe(true);
    expect(auditCaughtWasmRedefine).toBe(true);
    expect(auditCaughtPrepareDelete).toBe(true);
  });
});
