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
          expect(
            outer.runTrusted(() =>
              inner.runTrusted(() => new Function("return 42")()),
            ),
          ).toBe(42);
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
      onViolation: (v) => outerViolations.push(v),
    });
    const inner = box.activate({
      auditMode: true,
      logViolations: false,
      onViolation: (v) => innerViolations.push(v),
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

  it("keeps shared descriptor tamper guards intact and records once during concurrent audit scopes", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origCompile = WebAssembly.compile;
    const auditViolations: NoEvalViolation[] = [];

    await Promise.all([
      withNoEval(
        async () => {
          await new Promise((resolve) => origSetTimeout(resolve, 15));
          expect(() => callEval("1 + 1")).toThrow(NoEvalViolationError);
          expect(() => WebAssembly.compile(new Uint8Array(0))).toThrow(
            NoEvalViolationError,
          );
          let rawSite = true;
          const prev = Error.prepareStackTrace;
          try {
            Error.prepareStackTrace = (_err, sites) => {
              rawSite = sites[0] instanceof Object;
              return "ok";
            };
            void new Error("probe").stack;
          } finally {
            Error.prepareStackTrace = prev;
          }
          expect(rawSite).toBe(false);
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
          expect(() =>
            Object.defineProperty(globalThis, "eval", {
              value: () => 123,
              configurable: true,
              writable: true,
            }),
          ).toThrow(NoEvalViolationError);
          expect(() =>
            Object.defineProperty(WebAssembly, "compile", {
              value: origCompile,
              configurable: true,
              writable: true,
            }),
          ).toThrow(NoEvalViolationError);
          expect(() => {
            delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
          }).toThrow(NoEvalViolationError);
        },
        {
          auditMode: true,
          blockWebAssembly: false,
          prepareStackTrace: "allow",
          logViolations: false,
          onViolation: (v) => auditViolations.push(v),
        },
      ),
    ]);

    expect(auditViolations).toHaveLength(3);
  });

  it("evaluates feature flags per scope so outer audit WebAssembly plus inner enforcing non-WebAssembly only audits", async () => {
    const outerViolations: NoEvalViolation[] = [];
    const innerViolations: NoEvalViolation[] = [];
    const minimalWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            const mod = await WebAssembly.compile(minimalWasm);
            expect(mod).toBeInstanceOf(WebAssembly.Module);
          },
          {
            blockWebAssembly: false,
            logViolations: false,
            onViolation: (v) => innerViolations.push(v),
          },
        );
      },
      {
        auditMode: true,
        blockWebAssembly: true,
        logViolations: false,
        onViolation: (v) => outerViolations.push(v),
      },
    );

    expect(outerViolations).toHaveLength(1);
    expect(outerViolations[0]?.type).toBe("webassembly");
    expect(innerViolations).toHaveLength(0);
  });

  it("keeps outer CallSite sanitization under inner prepareStackTrace: block and suspends runTrusted in pre-existing formatters", () => {
    const prev = Error.prepareStackTrace;
    let rawSite = true;
    let blockedInBlockMode = false;
    try {
      Error.prepareStackTrace = (_err, sites) => {
        rawSite = sites[0] instanceof Object;
        return "formatted";
      };
      withNoEvalSync(
        () => {
          withNoEvalSync(
            () => {
              void new Error("probe").stack;
              expect(() => {
                Error.prepareStackTrace = () => "override";
              }).toThrow(NoEvalViolationError);
            },
            { prepareStackTrace: "block", logViolations: false },
          );
        },
        { prepareStackTrace: "sanitize", logViolations: false },
      );
      expect(rawSite).toBe(false);

      Error.prepareStackTrace = () => {
        try {
          new Function("return 1")();
        } catch (error) {
          blockedInBlockMode = error instanceof NoEvalViolationError;
        }
        return "formatted";
      };
      const box = NoEvalBox.getInstance({ logViolations: false });
      const handle = box.activate({
        prepareStackTrace: "block",
        logViolations: false,
      });
      try {
        handle.run(() => {
          handle.runTrusted(() => {
            void new Error("probe").stack;
          });
        });
      } finally {
        handle.deactivate();
      }
      expect(blockedInBlockMode).toBe(true);
    } finally {
      Error.prepareStackTrace = prev;
    }
  });
});
