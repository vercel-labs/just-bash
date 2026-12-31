import { execFileSync, spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatNoEvalViolationLog,
  type NoEvalViolation,
  NoEvalViolationError,
} from "./index.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distIndexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

describe("no-eval compatibility and config validation", () => {
  it("isolates async logger and onViolation rejections even when Promise.prototype.then is mutated", () => {
    const script = `
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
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

  it("preserves ordinary subclass checks and rejects forged NoEvalViolationError brands, and clamps out-of-range timestamps", () => {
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

    const brandSym = Symbol.for("no-eval.NoEvalViolationError");
    expect({ [brandSym]: false } instanceof NoEvalViolationError).toBe(false);
    expect(
      { [brandSym]: true, violation: "fake" } instanceof NoEvalViolationError,
    ).toBe(false);
    expect(
      { [brandSym]: true, violation: { type: "eval" } } instanceof
        NoEvalViolationError,
    ).toBe(false);

    const formatted = formatNoEvalViolationLog(violation, "audit");
    expect(formatted).toContain("[NO_EVAL_VIOLATION]");
  });

  it("validates prepareStackTrace and allowCallers config, clones frozen /g RegExps, and ignores types order in policy fingerprints", () => {
    const validationScript = `
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      const cases = [
        [{ prepareStackTrace: "sanitise" }, /prepareStackTrace/i],
        [{ allowCallers: [{ pattern: "" }] }, /allowCallers/],
        [{ allowCallers: [{ pattern: /(?:)/ }] }, /empty/i],
        [{ allowCallers: [{ pattern: "foo", match: "invalid" }] }, /match/],
        [{ allowCallers: [{ pattern: "foo", types: [] }] }, /types/],
      ];
      for (const [opts, pattern] of cases) {
        let caught;
        try { installNoEval(opts); } catch (e) { caught = e; }
        if (!(caught instanceof Error) || !pattern.test(caught.message)) {
          throw new Error("Expected error matching " + pattern + ", got: " + String(caught));
        }
      }

      // Frozen /g RegExp must work across repeated invocations without lastIndex drift
      const frozenRegex = Object.freeze(/\\[eval1\\]/g);
      installNoEval({
        allowCallers: [{ pattern: frozenRegex }],
        logViolations: false,
      });
      if (new Function("return 42")() !== 42) throw new Error("1st frozen /g failed");
      if (new Function("return 43")() !== 43) throw new Error("2nd frozen /g failed");
      console.log("VALIDATION_AND_FROZEN_REGEX_OK");
    `;
    const valRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", validationScript],
      { encoding: "utf8" },
    );
    expect(valRes.status, valRes.stderr).toBe(0);
    expect(valRes.stdout.trim()).toBe("VALIDATION_AND_FROZEN_REGEX_OK");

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

  it("evicts emptyProbe entries before real violations, freezes recorded violations, and ignores inherited Object.prototype.value in CallSite", () => {
    const script = `
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      const handle = installNoEval({
        prepareStackTrace: "sanitize",
        protoPollution: "allow",
        logViolations: false,
      });
      for (let i = 0; i < 1005; i++) {
        try { new Function(""); } catch {}
      }
      try { new Function("return 1"); } catch {}
      const recorded = handle.getViolations();
      if (recorded.length !== 1000) throw new Error("Expected 1000 violations, got " + recorded.length);
      const last = recorded[recorded.length - 1];
      if (last.emptyProbe !== undefined) throw new Error("Expected real violation to evict emptyProbe");
      if (!Object.isFrozen(last)) throw new Error("Expected recorded violation to be frozen");

      let capturedFile;
      Error.prepareStackTrace = (_err, sites) => sites[0].getFileName();
      Object.prototype.value = () => "polluted";
      try {
        capturedFile = new Error("stack-check").stack;
      } finally {
        delete Object.prototype.value;
      }
      if (capturedFile === "polluted") throw new Error("CallSite leaked Object.prototype.value");
      console.log("VIOLATION_STORE_AND_CALLSITE_OK");
    `;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("VIOLATION_STORE_AND_CALLSITE_OK");
  });

  it("rejects non-boolean security options and captures intrinsic CallSite methods even when Error.stackTraceLimit is 0 at import", () => {
    const script = `
      Error.stackTraceLimit = 0;
      const { installNoEval } = await import(${JSON.stringify(distIndexUrl)});
      if (Error.stackTraceLimit !== 0) {
        throw new Error("Expected Error.stackTraceLimit to be restored to 0 after import");
      }
      for (const bad of [
        { auditMode: "false" },
        { allowOptOut: "true" },
        { logViolations: 0 },
        { blockStringTimers: "yes" },
      ]) {
        let threw = false;
        try { installNoEval(bad); } catch (e) { threw = /must be a boolean/.test(String(e)); }
        if (!threw) throw new Error("Expected boolean validation error for " + JSON.stringify(bad));
      }
      // Verify allowCallers still works when imported with Error.stackTraceLimit === 0
      installNoEval({
        allowOptOut: false,
        logViolations: false,
        allowCallers: [{ pattern: "[eval1]", types: ["function_constructor"] }],
      });
      const val = new Function("return 42")();
      if (val !== 42) throw new Error("Expected allowCallers to work after zero-limit import");
      console.log("BOOL_AND_ZERO_LIMIT_IMPORT_OK");
    `;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("BOOL_AND_ZERO_LIMIT_IMPORT_OK");
  });

  it("preserves direct lexical eval when eval is excluded and preserves outer allowEval permissions across nested opt-outs", () => {
    const excludeEvalScript = `
      import { installNoEval, isNoEvalLocked, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const origEval = globalThis.eval;
      const handle = installNoEval({
        excludeViolationTypes: ["eval"],
        logViolations: false,
      });
      if (!handle.isLocked() || !isNoEvalLocked()) {
        throw new Error("Expected realm to be locked when eval is explicitly excluded");
      }
      if (globalThis.eval !== origEval) {
        throw new Error("Expected globalThis.eval to remain unproxied when eval is excluded");
      }
      const localSecret = 42;
      // Direct lexical eval MUST retain local-scope access
      if (eval("localSecret") !== 42) {
        throw new Error("Direct lexical eval lost local scope!");
      }
      // Function constructor must still be blocked
      let fnErr;
      try { new Function("return 1")(); } catch (e) { fnErr = e; }
      if (!(fnErr instanceof NoEvalViolationError)) {
        throw new Error("Expected Function constructor to remain blocked");
      }
      console.log("EXCLUDE_EVAL_DIRECT_OK");
    `;
    const excludeRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", excludeEvalScript],
      { encoding: "utf8" },
    );
    expect(excludeRes.status, excludeRes.stderr).toBe(0);
    expect(excludeRes.stdout.trim()).toBe("EXCLUDE_EVAL_DIRECT_OK");

    const nestedOptOutScript = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const handle = installNoEval({ logViolations: false });
      const res = handle.allowEval(() => {
        // Inner narrower opt-out must NOT revoke outer eval permission
        return handle.allowEval(() => {
          return (0, eval)("20 + 22") + new Function("return 0")();
        }, { types: ["function_constructor"] });
      }, { types: ["eval"] });
      if (res !== 42) throw new Error("Expected 42 from nested allowEval, got " + res);
      let afterErr;
      try { (0, eval)("1+1"); } catch (e) { afterErr = e; }
      if (!(afterErr instanceof NoEvalViolationError)) {
        throw new Error("Expected eval blocked after nested allowEval exit");
      }
      console.log("NESTED_ALLOW_EVAL_OK");
    `;
    const nestedRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", nestedOptOutScript],
      { encoding: "utf8" },
    );
    expect(nestedRes.status, nestedRes.stderr).toBe(0);
    expect(nestedRes.stdout.trim()).toBe("NESTED_ALLOW_EVAL_OK");
  });
});
