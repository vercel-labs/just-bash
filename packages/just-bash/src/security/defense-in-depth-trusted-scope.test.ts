import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { defineCommand } from "../custom-commands.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "./defense-in-depth-box.js";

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
});
