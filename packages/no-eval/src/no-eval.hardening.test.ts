import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compileWithFunction } from "./__fixtures__/allowlisted-caller.js";
import {
  NoEvalBox,
  NoEvalViolationError,
  withNoEval,
  withNoEvalSync,
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");

describe("no-eval runtime hardening regressions", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  it("suspends handle.runTrusted and runTrustedAsync opt-outs while Error.prepareStackTrace formatters run", async () => {
    const box = NoEvalBox.getInstance({ logViolations: false });
    const handle = box.activate({
      prepareStackTrace: "sanitize",
      logViolations: false,
    });
    const prev = Error.prepareStackTrace;
    let syncBlocked = false;
    let asyncMicrotaskBlocked = false;
    let pendingMicrotask: Promise<void> | undefined;

    try {
      await handle.run(async () => {
        Error.prepareStackTrace = () => {
          try {
            new Function("return 1")();
          } catch (error) {
            syncBlocked = error instanceof NoEvalViolationError;
          }
          pendingMicrotask = Promise.resolve().then(() => {
            try {
              new Function("return 2")();
            } catch (error) {
              asyncMicrotaskBlocked = error instanceof NoEvalViolationError;
            }
          });
          return "formatted";
        };

        await handle.runTrustedAsync(async () => {
          void new Error("inside-trusted").stack;
          await pendingMicrotask;
          expect(new Function("return 42")()).toBe(42);
        });
      });
    } finally {
      Error.prepareStackTrace = prev;
      handle.deactivate();
    }

    expect(syncBlocked).toBe(true);
    expect(asyncMicrotaskBlocked).toBe(true);
  });

  it("suspends installNoEval allowEval and allowEvalAsync inside Error.prepareStackTrace formatters", () => {
    const script = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(path.join(pkgDir, "dist", "index.js"))};
      const guard = installNoEval({ logViolations: false });
      let syncBlocked = false;
      let microtaskBlocked = false;
      let pending;
      Error.prepareStackTrace = () => {
        try {
          new Function("return 1")();
        } catch (err) {
          syncBlocked = err instanceof NoEvalViolationError;
        }
        pending = Promise.resolve().then(() => {
          try {
            new Function("return 2")();
          } catch (err) {
            microtaskBlocked = err instanceof NoEvalViolationError;
          }
        });
        return "formatted";
      };
      await guard.allowEvalAsync(async () => {
        void new Error("inside-allowEval").stack;
        await pending;
        if (new Function("return 7")() !== 7) throw new Error("allowEval broken");
      });
      if (!syncBlocked) throw new Error("sync formatter escaped allowEval");
      if (!microtaskBlocked) throw new Error("microtask formatter escaped allowEvalAsync");
      console.log("OK");
    `;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("OK");
  });

  it("preserves Error.prepareStackTrace identity in auditMode and outside scopes, and avoids double-wrapping on save/restore", () => {
    const formatter = () => "custom";
    const prev = Error.prepareStackTrace;
    try {
      withNoEvalSync(
        () => {
          Error.prepareStackTrace = formatter;
          expect(Error.prepareStackTrace).toBe(formatter);
        },
        { auditMode: true, logViolations: false },
      );

      let callCount = 0;
      const countingFormatter = () => {
        callCount += 1;
        return "counted";
      };
      withNoEvalSync(
        () => {
          Error.prepareStackTrace = countingFormatter;
          const saved = Error.prepareStackTrace;
          Error.prepareStackTrace = saved;
          void new Error("once").stack;
        },
        { prepareStackTrace: "sanitize", logViolations: false },
      );
      expect(callCount).toBe(1);
    } finally {
      Error.prepareStackTrace = prev;
    }
  });

  it("validates allowCallers patterns and supports frozen global RegExp patterns", () => {
    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: "" }],
        logViolations: false,
      }),
    ).toThrow(/allowCallers/i);

    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: /(?:)/ }],
        logViolations: false,
      }),
    ).toThrow(/allowCallers/i);

    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: 123 as unknown as string }],
        logViolations: false,
      }),
    ).toThrow(/allowCallers/i);

    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [
          {
            pattern: "allowlisted-caller.ts",
            match: "invalid" as unknown as "caller",
          },
        ],
        logViolations: false,
      }),
    ).toThrow(/allowCallers/i);

    const frozenPattern = Object.freeze(/allowlisted-caller\.ts/g);
    withNoEvalSync(
      () => {
        expect(compileWithFunction("20 + 22")).toBe(42);
        expect(compileWithFunction("10 + 5")).toBe(15);
      },
      {
        allowCallers: [{ pattern: frozenPattern }],
        logViolations: false,
      },
    );
    expect(frozenPattern.lastIndex).toBe(0);
  });

  it("ignores inherited Object.prototype.value when reading CallSite accessor descriptors", () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const origValue = objProto.value;
    const prev = Error.prepareStackTrace;
    let observed: unknown = "unset";
    const accessorSite = Object.create(
      Object.defineProperty({}, "getFileName", {
        get() {
          return () => "getter-value";
        },
        configurable: true,
      }),
    );

    try {
      objProto.value = () => "polluted";
      withNoEvalSync(
        () => {
          Error.prepareStackTrace = (_err, sites) => {
            observed = sites[0]?.getFileName?.();
            return "ok";
          };
          Error.prepareStackTrace?.(new Error("probe"), [
            accessorSite,
          ] as unknown as NodeJS.CallSite[]);
        },
        { prepareStackTrace: "sanitize", logViolations: false },
      );
    } finally {
      if (origValue === undefined) {
        delete objProto.value;
      } else {
        objProto.value = origValue;
      }
      Error.prepareStackTrace = prev;
    }
    expect(observed).toBeUndefined();
  });

  it("freezes stored violations and evicts empty probes before dropping real violations", () => {
    const box = NoEvalBox.getInstance({ logViolations: false });
    const handle = box.activate({ logViolations: false });
    try {
      handle.run(() => {
        for (let i = 0; i < 1005; i += 1) {
          expect(() => new Function("")).toThrow(NoEvalViolationError);
        }
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      });
      const stored = box.getViolations();
      expect(stored.length).toBe(1000);
      expect(Object.isFrozen(stored[0])).toBe(true);
      expect(stored.some((v) => v.emptyProbe !== true)).toBe(true);
    } finally {
      handle.deactivate();
    }
  });

  it("blocks Annex B __defineGetter__ and __defineSetter__ on protected globals and validates callable before key coercion", async () => {
    const proto = Object.prototype as unknown as {
      __defineGetter__(prop: PropertyKey, fn: () => unknown): void;
      __defineSetter__(prop: PropertyKey, fn: (v: unknown) => void): void;
    };

    await withNoEval(
      () => {
        expect(() => {
          proto.__defineGetter__.call(globalThis, "eval", () => () => 1);
        }).toThrow(NoEvalViolationError);
        expect(() => {
          proto.__defineSetter__.call(globalThis, "Function", () => {});
        }).toThrow(NoEvalViolationError);

        let coerced = false;
        const statefulKey = {
          toString() {
            coerced = true;
            return "eval";
          },
        };
        expect(() => {
          proto.__defineGetter__.call(
            {},
            statefulKey as unknown as string,
            "not-a-fn" as unknown as () => unknown,
          );
        }).toThrow(TypeError);
        expect(coerced).toBe(false);
      },
      { logViolations: false },
    );
  });

  it("reparents NoEvalViolationError to the wrapped Error proxy while active and restores it afterwards", () => {
    const origProto = Object.getPrototypeOf(NoEvalViolationError);
    withNoEvalSync(
      () => {
        expect(Object.getPrototypeOf(NoEvalViolationError)).toBe(
          globalThis.Error,
        );
      },
      { prepareStackTrace: "sanitize", logViolations: false },
    );
    expect(Object.getPrototypeOf(NoEvalViolationError)).toBe(origProto);
  });
});
