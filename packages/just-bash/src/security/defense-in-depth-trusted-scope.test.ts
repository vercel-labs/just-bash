import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { defineCommand } from "../custom-commands.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "./defense-in-depth-box.js";

const tsxLoaderUrl = import.meta.resolve("tsx");
const sourceIndexUrl = new URL("../index.ts", import.meta.url).href;
const bundleIndexUrl = new URL("../../dist/bundle/index.js", import.meta.url);

describe("DefenseInDepthBox trusted scope isolation", () => {
  afterEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  it("keeps sibling untrusted Promise.then callbacks blocked while runTrustedAsync is suspended", async () => {
    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();
    let releaseTrusted: (() => void) | undefined;
    let trustedStartedResolve: (() => void) | undefined;
    const trustedStarted = new Promise<void>((resolve) => {
      trustedStartedResolve = resolve;
    });

    let trustedFetchStatus = 0;
    let siblingFetchBlocked = false;
    let siblingFunctionBlocked = false;

    try {
      await handle.run(async () => {
        const trustedOp = DefenseInDepthBox.runTrustedAsync(async () => {
          trustedStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseTrusted = resolve;
          });
          const res = await globalThis.fetch("data:text/plain,trusted-ok");
          return res.status;
        });

        await trustedStarted;

        // Sibling Promise.then callback on the same executionId must stay
        // untrusted even while runTrustedAsync is awaiting an async operation.
        await Promise.resolve().then(async () => {
          try {
            await globalThis.fetch("data:text/plain,untrusted");
          } catch (err) {
            if (err instanceof SecurityViolationError) {
              siblingFetchBlocked = true;
            }
          }
          try {
            new Function("return 1")();
          } catch (err) {
            if (err instanceof SecurityViolationError) {
              siblingFunctionBlocked = true;
            }
          }
        });

        releaseTrusted?.();
        trustedFetchStatus = await trustedOp;
      });
    } finally {
      handle.deactivate();
    }

    expect(trustedFetchStatus).toBe(200);
    expect(siblingFetchBlocked).toBe(true);
    expect(siblingFunctionBlocked).toBe(true);
  });

  it("does not leak trust from an abandoned runTrustedAsync across deactivation", async () => {
    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();
    let siblingBlocked = false;

    try {
      await handle.run(async () => {
        // Abandoned trusted operation that never settles.
        void DefenseInDepthBox.runTrustedAsync(() => new Promise(() => {}));

        // Unrelated untrusted code in the same execution remains blocked.
        try {
          new Function("return 1")();
        } catch (err) {
          if (err instanceof SecurityViolationError) {
            siblingBlocked = true;
          }
        }
      });
    } finally {
      handle.deactivate();
    }

    expect(siblingBlocked).toBe(true);
    expect(box.isActive()).toBe(false);
  });

  it("blocks concurrent untrusted custom commands while a trusted command awaits async work", async () => {
    let releaseTrusted: (() => void) | undefined;
    let trustedEnteredResolve: (() => void) | undefined;
    const trustedEntered = new Promise<void>((resolve) => {
      trustedEnteredResolve = resolve;
    });

    let fetchBlocked = false;
    let fnBlocked = false;
    let envBlocked = false;

    const untrustedProbe = defineCommand(
      "untrusted_probe",
      async () => {
        await trustedEntered;
        try {
          await globalThis.fetch("data:text/plain,leak");
        } catch (err) {
          if (err instanceof SecurityViolationError) fetchBlocked = true;
        }
        try {
          new Function("return 1")();
        } catch (err) {
          if (err instanceof SecurityViolationError) fnBlocked = true;
        }
        try {
          void process.env.PATH;
        } catch (err) {
          if (err instanceof SecurityViolationError) envBlocked = true;
        }
        releaseTrusted?.();
        return { stdout: "probed\n", stderr: "", exitCode: 0 };
      },
      { trusted: false },
    );

    const slowTrusted = defineCommand(
      "slow_trusted",
      async (_args, ctx) => {
        const suspended = (async () => {
          trustedEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseTrusted = resolve;
          });
          const res = await globalThis.fetch("data:text/plain,ok");
          return res.status;
        })();

        // Run an untrusted custom command concurrently on the same executionId
        // while trusted async work is suspended.
        const [status, probeResult] = await Promise.all([
          suspended,
          ctx.exec ? ctx.exec("untrusted_probe", { cwd: ctx.cwd }) : undefined,
        ]);
        return {
          stdout: `status:${status}:${probeResult?.stdout.trim()}\n`,
          stderr: probeResult?.stderr ?? "",
          exitCode: probeResult?.exitCode ?? 0,
        };
      },
      { trusted: true },
    );

    const bash = new Bash({
      defenseInDepth: true,
      customCommands: [slowTrusted, untrustedProbe],
    });

    const result = await bash.exec("slow_trusted");
    // Strict defense-in-depth latches the caught SecurityViolationError from
    // untrusted_probe and fails the command closed while slow_trusted's own
    // trusted fetch still succeeded.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("status:200:");
    expect(fetchBlocked).toBe(true);
    expect(fnBlocked).toBe(true);
    expect(envBlocked).toBe(true);
  });

  it("loads lazy-loaded built-in commands through real Node ESM import hooks while blocking untrusted dynamic imports", () => {
    const script = (entryUrl: string) => `
      import assert from "node:assert/strict";
      import * as nodeModule from "node:module";
      import { Bash, defineCommand, SecurityViolationError } from ${JSON.stringify(entryUrl)};

      const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
      let releaseTrusted;
      let trustedEnteredResolve;
      const trustedEntered = new Promise((resolve) => {
        trustedEnteredResolve = resolve;
      });
      let fetchBlocked = false;
      let fnBlocked = false;
      let importBlocked = false;

      const untrustedImportProbe = defineCommand(
        "untrusted_import_probe",
        async () => {
          await trustedEntered;
          try {
            await globalThis.fetch("data:text/plain,leak");
          } catch (err) {
            if (err instanceof SecurityViolationError) {
              fetchBlocked = true;
            }
          }
          try {
            new Function("return 1")();
          } catch (err) {
            if (err instanceof SecurityViolationError) {
              fnBlocked = true;
            }
          }
          if (hasRegisterHooks) {
            try {
              await import("node:os");
            } catch (err) {
              if (err instanceof SecurityViolationError) {
                importBlocked = true;
              }
            }
          }
          releaseTrusted?.();
          return { stdout: "done\\n", stderr: "", exitCode: 0 };
        },
        { trusted: false },
      );

      const slowTrusted = defineCommand(
        "slow_trusted",
        async (_args, ctx) => {
          const suspended = (async () => {
            trustedEnteredResolve?.();
            await new Promise((resolve) => {
              releaseTrusted = resolve;
            });
            return "ok";
          })();
          const [, childResult] = await Promise.all([
            suspended,
            ctx.exec("untrusted_import_probe", { cwd: ctx.cwd }),
          ]);
          return {
            stdout: "trusted-done\\n",
            stderr: childResult.stderr,
            exitCode: childResult.exitCode,
          };
        },
        { trusted: true },
      );

      const bash = new Bash({
        defenseInDepth: true,
        customCommands: [slowTrusted, untrustedImportProbe],
      });

      // Exercise lazy-loaded built-in commands through Node's real ESM loader hooks.
      const lazyResult = await bash.exec(
        ${JSON.stringify('printf "%s\\n" \'{"a":1}\' | jq -r .a && printf "foo\\n" | sed "s/foo/bar/"')},
      );
      assert.equal(lazyResult.exitCode, 0, lazyResult.stderr);
      assert.equal(lazyResult.stdout, "1\\nbar\\n");

      // Concurrent untrusted globals (and dynamic import("node:os") on Node >= 22.15 with
      // module.registerHooks) must stay blocked while trusted work is suspended.
      const probeResult = await bash.exec("slow_trusted");
      assert.equal(probeResult.exitCode, 1);
      assert.equal(fetchBlocked, true);
      assert.equal(fnBlocked, true);
      if (hasRegisterHooks) {
        assert.equal(importBlocked, true);
      }

      console.log("node-esm-ok");
    `;

    // Always exercise real Node ESM dynamic imports from source via tsx.
    const sourceOut = execFileSync(
      process.execPath,
      [
        "--import",
        tsxLoaderUrl,
        "--input-type=module",
        "--eval",
        script(sourceIndexUrl),
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(sourceOut).toBe("node-esm-ok\n");

    // When built, also verify pure plain Node (no loader flags) against the ESM bundle.
    if (existsSync(fileURLToPath(bundleIndexUrl))) {
      const bundleOut = execFileSync(
        process.execPath,
        ["--input-type=module", "--eval", script(bundleIndexUrl.href)],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(bundleOut).toBe("node-esm-ok\n");
    }
  });
});
