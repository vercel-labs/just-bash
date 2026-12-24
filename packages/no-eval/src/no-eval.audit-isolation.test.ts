import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NoEvalBox,
  type NoEvalViolation,
  NoEvalViolationError,
  withNoEval,
} from "./index.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

describe("no-eval audit and descriptor tamper isolation", () => {
  it("blocks Error.prepareStackTrace deletion inside nested audit block scope and attributes to outer sanitize scope", async () => {
    const outerViolations: NoEvalViolation[] = [];
    const innerViolations: NoEvalViolation[] = [];

    await withNoEval(
      async () => {
        await withNoEval(
          async () => {
            expect(() => {
              delete (Error as { prepareStackTrace?: unknown })
                .prepareStackTrace;
            }).toThrow(NoEvalViolationError);

            expect(() => {
              Object.defineProperty(Error, "prepareStackTrace", {
                value: undefined,
                configurable: true,
                writable: true,
              });
            }).toThrow(NoEvalViolationError);
          },
          {
            auditMode: true,
            prepareStackTrace: "block",
            logViolations: false,
            onViolation: (v) => innerViolations.push(v),
          },
        );
      },
      {
        auditMode: false,
        prepareStackTrace: "sanitize",
        logViolations: false,
        onViolation: (v) => outerViolations.push(v),
      },
    );

    expect(outerViolations).toHaveLength(2);
    expect(innerViolations).toHaveLength(0);
  });

  it("keeps Function.prototype.constructor guarded for enforcing scopes when a concurrent audit scope assigns it", async () => {
    const originalCtor = Function.prototype.constructor;
    const customCtor = function customAuditCtor(): void {};
    let releaseEnforcing!: () => void;
    const enforcingDone = new Promise<void>((resolve) => {
      releaseEnforcing = resolve;
    });
    let enforcingReady!: () => void;
    const waitEnforcingReady = new Promise<void>((resolve) => {
      enforcingReady = resolve;
    });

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

      const auditViolations: NoEvalViolation[] = [];
      let observedInAudit: unknown;
      await withNoEval(
        async () => {
          (Function.prototype as { constructor: unknown }).constructor =
            customCtor;
          observedInAudit = Function.prototype.constructor;
        },
        {
          auditMode: true,
          logViolations: false,
          onViolation: (v) => auditViolations.push(v),
        },
      );

      releaseEnforcing();
      await enforcingTask;

      expect(observedInAudit).toBe(customCtor);
      expect(auditViolations.some((v) => v.type === "tamper_attempt")).toBe(
        true,
      );
      // Observational audit mode persists unblocked assignments on restore.
      expect(Function.prototype.constructor).toBe(customCtor);
    } finally {
      releaseEnforcing();
      await enforcingTask.catch(() => {});
      (Function.prototype as { constructor: unknown }).constructor =
        originalCtor;
    }
  });

  it("fails closed when a nested enforcing scope activates after an outer audit scope mutates Error.prepareStackTrace or globalThis.eval", async () => {
    const originalPrepareDesc = Object.getOwnPropertyDescriptor(
      Error,
      "prepareStackTrace",
    );
    const originalEvalDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "eval",
    );

    try {
      await withNoEval(
        async () => {
          delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
          await expect(
            withNoEval(async () => "should-not-run", {
              auditMode: false,
              prepareStackTrace: "sanitize",
              logViolations: false,
            }),
          ).rejects.toThrow(/no-eval:/);
          expect(NoEvalBox.hasActiveEnforcingScopes()).toBe(false);
        },
        {
          auditMode: true,
          prepareStackTrace: "sanitize",
          logViolations: false,
        },
      );

      await withNoEval(
        async () => {
          Object.defineProperty(globalThis, "eval", {
            value: originalEvalDesc?.value,
            configurable: true,
            writable: true,
          });
          await expect(
            withNoEval(async () => "should-not-run", {
              auditMode: false,
              logViolations: false,
            }),
          ).rejects.toThrow(/no-eval:/);
          expect(NoEvalBox.hasActiveEnforcingScopes()).toBe(false);
        },
        {
          auditMode: true,
          logViolations: false,
        },
      );
    } finally {
      if (originalPrepareDesc) {
        Object.defineProperty(Error, "prepareStackTrace", originalPrepareDesc);
      } else {
        delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
      }
      if (originalEvalDesc) {
        Object.defineProperty(globalThis, "eval", originalEvalDesc);
      }
    }
  });

  it("does not throw on nested scopes when Error.prepareStackTrace was already non-configurable before activation", () => {
    const script = [
      'import { NoEvalBox, withNoEval } from "./dist/index.js";',
      'Object.defineProperty(Error, "prepareStackTrace", { value: undefined, configurable: false, writable: true });',
      "const result = await withNoEval(",
      "  async () => withNoEval(async () => {",
      "    const failures = NoEvalBox.getInstance().getPatchFailures();",
      '    return failures.includes("Error.prepareStackTrace");',
      '  }, { prepareStackTrace: "sanitize", logViolations: false }),',
      '  { prepareStackTrace: "sanitize", logViolations: false },',
      ");",
      'if (result !== true) throw new Error("expected patchFailures to record Error.prepareStackTrace");',
      'console.log("OK");',
    ].join("\n");

    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: packageRoot, encoding: "utf8" },
    );
    expect(output.trim()).toBe("OK");
  });
});
