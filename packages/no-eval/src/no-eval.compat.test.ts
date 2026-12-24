import { execFileSync, spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatNoEvalViolationLog,
  type NoEvalViolation,
  NoEvalViolationError,
  withNoEvalSync,
} from "./index.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distIndexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

describe("no-eval compatibility and config validation", () => {
  it("re-parents NoEvalViolationError to the Error proxy and preserves ES5 Error subclassing alongside Error.prototype.constructor guards", () => {
    withNoEvalSync(
      () => {
        expect(Error.prototype.constructor).toBe(Error);
        expect(Object.getPrototypeOf(NoEvalViolationError)).toBe(Error);

        function LegacyError(this: Error, message: string): void {
          this.message = message;
        }
        LegacyError.prototype = Object.create(Error.prototype);
        LegacyError.prototype.constructor = LegacyError;
        expect(LegacyError.prototype.constructor).toBe(LegacyError);

        expect(() => {
          (Error.prototype as { constructor: unknown }).constructor =
            LegacyError;
        }).toThrow(NoEvalViolationError);
        expect(() => {
          Object.defineProperty(Error.prototype, "constructor", {
            value: LegacyError,
          });
        }).toThrow(NoEvalViolationError);
        expect(() => {
          delete (
            new Error("x").constructor as unknown as Record<string, unknown>
          ).prepareStackTrace;
        }).toThrow(NoEvalViolationError);
      },
      { logViolations: false },
    );
  });

  it("isolates async logger and onViolation rejections without crashing the process", () => {
    const script = `
      import { installNoEval, withNoEvalSync } from ${JSON.stringify(distIndexUrl)};
      withNoEvalSync(() => {
        try { new Function("return 1")(); } catch {}
      }, {
        logViolations: false,
        async onViolation() { throw new Error("scoped-onViolation-offline"); },
      });
      installNoEval({
        auditMode: true,
        async logger() { throw new Error("perm-logger-offline"); },
        async onViolation() { throw new Error("perm-onViolation-offline"); },
      });
      new Function("return 1")();
      await new Promise((r) => setTimeout(r, 20));
      console.log("NO_CRASH_OK");
    `;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("NO_CRASH_OK");
    expect(res.stderr).toContain("[NO_EVAL_VIOLATION]");

    // Even when Promise.prototype.then is mutated to throw, rejected async
    // logger / onViolation callbacks stay isolated and fall back cleanly.
    const poisonedThenScript = `
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({
        auditMode: true,
        async logger() { throw new Error("poisoned-then-logger-offline"); },
        async onViolation() { throw new Error("poisoned-then-onViolation-offline"); },
      });
      const origThen = Promise.prototype.then;
      Promise.prototype.then = function poisonedThen() {
        throw new Error("Promise.prototype.then hijacked");
      };
      try {
        new Function("return 1")();
      } finally {
        Promise.prototype.then = origThen;
      }
      await new Promise((r) => setTimeout(r, 20));
      console.log("POISONED_THEN_NO_CRASH_OK");
    `;
    const poisonedRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", poisonedThenScript],
      { encoding: "utf8" },
    );
    expect(poisonedRes.status, poisonedRes.stderr).toBe(0);
    expect(poisonedRes.stdout.trim()).toBe("POISONED_THEN_NO_CRASH_OK");
    expect(poisonedRes.stderr).toContain("[NO_EVAL_VIOLATION]");
  });

  it("preserves ordinary subclass checks in NoEvalViolationError[Symbol.hasInstance] and guards out-of-range timestamps", () => {
    class ChildViolationError extends NoEvalViolationError {}
    const violation: NoEvalViolation = {
      type: "eval",
      timestamp: 8640000000000001,
      path: "eval",
      message: "blocked",
    };
    const base = new NoEvalViolationError("blocked", violation);
    const child = new ChildViolationError("child", violation);

    expect(base instanceof NoEvalViolationError).toBe(true);
    expect(child instanceof NoEvalViolationError).toBe(true);
    expect(child instanceof ChildViolationError).toBe(true);
    expect(base instanceof ChildViolationError).toBe(false);

    const formatted = formatNoEvalViolationLog(violation, "audit");
    expect(formatted).toContain("[NO_EVAL_VIOLATION]");
  });

  it("validates prepareStackTrace and allowCallers config, clones frozen /g RegExps, and ignores types order in policy fingerprints", () => {
    expect(() =>
      withNoEvalSync(() => {}, {
        prepareStackTrace: "sanitise" as "sanitize",
        logViolations: false,
      }),
    ).toThrow(/prepareStackTrace/i);
    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: "" }],
        logViolations: false,
      }),
    ).toThrow(/allowCallers/);
    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: /(?:)/ }],
        logViolations: false,
      }),
    ).toThrow(/empty/i);
    expect(() =>
      withNoEvalSync(() => {}, {
        allowCallers: [{ pattern: "foo", match: "invalid" as "caller" }],
        logViolations: false,
      }),
    ).toThrow(/match/);

    const frozenRegex = Object.freeze(/no-eval\.compat\.test\.ts/g);
    withNoEvalSync(
      () => {
        expect(new Function("return 42")()).toBe(42);
      },
      {
        allowCallers: [{ pattern: frozenRegex }],
        logViolations: false,
      },
    );

    const reorderedScript = `
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      Object.defineProperty(Array.prototype, "sort", {
        value() { throw new Error("Array.prototype.sort must not be called"); },
        configurable: true,
        writable: true,
      });
      installNoEval({
        allowCallers: [{ pattern: "node_modules/ajv/", types: ["eval", "function_constructor"] }],
      });
      const second = installNoEval({
        allowCallers: [{ pattern: "node_modules/ajv/", types: ["function_constructor", "eval"] }],
      });
      if (!second.isLocked()) throw new Error("expected locked handle");
      console.log("OK");
    `;
    const out = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", reorderedScript],
      { encoding: "utf8" },
    );
    expect(out.trim()).toBe("OK");
  });
});
