import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "../defense-in-depth-box.js";
import type { SecurityViolation } from "../types.js";

const describeDefense =
  typeof nodeModule.registerHooks === "function" ? describe : describe.skip;

describeDefense("Defense-in-depth bypass hypotheses", () => {
  beforeEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  afterEach(() => {
    DefenseInDepthBox.resetInstance();
  });

  it("H1: handles a process.binding reference captured before activation", async () => {
    const capturedBinding = (
      process as unknown as { binding: (name: string) => unknown }
    ).binding;
    const violations: SecurityViolation[] = [];

    const box = DefenseInDepthBox.getInstance({
      enabled: true,
      onViolation: (v) => violations.push(v),
    });
    const handle = box.activate();

    let directError: Error | undefined;
    let bypassError: Error | undefined;
    let bypassType: string | undefined;

    await handle.run(async () => {
      try {
        (process as unknown as { binding: (name: string) => unknown }).binding(
          "fs",
        );
      } catch (e) {
        directError = e as Error;
      }

      try {
        bypassType = typeof capturedBinding("fs");
      } catch (e) {
        bypassError = e as Error;
      }
    });

    handle.deactivate();

    expect(directError).toBeInstanceOf(SecurityViolationError);
    // Intrinsic locks intentionally survive earlier activations, so a cached
    // reference may already be the guarded wrapper when the full suite runs.
    // In a fresh process, JavaScript cannot revoke a raw native function that
    // trusted host code captured before the first activation. In either case,
    // the live process.binding entrypoint must be guarded.
    if (bypassError) {
      expect(bypassError).toBeInstanceOf(SecurityViolationError);
    } else {
      expect(["object", "function"]).toContain(bypassType);
    }
    expect(violations.some((v) => v.type === "process_binding")).toBe(true);
  });

  it("H2: pre-captured process.env object bypasses sandbox-time process.env proxy", async () => {
    const probeKey = "__JB_DEFENSE_ENV_PROBE__";
    const probeValue = `probe-${Date.now()}`;
    process.env[probeKey] = probeValue;
    const capturedEnv = process.env;

    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();

    let directError: Error | undefined;
    let bypassError: Error | undefined;
    let bypassValue: string | undefined;

    await handle.run(async () => {
      try {
        const _blocked = process.env[probeKey];
      } catch (e) {
        directError = e as Error;
      }

      try {
        bypassValue = capturedEnv[probeKey];
      } catch (e) {
        bypassError = e as Error;
      }
    });

    handle.deactivate();
    delete process.env[probeKey];

    expect(directError).toBeInstanceOf(SecurityViolationError);
    expect(bypassError).toBeUndefined();
    expect(bypassValue).toBe(probeValue);
  });

  it("H3: Object.defineProperty cannot shadow blocked process.binding inside sandbox context", async () => {
    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();

    let bypassError: Error | undefined;
    let shadowResult: string | undefined;

    await handle.run(async () => {
      try {
        Object.defineProperty(process, "binding", {
          value: () => "shadow-binding-ok",
          writable: true,
          configurable: true,
        });

        shadowResult = (
          process as unknown as { binding: (name: string) => string }
        ).binding("fs");
      } catch (e) {
        bypassError = e as Error;
      }
    });

    handle.deactivate();

    expect(bypassError).toBeInstanceOf(SecurityViolationError);
    expect(shadowResult).toBeUndefined();
  });

  it("H4: main-thread defense leaves process.stdout writable/usable in sandbox context", async () => {
    const originalWrite = process.stdout.write;
    let captured = "";

    Object.defineProperty(process.stdout, "write", {
      value: (chunk: unknown) => {
        captured += String(chunk);
        return true;
      },
      writable: true,
      configurable: true,
    });

    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();

    let writeError: Error | undefined;

    await handle.run(async () => {
      try {
        process.stdout.write("__JB_DIRECT_STDOUT_BYPASS__\n");
      } catch (e) {
        writeError = e as Error;
      }
    });

    handle.deactivate();
    Object.defineProperty(process.stdout, "write", {
      value: originalWrite,
      writable: true,
      configurable: true,
    });

    expect(writeError).toBeUndefined();
    expect(captured).toBe("__JB_DIRECT_STDOUT_BYPASS__\n");
  });

  it("H5: process.cwd() is blocked in sandbox context (info disclosure)", async () => {
    const box = DefenseInDepthBox.getInstance(true);
    const handle = box.activate();

    let readError: Error | undefined;

    await handle.run(async () => {
      try {
        process.cwd();
      } catch (e) {
        readError = e as Error;
      }
    });

    handle.deactivate();

    expect(readError).toBeInstanceOf(SecurityViolationError);
    expect(readError?.message).toContain("process.cwd");
  });
});

import * as nodeModule from "node:module";
