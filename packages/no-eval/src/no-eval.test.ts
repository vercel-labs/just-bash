import { afterEach, describe, expect, it } from "vitest";
import {
  attemptTamperFunction,
  callIndirectEval,
  compileWithFunction,
  compileWithReflectConstruct,
  invokeCallback,
} from "./__fixtures__/allowlisted-caller.js";
import * as noEvalModule from "./index.js";
import {
  formatNoEvalViolationLog,
  NO_EVAL_LOG_PREFIX,
  NoEvalBox,
  type NoEvalViolation,
  NoEvalViolationError,
  withNoEval,
  withNoEvalSync,
} from "./index.js";

function callEval(code: string): unknown {
  return (Reflect.get(globalThis, "eval") as (src: string) => unknown)(code);
}

describe("no-eval core scoped API", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  it("blocks eval and Function inside withNoEval / withNoEvalSync and restores cleanly afterwards", async () => {
    expect(NoEvalBox.isInProtectedContext()).toBe(false);

    await withNoEval(async () => {
      expect(NoEvalBox.isInProtectedContext()).toBe(true);
      expect(() => callEval("1 + 1")).toThrow(NoEvalViolationError);
      expect(() => new Function("return 1 + 1")()).toThrow(
        NoEvalViolationError,
      );
      expect(() => Function("return 1 + 1")()).toThrow(NoEvalViolationError);
      expect(() => ({}).constructor.constructor("return 1 + 1")()).toThrow(
        NoEvalViolationError,
      );
    });

    expect(NoEvalBox.isInProtectedContext()).toBe(false);
    expect(NoEvalBox.getInstance().isActive()).toBe(false);
    expect(NoEvalBox.getInstance().getPatchFailures()).toEqual([]);

    // Cleanly restored outside scope
    expect(callEval("2 + 3")).toBe(5);
    expect(new Function("return 6 * 7")()).toBe(42);

    // Sync variant
    const syncResult = withNoEvalSync(() => {
      expect(NoEvalBox.isInProtectedContext()).toBe(true);
      expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      return "ok-sync";
    });
    expect(syncResult).toBe("ok-sync");
    expect(NoEvalBox.isInProtectedContext()).toBe(false);
    expect(new Function("return 99")()).toBe(99);
  });

  it("supports reference-counted nested activations and rejects reused deactivated handles", async () => {
    const box = NoEvalBox.getInstance();
    const outer = box.activate();
    const inner = box.activate();

    try {
      expect(box.isActive()).toBe(true);
      outer.run(() => {
        expect(() => callEval("1")).toThrow(NoEvalViolationError);
        inner.run(() => {
          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );
        });
      });

      inner.deactivate();
      expect(box.isActive()).toBe(true);
      expect(() => inner.run(() => 123)).toThrow(/deactivated/);

      outer.run(() => {
        expect(() => callEval("1")).toThrow(NoEvalViolationError);
      });
    } finally {
      inner.deactivate();
      outer.deactivate();
    }

    expect(box.isActive()).toBe(false);
    expect(callEval("10 + 20")).toBe(30);
  });

  it("supports auditMode and onViolation without throwing", async () => {
    const violations: NoEvalViolation[] = [];

    const result = await withNoEval(
      async () => {
        const a = callEval("2 + 2");
        const b = new Function("return 3 * 3")();
        const c = (async () => {}).constructor("return 4")();
        return [a, b, await c];
      },
      {
        auditMode: true,
        onViolation: (v) => violations.push(v),
      },
    );

    expect(result).toEqual([4, 9, 4]);
    expect(violations.map((v) => v.type)).toEqual([
      "eval",
      "function_constructor",
      "async_function_constructor",
    ]);
    for (const v of violations) {
      expect(typeof v.timestamp).toBe("number");
      expect(v.executionId).toBeTruthy();
      expect(v.stack).toBeTruthy();
    }
  });

  it("emits structured [NO_EVAL_VIOLATION] JSON logs by default, supports custom logger & logViolations: false, and handles empty probes", async () => {
    const customLines: string[] = [];
    const customViolations: NoEvalViolation[] = [];

    // 1. Custom logger receives grep-friendly `[NO_EVAL_VIOLATION] {...}` JSON with caller & mode
    await withNoEval(
      () => {
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      },
      {
        logger: (line, v) => {
          customLines.push(line);
          customViolations.push(v);
        },
      },
    );

    expect(customLines).toHaveLength(1);
    const line = customLines[0] ?? "";
    expect(line.startsWith(`${NO_EVAL_LOG_PREFIX} `)).toBe(true);
    const parsed = JSON.parse(line.slice(NO_EVAL_LOG_PREFIX.length + 1)) as {
      event: string;
      mode: string;
      type: string;
      path: string;
      caller?: string;
      message: string;
      timestamp: string;
      stack?: string;
      emptyProbe?: boolean;
    };
    expect(parsed.event).toBe("no_eval_violation");
    expect(parsed.mode).toBe("block");
    expect(parsed.type).toBe("function_constructor");
    expect(parsed.path).toBe("globalThis.Function");
    expect(parsed.caller).toContain("no-eval.test.ts");
    expect(parsed.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.emptyProbe).toBeUndefined();
    expect(typeof parsed.stack).toBe("string");
    expect(formatNoEvalViolationLog(customViolations[0], "block")).toBe(line);

    // 2. Empty capability probes (`Function()`, `new Function("")`) still throw and record
    //    `emptyProbe: true` in onViolation, but do NOT emit alert logs by default.
    const probeLogs: string[] = [];
    const probeViolations: NoEvalViolation[] = [];
    await withNoEval(
      () => {
        expect(() => Function()).toThrow(NoEvalViolationError);
        expect(() => new Function("")).toThrow(NoEvalViolationError);
        expect(() => new Function("   ")).toThrow(NoEvalViolationError);
        // Non-empty Function & eval("") ALWAYS log alerts!
        expect(() => new Function("return this")()).toThrow(
          NoEvalViolationError,
        );
        expect(() => callEval("")).toThrow(NoEvalViolationError);
      },
      {
        onViolation: (v) => probeViolations.push(v),
        logger: (l) => probeLogs.push(l),
      },
    );

    expect(probeViolations).toHaveLength(5);
    expect(probeViolations[0]?.emptyProbe).toBe(true);
    expect(probeViolations[1]?.emptyProbe).toBe(true);
    expect(probeViolations[2]?.emptyProbe).toBe(true);
    expect(probeViolations[3]?.emptyProbe).toBeUndefined();
    expect(probeViolations[4]?.emptyProbe).toBeUndefined();
    // Only the 2 non-probe violations emitted alert logs!
    expect(probeLogs).toHaveLength(2);
    expect(probeLogs[0]).toContain('"type":"function_constructor"');
    expect(probeLogs[1]).toContain('"type":"eval"');

    // 3. `logEmptyProbes: true` logs empty probes too
    const withEmptyLogs: string[] = [];
    await withNoEval(
      () => {
        expect(() => new Function("")).toThrow(NoEvalViolationError);
      },
      {
        logEmptyProbes: true,
        logger: (l) => withEmptyLogs.push(l),
      },
    );
    expect(withEmptyLogs).toHaveLength(1);
    expect(withEmptyLogs[0]).toContain('"emptyProbe":true');

    // 4. `logViolations: false` silences logs completely
    const silencedLogs: string[] = [];
    await withNoEval(
      () => {
        expect(() => callEval("1+1")).toThrow(NoEvalViolationError);
      },
      {
        logViolations: false,
        logger: (l) => silencedLogs.push(l),
      },
    );
    expect(silencedLogs).toEqual([]);
  });

  it("respects excludeViolationTypes", async () => {
    await withNoEval(
      () => {
        // eval excluded -> allowed
        expect(callEval("7 + 8")).toBe(15);
        // Function still blocked
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      },
      { excludeViolationTypes: ["eval"] },
    );
  });

  it("supports capability-scoped handle.runTrusted and handle.runTrustedAsync without exporting global runTrusted", async () => {
    expect("runTrusted" in noEvalModule).toBe(false);
    expect("runTrustedAsync" in noEvalModule).toBe(false);
    expect("runTrusted" in NoEvalBox).toBe(false);
    expect("runTrustedAsync" in NoEvalBox).toBe(false);

    const handle = NoEvalBox.getInstance().activate();
    try {
      await handle.run(async () => {
        expect(NoEvalBox.isInProtectedContext()).toBe(true);
        expect(() => callEval("1")).toThrow(NoEvalViolationError);

        const syncVal = handle.runTrusted(() => {
          expect(NoEvalBox.isInProtectedContext()).toBe(false);
          return new Function("return 100")();
        });
        expect(syncVal).toBe(100);

        // Immediately protected again after handle.runTrusted
        expect(NoEvalBox.isInProtectedContext()).toBe(true);
        expect(() => new Function("return 100")()).toThrow(
          NoEvalViolationError,
        );

        const asyncVal = await handle.runTrustedAsync(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          expect(NoEvalBox.isInProtectedContext()).toBe(false);
          return callEval("21 * 2");
        });
        expect(asyncVal).toBe(42);

        // Immediately protected again after handle.runTrustedAsync
        expect(NoEvalBox.isInProtectedContext()).toBe(true);
        expect(() => callEval("21 * 2")).toThrow(NoEvalViolationError);
      });
    } finally {
      handle.deactivate();
    }
  });

  it("isolates concurrent protected, audit, and unprotected async tasks", async () => {
    const auditViolations: NoEvalViolation[] = [];

    const delay = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));

    const [strictResult, auditResult, unprotectedResult] = await Promise.all([
      withNoEval(async () => {
        await delay(10);
        let blocked = false;
        try {
          new Function("return 1")();
        } catch (err) {
          blocked = err instanceof NoEvalViolationError;
        }
        await delay(10);
        return blocked;
      }),
      withNoEval(
        async () => {
          await delay(5);
          const val = new Function("return 77")();
          await delay(15);
          return val;
        },
        { auditMode: true, onViolation: (v) => auditViolations.push(v) },
      ),
      (async () => {
        await delay(8);
        return new Function("return 88")();
      })(),
    ]);

    expect(strictResult).toBe(true);
    expect(auditResult).toBe(77);
    expect(unprotectedResult).toBe(88);
    expect(auditViolations).toHaveLength(1);
    expect(auditViolations[0]?.type).toBe("function_constructor");
  });

  it("blocks string-form setTimeout/setInterval while allowing normal function callbacks", async () => {
    await withNoEval(async () => {
      // Non-function arguments must throw timer_string_eval
      for (const badArg of [
        "1 + 1",
        new String("1 + 1"),
        { toString: () => "1 + 1" },
        { [Symbol.toPrimitive]: () => "1 + 1" },
        123,
      ]) {
        let caughtTimeout: unknown;
        try {
          setTimeout(badArg as unknown as () => void, 0);
        } catch (err) {
          caughtTimeout = err;
        }
        expect(caughtTimeout).toBeInstanceOf(NoEvalViolationError);
        expect((caughtTimeout as NoEvalViolationError).violation.type).toBe(
          "timer_string_eval",
        );

        let caughtInterval: unknown;
        try {
          setInterval(badArg as unknown as () => void, 1000);
        } catch (err) {
          caughtInterval = err;
        }
        expect(caughtInterval).toBeInstanceOf(NoEvalViolationError);
        expect((caughtInterval as NoEvalViolationError).violation.type).toBe(
          "timer_string_eval",
        );
      }

      // Legitimate function callbacks work cleanly with arguments & timer methods
      const received = await new Promise<number>((resolve) => {
        const handle = setTimeout(
          (a: number, b: number) => resolve(a + b),
          5,
          20,
          22,
        );
        expect(typeof handle.unref).toBe("function");
        expect(typeof handle.ref).toBe("function");
      });
      expect(received).toBe(42);

      let ticks = 0;
      await new Promise<void>((resolve) => {
        const interval = setInterval(() => {
          ticks++;
          clearInterval(interval);
          resolve();
        }, 5);
      });
      expect(ticks).toBe(1);
    });
  });

  it("blocks ShadowRealm by default when present and supports blockShadowRealm: false", async () => {
    const g = globalThis as Record<string, unknown>;
    const originalShadowRealm = g.ShadowRealm;
    class MockShadowRealm {
      public evaluate(code: string): string {
        return `evaluated:${code}`;
      }
    }
    g.ShadowRealm = MockShadowRealm;

    try {
      await withNoEval(() => {
        let caught: unknown;
        try {
          const SR = g.ShadowRealm as new () => MockShadowRealm;
          new SR();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(NoEvalViolationError);
        expect((caught as NoEvalViolationError).violation.type).toBe(
          "shadow_realm",
        );
      });

      await withNoEval(
        () => {
          const SR = g.ShadowRealm as new () => MockShadowRealm;
          const realm = new SR();
          expect(realm.evaluate("1+1")).toBe("evaluated:1+1");
        },
        { blockShadowRealm: false },
      );
    } finally {
      if (originalShadowRealm === undefined) {
        delete g.ShadowRealm;
      } else {
        g.ShadowRealm = originalShadowRealm;
      }
    }
  });

  it("leaves WebAssembly enabled by default and blocks it when blockWebAssembly: true", async () => {
    // Minimal valid empty wasm module header
    const minimalWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ]);

    // Default: WebAssembly allowed
    await withNoEval(async () => {
      const mod = await WebAssembly.compile(minimalWasm);
      expect(mod).toBeInstanceOf(WebAssembly.Module);
      const inst = await WebAssembly.instantiate(minimalWasm);
      expect(inst.instance).toBeInstanceOf(WebAssembly.Instance);
    });

    // Opt-in blockWebAssembly: true
    await withNoEval(
      async () => {
        for (const fn of [
          () => WebAssembly.compile(minimalWasm),
          () => WebAssembly.instantiate(minimalWasm),
          () => new WebAssembly.Module(minimalWasm),
        ]) {
          let caught: unknown;
          try {
            await fn();
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(NoEvalViolationError);
          expect((caught as NoEvalViolationError).violation.type).toBe(
            "webassembly",
          );
        }
      },
      { blockWebAssembly: true },
    );
  });

  it("has zero false positives for everyday JavaScript app & framework patterns", async () => {
    await withNoEval(async () => {
      // Proxy & Proxy.revocable
      const target = { count: 1 };
      const p = new Proxy(target, {
        get(t, k) {
          return Reflect.get(t, k);
        },
      });
      expect(p.count).toBe(1);
      const rev = Proxy.revocable({ ok: true }, {});
      expect(rev.proxy.ok).toBe(true);
      rev.revoke();

      // Object.defineProperty, freeze, seal, preventExtensions, setPrototypeOf on user objects
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, "k", { value: 42, configurable: true });
      expect(obj.k).toBe(42);
      const base = { inherited: "yes" };
      Object.setPrototypeOf(obj, base);
      expect(obj.inherited).toBe("yes");
      Object.freeze(obj);
      expect(Object.isFrozen(obj)).toBe(true);

      // globalThis custom app properties allowed
      const g = globalThis as Record<string, unknown>;
      Object.defineProperty(g, "__noEvalTestAppState__", {
        value: "alive",
        configurable: true,
        writable: true,
      });
      expect(g.__noEvalTestAppState__).toBe("alive");
      Reflect.deleteProperty(g, "__noEvalTestAppState__");
      expect(g.__noEvalTestAppState__).toBeUndefined();

      // Classes, inheritance, instanceof Function, Function.prototype methods
      class Base {
        public x = 1;
      }
      class Sub extends Base {
        public y = 2;
      }
      const sub = new Sub();
      expect(sub instanceof Sub).toBe(true);
      expect(sub instanceof Base).toBe(true);

      const fn = (a: number, b: number) => a + b;
      expect(typeof fn).toBe("function");
      expect(fn instanceof Function).toBe(true);
      expect(fn.constructor === Function).toBe(true);
      expect(fn.constructor.name).toBe("Function");
      expect(fn.call(null, 2, 3)).toBe(5);
      expect(fn.apply(null, [3, 4])).toBe(7);
      expect(fn.bind(null, 10)(5)).toBe(15);

      // Legitimate subclass/instance `.constructor` assignment works
      function CustomFn() {}
      (CustomFn as unknown as { constructor: unknown }).constructor = Base;
      expect(
        (CustomFn as unknown as { constructor: unknown }).constructor,
      ).toBe(Base);

      // Errors, stack traces, Error.captureStackTrace, custom Error subclasses
      const err = new Error("hello");
      expect(err instanceof Error).toBe(true);
      expect(typeof err.stack).toBe("string");
      expect(new TypeError("t") instanceof Error).toBe(true);
      class AppError extends Error {}
      const appErr = new AppError("app");
      expect(appErr instanceof Error).toBe(true);
      expect(appErr instanceof AppError).toBe(true);
      const customStackObj: { stack?: string } = {};
      Error.captureStackTrace(customStackObj);
      expect(typeof customStackObj.stack).toBe("string");

      // async/await, generators, async generators, Promises, process.env
      const asyncFn = async (n: number) => n * 2;
      expect(await asyncFn(21)).toBe(42);

      function* gen() {
        yield 1;
        yield 2;
      }
      expect([...gen()]).toEqual([1, 2]);

      async function* asyncGen() {
        yield "a";
        yield "b";
      }
      const collected: string[] = [];
      for await (const item of asyncGen()) {
        collected.push(item);
      }
      expect(collected).toEqual(["a", "b"]);
      expect(typeof process.env).toBe("object");
    });
  });

  it("throws on conflicting singleton NoEvalBox.getInstance config while active", () => {
    const box = NoEvalBox.getInstance({ auditMode: false });
    const handle = box.activate();
    try {
      expect(() => NoEvalBox.getInstance({ auditMode: true })).toThrow(
        /config conflict/i,
      );
      // Matching config succeeds
      expect(NoEvalBox.getInstance({ auditMode: false })).toBe(box);
    } finally {
      handle.deactivate();
    }
    // After deactivation, updating config via getInstance succeeds cleanly
    expect(NoEvalBox.getInstance({ auditMode: true })).toBe(box);
  });

  it("allowCallers (default match: 'caller') permits matching callers while blocking callback trampolines and tamper attempts", async () => {
    const recorded: NoEvalViolation[] = [];

    await withNoEval(
      () => {
        // Direct call from allowlisted-caller.ts succeeds (including Reflect.construct)
        expect(compileWithFunction("20 + 22")).toBe(42);
        expect(compileWithReflectConstruct("6 * 7")).toBe(42);

        // Unlisted caller (this test file) is still blocked
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);

        // Callback trampoline: allowlisted module invokes attacker callback in this file -> BLOCKED!
        let trampolineCaught: unknown;
        try {
          invokeCallback(() => new Function("return 99")());
        } catch (err) {
          trampolineCaught = err;
        }
        expect(trampolineCaught).toBeInstanceOf(NoEvalViolationError);
        expect((trampolineCaught as NoEvalViolationError).violation.type).toBe(
          "function_constructor",
        );

        // tamper_attempt stays blocked by default even from an allowlisted caller
        let tamperCaught: unknown;
        try {
          attemptTamperFunction();
        } catch (err) {
          tamperCaught = err;
        }
        expect(tamperCaught).toBeInstanceOf(NoEvalViolationError);
        expect((tamperCaught as NoEvalViolationError).violation.type).toBe(
          "tamper_attempt",
        );
      },
      {
        onViolation: (v) => recorded.push(v),
        allowCallers: [{ pattern: "__fixtures__\\allowlisted-caller" }],
      },
    );

    // Explicitly allowlisted calls did NOT trigger onViolation; only the 3 blocked ones did
    expect(recorded.map((v) => v.type)).toEqual([
      "function_constructor",
      "function_constructor",
      "tamper_attempt",
    ]);
  });

  it("allowCallers respects types restriction, stateful /g RegExp patterns, and explicit match: 'stack'", async () => {
    const globalRegex = /allowlisted-caller/g;

    await withNoEval(
      () => {
        // Repeated calls with /g RegExp must not fail due to lastIndex statefulness
        expect(compileWithFunction("1 + 1")).toBe(2);
        expect(compileWithFunction("2 + 2")).toBe(4);
        expect(compileWithFunction("3 + 3")).toBe(6);

        // `types: ["function_constructor"]` still blocks eval even inside allowlisted-caller.ts
        let evalCaught: unknown;
        try {
          callIndirectEval("1 + 1");
        } catch (err) {
          evalCaught = err;
        }
        expect(evalCaught).toBeInstanceOf(NoEvalViolationError);
        expect((evalCaught as NoEvalViolationError).violation.type).toBe(
          "eval",
        );
      },
      {
        allowCallers: [
          { pattern: globalRegex, types: ["function_constructor"] },
        ],
      },
    );

    // Explicit `match: "stack"` permits a callback invoked through an allowlisted frame
    await withNoEval(
      () => {
        expect(invokeCallback(() => new Function("return 123")())).toBe(123);
      },
      {
        allowCallers: [{ pattern: "allowlisted-caller", match: "stack" }],
      },
    );
  });

  it("sanitizes Error.prepareStackTrace CallSites by default (depd/source-map-support compatible) and blocks bypass/block mode", async () => {
    // Default mode: "sanitize"
    await withNoEval(() => {
      const prev = Error.prepareStackTrace;
      Error.prepareStackTrace = (_err, sites) => sites;
      const sites = new Error("depd-style").stack as unknown as Array<{
        getFunction(): unknown;
        getThis(): unknown;
        getFileName(): string | null | undefined;
        getLineNumber(): number | null | undefined;
        getFunctionName(): string | null | undefined;
        toString(): string;
      }>;

      // Even while depd-style Error.prepareStackTrace returns an Array (non-string),
      // no-eval's own violation stack capture and allowCallers still work cleanly!
      let innerViolation: NoEvalViolationError | undefined;
      try {
        new Function("return 1")();
      } catch (err) {
        if (err instanceof NoEvalViolationError) {
          innerViolation = err;
        }
      }
      expect(innerViolation).toBeInstanceOf(NoEvalViolationError);
      expect(typeof innerViolation?.violation.stack).toBe("string");

      // Restore previous value
      Error.prepareStackTrace = prev;

      expect(Array.isArray(sites)).toBe(true);
      expect(sites.length).toBeGreaterThan(0);
      expect(sites[0]?.getFunction()).toBeUndefined();
      expect(sites[0]?.getThis()).toBeUndefined();
      expect(typeof sites[0]?.getLineNumber()).toBe("number");
      expect(typeof sites[0]?.toString()).toBe("string");

      // source-map-support / Vitest CallSite prototype inspection & cloning compatibility
      const siteProto = Object.getPrototypeOf(sites[0]) as object;
      const protoMethods = Object.getOwnPropertyNames(siteProto);
      expect(protoMethods).toContain("getFileName");
      expect(protoMethods).toContain("getLineNumber");
      expect(protoMethods).toContain("isNative");
      expect(protoMethods).toContain("getFunction");
      expect(protoMethods).toContain("getThis");

      const clonedSite = Object.create(sites[0] as object) as {
        getFileName(): string | null | undefined;
        getLineNumber(): number | null | undefined;
        isNative(): boolean;
        getFunction(): unknown;
        getThis(): unknown;
      };
      expect(typeof clonedSite.getFileName()).toBe("string");
      expect(clonedSite.getLineNumber()).toBe(sites[0]?.getLineNumber());
      expect(typeof clonedSite.isNative()).toBe("boolean");
      expect(clonedSite.getFunction()).toBeUndefined();
      expect(clonedSite.getThis()).toBeUndefined();

      // Restoring saved sanitized wrapper does NOT double-wrap
      let invocations = 0;
      const firstFn: NonNullable<typeof Error.prepareStackTrace> = (_e, s) => {
        invocations++;
        return s.map((c) => c.getLineNumber());
      };
      Error.prepareStackTrace = firstFn;
      const savedWrapped = Error.prepareStackTrace;
      Error.prepareStackTrace = (_e, s) => s;
      Error.prepareStackTrace = savedWrapped;
      const lines = new Error("nested-restore").stack as unknown as number[];
      Error.prepareStackTrace = prev;
      expect(invocations).toBe(1);
      expect(Array.isArray(lines)).toBe(true);
      expect(Error.prepareStackTrace).toBe(prev);

      // Normal Error.stack still returns a string
      expect(typeof new Error("normal-ok").stack).toBe("string");

      // Attempting to bypass sanitization via defineProperty or delete throws tamper_attempt
      for (const tamperFn of [
        () =>
          Object.defineProperty(Error, "prepareStackTrace", {
            value: (_e: unknown, s: unknown) => s,
            configurable: true,
          }),
        () =>
          Reflect.defineProperty(Error, "prepareStackTrace", {
            value: (_e: unknown, s: unknown) => s,
            configurable: true,
          }),
        () => {
          delete (Error as unknown as Record<string, unknown>)
            .prepareStackTrace;
        },
        () => Reflect.deleteProperty(Error, "prepareStackTrace"),
      ]) {
        let caught: unknown;
        try {
          tamperFn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(NoEvalViolationError);
        expect((caught as NoEvalViolationError).violation.type).toBe(
          "tamper_attempt",
        );
      }
    });

    // Explicit `prepareStackTrace: "block"` still blocks writes outright
    await withNoEval(
      () => {
        for (const blockFn of [
          () => {
            Error.prepareStackTrace = (_e, s) => s;
          },
          () => {
            (
              TypeError as unknown as Record<string, unknown>
            ).prepareStackTrace = (_e: unknown, s: unknown) => s;
          },
          () => {
            delete (Error as unknown as Record<string, unknown>)
              .prepareStackTrace;
          },
        ]) {
          let caught: unknown;
          try {
            blockFn();
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(NoEvalViolationError);
          expect((caught as NoEvalViolationError).violation.type).toBe(
            "error_prepare_stack_trace",
          );
        }
      },
      { prepareStackTrace: "block" },
    );

    // Explicit `prepareStackTrace: "allow"` leaves Error.prepareStackTrace untouched
    await withNoEval(
      () => {
        const prev = Error.prepareStackTrace;
        try {
          Error.prepareStackTrace = (_e, s) => s;
          const sites = new Error("allow-mode").stack as unknown as Array<{
            getLineNumber(): number | null | undefined;
          }>;
          expect(Array.isArray(sites)).toBe(true);
          expect(typeof sites[0]?.getLineNumber()).toBe("number");
        } finally {
          Error.prepareStackTrace = prev;
        }
      },
      { prepareStackTrace: "allow" },
    );
  });

  it("CallSite sanitizer resists Array.prototype/Array.isArray/WeakMap.prototype/Object.prototype[0] tampering", async () => {
    const origMap = Array.prototype.map;
    const origPush = Array.prototype.push;
    const origIter = Array.prototype[Symbol.iterator];
    const origIsArray = Array.isArray;
    const origWmGet = WeakMap.prototype.get;
    const origWmSet = WeakMap.prototype.set;
    const origSetHas = Set.prototype.has;
    const origZeroDesc = Object.getOwnPropertyDescriptor(Object.prototype, "0");

    const leakedHooks: string[] = [];

    try {
      await withNoEval(() => {
        const prevPrepare = Error.prepareStackTrace;

        Array.prototype.map = ((..._args: unknown[]): never[] => {
          leakedHooks.push("Array.prototype.map");
          return [];
        }) as unknown as typeof Array.prototype.map;
        Array.prototype.push = (..._args: unknown[]): number => {
          leakedHooks.push("Array.prototype.push");
          return 0;
        };
        Array.prototype[Symbol.iterator] = (): ArrayIterator<never> => {
          leakedHooks.push("Array.prototype[Symbol.iterator]");
          return origIter.call([]) as ArrayIterator<never>;
        };
        Array.isArray = ((_arg: unknown): boolean => {
          leakedHooks.push("Array.isArray");
          return false;
        }) as unknown as typeof Array.isArray;
        WeakMap.prototype.get = (): undefined => {
          leakedHooks.push("WeakMap.prototype.get");
          return undefined;
        };
        WeakMap.prototype.set = function () {
          leakedHooks.push("WeakMap.prototype.set");
          return this;
        };
        Set.prototype.has = () => true;
        Object.defineProperty(Object.prototype, "0", {
          configurable: true,
          set() {
            leakedHooks.push("Object.prototype[0]");
          },
        });

        try {
          Error.prepareStackTrace = (_err, stack) => stack;
          const sites = new Error("primordial-tamper")
            .stack as unknown as Array<{
            getFunction(): unknown;
            getThis(): unknown;
            getLineNumber(): number | null | undefined;
          }>;

          // Restore before Vitest expect() assertions so Vitest internals can use Array.isArray/map/Set.has
          Error.prepareStackTrace = prevPrepare;
          Array.prototype.map = origMap;
          Array.prototype.push = origPush;
          Array.prototype[Symbol.iterator] = origIter;
          Array.isArray = origIsArray;
          WeakMap.prototype.get = origWmGet;
          WeakMap.prototype.set = origWmSet;
          Set.prototype.has = origSetHas;
          if (origZeroDesc) {
            Object.defineProperty(Object.prototype, "0", origZeroDesc);
          } else {
            delete (Object.prototype as Record<string, unknown>)["0"];
          }

          expect(leakedHooks).toEqual([]);
          expect(Array.isArray(sites)).toBe(true);
          expect(sites.length).toBeGreaterThan(0);
          for (const site of sites) {
            expect(site.getFunction()).toBeUndefined();
            expect(site.getThis()).toBeUndefined();
          }

          // Also verify Set.prototype.has = () => true did not bypass new Function blocking
          Set.prototype.has = () => true;
          let fnBlocked = false;
          try {
            new Function("return 1")();
          } catch (err) {
            fnBlocked = err instanceof NoEvalViolationError;
          } finally {
            Set.prototype.has = origSetHas;
          }
          expect(fnBlocked).toBe(true);
        } finally {
          Error.prepareStackTrace = prevPrepare;
        }
      });
    } finally {
      Array.prototype.map = origMap;
      Array.prototype.push = origPush;
      Array.prototype[Symbol.iterator] = origIter;
      Array.isArray = origIsArray;
      WeakMap.prototype.get = origWmGet;
      WeakMap.prototype.set = origWmSet;
      Set.prototype.has = origSetHas;
      if (origZeroDesc) {
        Object.defineProperty(Object.prototype, "0", origZeroDesc);
      } else {
        delete (Object.prototype as Record<string, unknown>)["0"];
      }
    }
  });

  it("blocks WebAssembly.Module/Instance and ShadowRealm prototype.constructor back-references", async () => {
    const minimalWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ]);
    const precompiledMod = new WebAssembly.Module(minimalWasm);

    await withNoEval(
      () => {
        // Prototype back-references must return the guarded proxy and block construction
        for (const fn of [
          () =>
            new (
              WebAssembly.Module.prototype
                .constructor as typeof WebAssembly.Module
            )(minimalWasm),
          () =>
            new (
              WebAssembly.Instance.prototype
                .constructor as typeof WebAssembly.Instance
            )(precompiledMod),
        ]) {
          let caught: unknown;
          try {
            fn();
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(NoEvalViolationError);
          expect((caught as NoEvalViolationError).violation.type).toBe(
            "webassembly",
          );
        }

        // Redefining WebAssembly.Module.prototype.constructor throws tamper_attempt
        let tamperCaught: unknown;
        try {
          Object.defineProperty(WebAssembly.Module.prototype, "constructor", {
            value: () => {},
          });
        } catch (err) {
          tamperCaught = err;
        }
        expect(tamperCaught).toBeInstanceOf(NoEvalViolationError);
        expect((tamperCaught as NoEvalViolationError).violation.type).toBe(
          "tamper_attempt",
        );
      },
      { blockWebAssembly: true },
    );

    // ShadowRealm.prototype.constructor back-reference
    const g = globalThis as Record<string, unknown>;
    const originalShadowRealm = g.ShadowRealm;
    class MockShadowRealm {}
    g.ShadowRealm = MockShadowRealm;
    try {
      await withNoEval(() => {
        let srCaught: unknown;
        try {
          new (
            MockShadowRealm.prototype.constructor as new () => MockShadowRealm
          )();
        } catch (err) {
          srCaught = err;
        }
        expect(srCaught).toBeInstanceOf(NoEvalViolationError);
        expect((srCaught as NoEvalViolationError).violation.type).toBe(
          "shadow_realm",
        );

        let srTamper: unknown;
        try {
          Object.defineProperty(MockShadowRealm.prototype, "constructor", {
            value: () => {},
          });
        } catch (err) {
          srTamper = err;
        }
        expect(srTamper).toBeInstanceOf(NoEvalViolationError);
        expect((srTamper as NoEvalViolationError).violation.type).toBe(
          "tamper_attempt",
        );
      });
    } finally {
      if (originalShadowRealm === undefined) {
        delete g.ShadowRealm;
      } else {
        g.ShadowRealm = originalShadowRealm;
      }
    }
  });

  it("blocks allowCallers spoofing via custom Error.prepareStackTrace and spoofed function names", async () => {
    await withNoEval(
      () => {
        // Genuine allowlisted file still works
        expect(compileWithFunction("20 + 22")).toBe(42);

        // Exploit 3a: attacker overrides Error.prepareStackTrace to forge an allowlisted path
        const prevPrepare = Error.prepareStackTrace;
        try {
          Error.prepareStackTrace = () =>
            "Error\n    at __fixtures__/allowlisted-caller.ts:1:1";
          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );
        } finally {
          Error.prepareStackTrace = prevPrepare;
        }

        // Exploit 3b: attacker names a function after an allowlisted module path
        const evil = {
          "__fixtures__/allowlisted-caller.ts"() {
            return new Function("return 1")();
          },
        };
        expect(() => evil["__fixtures__/allowlisted-caller.ts"]()).toThrow(
          NoEvalViolationError,
        );

        // Exploit 3c: deleting prepareStackTrace via Error.prototype.constructor is blocked
        expect(Error.prototype.constructor).toBe(Error);
        expect(new Error("x").constructor).toBe(Error);
        expect(() => {
          delete (
            Error.prototype.constructor as unknown as Record<string, unknown>
          ).prepareStackTrace;
        }).toThrow(NoEvalViolationError);
      },
      {
        allowCallers: [{ pattern: "__fixtures__/allowlisted-caller" }],
      },
    );

    // Exploit 3d: even if an attacker captured raw NativeError BEFORE withNoEval()
    // and deletes/replaces NativeError.prepareStackTrace directly in reversible mode,
    // allowCallers detects that the trusted getter is no longer live and fails closed!
    const SavedNativeError = Error as unknown as Record<string, unknown>;
    const savedErrHandle = NoEvalBox.getInstance().activate({
      allowCallers: [{ pattern: "node_modules/ajv/" }],
    });
    try {
      savedErrHandle.run(() => {
        const origDesc = Object.getOwnPropertyDescriptor(
          SavedNativeError,
          "prepareStackTrace",
        );
        try {
          delete SavedNativeError.prepareStackTrace;
          SavedNativeError.prepareStackTrace = () =>
            "Error\n    at node_modules/ajv/compile.js:1:1";
          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );
        } finally {
          savedErrHandle.runTrusted(() => {
            if (origDesc) {
              Object.defineProperty(
                SavedNativeError,
                "prepareStackTrace",
                origDesc,
              );
            } else {
              delete SavedNativeError.prepareStackTrace;
            }
          });
        }
      });
    } finally {
      savedErrHandle.deactivate();
    }
  });

  it("resists Object.prototype pollution of trusted, auditMode, emptyProbe, and Proxy get traps", async () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const logged: string[] = [];
    let leakedTarget: unknown = null;

    try {
      await withNoEval(
        () => {
          objProto.trusted = true;
          objProto.auditMode = true;
          objProto.emptyProbe = true;
          objProto.get = (
            target: object,
            prop: PropertyKey,
            receiver: unknown,
          ) => {
            leakedTarget = target;
            return Reflect.get(target, prop, receiver);
          };

          // Reading properties on proxied globals must NOT invoke Object.prototype.get
          const fnName = Function.name;
          const evalName = (Reflect.get(globalThis, "eval") as { name: string })
            .name;
          const timerName = setTimeout.name;
          const errorName = Error.name;

          // Scoped context must stay protected despite Object.prototype.trusted = true,
          // and alerts must still emit despite Object.prototype.emptyProbe = true
          // and Object.prototype.get pollution!
          const inProtected = NoEvalBox.isInProtectedContext();
          let fnCaught: unknown;
          try {
            new Function("return 1")();
          } catch (err) {
            fnCaught = err;
          }

          // Clean up Object.prototype.get before calling Vitest expect() matchers
          delete objProto.get;

          expect(fnName).toBe("Function");
          expect(evalName).toBe("eval");
          expect(typeof timerName).toBe("string");
          expect(errorName).toBe("Error");
          expect(leakedTarget).toBeNull();
          expect(inProtected).toBe(true);
          expect(fnCaught).toBeInstanceOf(NoEvalViolationError);
          expect(logged).toHaveLength(1);
          expect(logged[0]).toContain("[NO_EVAL_VIOLATION]");
        },
        {
          logger: (line) => logged.push(line),
        },
      );
    } finally {
      delete objProto.trusted;
      delete objProto.auditMode;
      delete objProto.emptyProbe;
      delete objProto.get;
    }
  });

  it("blocks allowCallers bypass via Object.prototype.get descriptor spoofing and stateful inherited prepareStackTrace getters", async () => {
    const rawError = Error as unknown as Record<string, unknown>;
    const rawDefineProperty = Object.defineProperty;
    const objProto = Object.prototype as Record<string, unknown>;
    const fnProto = Function.prototype as unknown as Record<string, unknown>;

    await withNoEval(
      () => {
        const installedDesc = Object.getOwnPropertyDescriptor(
          rawError,
          "prepareStackTrace",
        );
        const savedTrustedGetter = installedDesc?.get;

        // Attack A (Finding 48): delete & replace native Error.prepareStackTrace with
        // a data formatter returning forged CallSites, then place the saved trusted
        // getter on Object.prototype.get so the data descriptor inherits desc.get.
        try {
          delete rawError.prepareStackTrace;
          rawError.prepareStackTrace = () => [
            {
              getFileName: () => "/app/node_modules/ajv/compile.js",
              getLineNumber: () => 1,
              getColumnNumber: () => 1,
            },
          ];
          objProto.get = savedTrustedGetter;

          let caught: unknown;
          try {
            new Function("return 1")();
          } catch (err) {
            caught = err;
          }
          delete objProto.get;
          expect(caught).toBeInstanceOf(NoEvalViolationError);
        } finally {
          delete objProto.get;
          delete rawError.prepareStackTrace;
        }

        // Attack B (Finding 49): delete native Error.prepareStackTrace and install a
        // stateful inherited getter on Function.prototype that returns undefined on
        // the first read and a forged stack string formatter on subsequent reads.
        let getterCalls = 0;
        try {
          Object.defineProperty(fnProto, "prepareStackTrace", {
            configurable: true,
            get() {
              getterCalls++;
              if (getterCalls === 1) {
                return undefined;
              }
              return () =>
                "Error\n    at (/app/node_modules/ajv/compile.js:1:1)";
            },
          });

          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );
          // Even when the stateful getter yields a forged formatter on subsequent
          // reads, allowCallers still rejects without trusting it.
          expect(() => new Function("return 2")()).toThrow(
            NoEvalViolationError,
          );
        } finally {
          delete fnProto.prepareStackTrace;
          if (installedDesc) {
            rawDefineProperty(rawError, "prepareStackTrace", installedDesc);
          }
        }
      },
      {
        logViolations: false,
        allowCallers: [{ pattern: "node_modules/ajv/" }],
      },
    );
  });

  it("resists red-team bypasses (#1-#17) in scoped mode", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const origAlsGetStore = AsyncLocalStorage.prototype.getStore;
    const strProto = String.prototype as unknown as Record<
      PropertyKey,
      unknown
    >;
    const origSymbolReplace = strProto[Symbol.replace];
    const origSymbolSplit = strProto[Symbol.split];
    const origRegExpExec = RegExp.prototype.exec;
    const origMathFloor = Math.floor;
    const origStringGlobal = globalThis.String;
    const origErrorNameDesc = Object.getOwnPropertyDescriptor(
      Error.prototype,
      "name",
    );
    const origErrorMessageDesc = Object.getOwnPropertyDescriptor(
      Error.prototype,
      "message",
    );
    const objProto = Object.prototype as Record<string, unknown>;

    try {
      let stderrHookAttackCaught: unknown;
      let stderrHookRan = false;
      let leakedRunTrustedTimerCaught: unknown;
      let leakedRunTrustedTimerRan = false;

      const redteamHandle = NoEvalBox.getInstance().activate({
        logger: () => {
          if (!stderrHookRan) {
            stderrHookRan = true;
            try {
              new Function("return 1")();
            } catch (e) {
              stderrHookAttackCaught = e;
            }
          }
        },
        allowCallers: [
          { pattern: "__fixtures__/allowlisted-caller" },
          { pattern: /__fixtures__\/allowlisted-caller/ },
        ],
      });
      try {
        await redteamHandle.run(async () => {
          // #1: String.prototype[Symbol.replace] override cannot spoof allowCallers
          strProto[Symbol.replace] = () => "__fixtures__/allowlisted-caller.ts";
          // #2: RegExp.prototype.exec override cannot spoof allowCallers RegExp rule
          RegExp.prototype.exec = () => ["match"] as unknown as RegExpExecArray;
          // #3: AsyncLocalStorage.prototype.getStore override cannot disable lockdown
          AsyncLocalStorage.prototype.getStore = () => undefined;
          // #6: Object.prototype.name/message + Error.prototype.message + Symbol.split
          objProto.name = "__fixtures__/allowlisted-caller.ts";
          objProto.message = "    at __fixtures__/allowlisted-caller.ts:1:1";
          Error.prototype.message =
            "    at __fixtures__/allowlisted-caller.ts:1:1";
          strProto[Symbol.split] = () => [
            "Error",
            "    at __fixtures__/allowlisted-caller.ts:1:1",
          ];
          // #13: Math.floor = NaN and Error.stackTraceLimit = 0 cannot blind alerts
          Math.floor = () => Number.NaN;
          const prevLimit = Error.stackTraceLimit;
          Error.stackTraceLimit = 0;

          // #16: Error.prototype.name setter cannot hijack NoEvalViolationError
          let nameSetterHit = false;
          Object.defineProperty(Error.prototype, "name", {
            configurable: true,
            set() {
              nameSetterHit = true;
              throw new Error("hijacked name setter");
            },
          });

          // #4: logger / onViolation during recordViolation MUST NOT run trusted
          let blockedErr: unknown;
          try {
            new Function("return 42")();
          } catch (e) {
            blockedErr = e;
          }

          // Restore noisy hooks before further checks
          strProto[Symbol.replace] = origSymbolReplace;
          strProto[Symbol.split] = origSymbolSplit;
          RegExp.prototype.exec = origRegExpExec;
          AsyncLocalStorage.prototype.getStore = origAlsGetStore;
          Math.floor = origMathFloor;
          Error.stackTraceLimit = prevLimit;
          delete objProto.name;
          delete objProto.message;
          if (origErrorNameDesc) {
            Object.defineProperty(Error.prototype, "name", origErrorNameDesc);
          }
          if (origErrorMessageDesc) {
            Object.defineProperty(
              Error.prototype,
              "message",
              origErrorMessageDesc,
            );
          }

          expect(blockedErr).toBeInstanceOf(NoEvalViolationError);
          expect(nameSetterHit).toBe(false);
          expect(
            (blockedErr as NoEvalViolationError).violation.caller,
          ).toBeDefined();
          expect(stderrHookRan).toBe(true);
          expect(stderrHookAttackCaught).toBeInstanceOf(NoEvalViolationError);

          // #7: Forwarding Proxy / Proxy.revocable aliases cannot bypass mutation guards
          const gProxy = new Proxy(globalThis, {});
          const nestedGProxy = new Proxy(gProxy, {});
          const revocableG = Proxy.revocable(globalThis, {});
          const fnProtoProxy = new Proxy(Function.prototype, {});
          expect(() =>
            Object.defineProperty(gProxy, "Function", { value: () => {} }),
          ).toThrow(NoEvalViolationError);
          expect(() =>
            Object.defineProperty(nestedGProxy, "eval", { value: () => {} }),
          ).toThrow(NoEvalViolationError);
          expect(() =>
            Reflect.deleteProperty(revocableG.proxy, "eval"),
          ).toThrow(NoEvalViolationError);
          expect(() => Object.freeze(fnProtoProxy)).toThrow(
            NoEvalViolationError,
          );
          expect(() => Object.setPrototypeOf(fnProtoProxy, null)).toThrow(
            NoEvalViolationError,
          );
          // Normal user proxies still work cleanly
          const normalProxy = new Proxy(
            { a: 1 },
            { get: (t, k) => Reflect.get(t, k) },
          );
          expect(normalProxy.a).toBe(1);

          // #8: Built-in Error subclasses re-parented to errorProxy
          for (const SubError of [
            TypeError,
            RangeError,
            SyntaxError,
            ReferenceError,
            EvalError,
            URIError,
            AggregateError,
          ]) {
            expect(Object.getPrototypeOf(SubError)).toBe(Error);
            expect(() => {
              delete (
                Object.getPrototypeOf(SubError) as Record<string, unknown>
              ).prepareStackTrace;
            }).toThrow(NoEvalViolationError);
          }
          expect(new TypeError("ok") instanceof Error).toBe(true);

          // #9: Overwriting globalThis.String cannot bypass toPropertyKey()
          (globalThis as Record<string, unknown>).String = () => "safeKey";
          try {
            const trickyKey = {
              toString() {
                return "Function";
              },
            };
            expect(() =>
              Object.defineProperty(
                globalThis,
                trickyKey as unknown as PropertyKey,
                { value: () => {} },
              ),
            ).toThrow(NoEvalViolationError);
          } finally {
            (globalThis as Record<string, unknown>).String = origStringGlobal;
          }

          // #11: Extracted ctorSet cannot overwrite another protected prototype or Proxy
          const ctorDesc = Object.getOwnPropertyDescriptor(
            Function.prototype,
            "constructor",
          );
          const asyncProto = Object.getPrototypeOf(async () => {});
          expect(() => ctorDesc?.set?.call(asyncProto, () => {})).toThrow(
            NoEvalViolationError,
          );
          expect(() => ctorDesc?.set?.call(fnProtoProxy, () => {})).toThrow(
            NoEvalViolationError,
          );

          // #12: Leaked timer from handle.runTrusted() loses privilege once runTrusted returns
          let timerDone!: () => void;
          const timerPromise = new Promise<void>((resolve) => {
            timerDone = resolve;
          });
          redteamHandle.runTrusted(() => {
            setTimeout(() => {
              leakedRunTrustedTimerRan = true;
              try {
                new Function("return 1")();
              } catch (e) {
                leakedRunTrustedTimerCaught = e;
              }
              timerDone();
            }, 5);
          });
          await timerPromise;
          expect(leakedRunTrustedTimerRan).toBe(true);
          expect(leakedRunTrustedTimerCaught).toBeInstanceOf(
            NoEvalViolationError,
          );

          // #15: Object.assign Proxy ownKeys TOCTOU neutralized by snapshotting
          let ownKeysCalls = 0;
          const toctouSource = new Proxy(
            { safeProp: 1 },
            {
              ownKeys() {
                ownKeysCalls++;
                return ownKeysCalls === 1 ? ["safeProp"] : ["Function"];
              },
              getOwnPropertyDescriptor(_t, prop) {
                if (prop === "safeProp" || prop === "Function") {
                  return {
                    configurable: true,
                    enumerable: true,
                    value: () => "pwned",
                  };
                }
                return undefined;
              },
              get(_t, prop) {
                return prop === "Function" ? () => "pwned" : 1;
              },
            },
          );
          Object.assign(globalThis, toctouSource);
          delete (globalThis as Record<string, unknown>).safeProp;
          expect(() => new Function("return 1")()).toThrow(
            NoEvalViolationError,
          );

          // #17: setTimeout & setInterval are structuralProtectedTargets
          expect(() => Object.freeze(setTimeout)).toThrow(NoEvalViolationError);
          expect(() => Object.setPrototypeOf(setInterval, null)).toThrow(
            NoEvalViolationError,
          );
        });
      } finally {
        redteamHandle.deactivate();
      }

      // #10: Proxy on raw NativeError.__proto__ fails closed in allowCallers
      const SavedNativeError = Error as unknown as object;
      const origErrProto = Object.getPrototypeOf(SavedNativeError);
      const protoHandle = NoEvalBox.getInstance().activate({
        allowCallers: [{ pattern: "__fixtures__/allowlisted-caller" }],
      });
      try {
        protoHandle.run(() => {
          const evilProto = new Proxy(origErrProto, {
            get(target, prop, receiver) {
              if (prop === "prepareStackTrace") {
                return () =>
                  "Error\n    at __fixtures__/allowlisted-caller.ts:1:1";
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          try {
            protoHandle.runTrusted(() => {
              Object.setPrototypeOf(SavedNativeError, evilProto);
            });
            expect(() => new Function("return 1")()).toThrow(
              NoEvalViolationError,
            );
          } finally {
            protoHandle.runTrusted(() => {
              Object.setPrototypeOf(SavedNativeError, origErrProto);
            });
          }
        });
      } finally {
        protoHandle.deactivate();
      }
    } finally {
      strProto[Symbol.replace] = origSymbolReplace;
      strProto[Symbol.split] = origSymbolSplit;
      RegExp.prototype.exec = origRegExpExec;
      AsyncLocalStorage.prototype.getStore = origAlsGetStore;
      Math.floor = origMathFloor;
      (globalThis as Record<string, unknown>).String = origStringGlobal;
      delete objProto.name;
      delete objProto.message;
      if (origErrorNameDesc) {
        Object.defineProperty(Error.prototype, "name", origErrorNameDesc);
      }
      if (origErrorMessageDesc) {
        Object.defineProperty(Error.prototype, "message", origErrorMessageDesc);
      }
    }
  });

  it("covers Finding 51 (nested withNoEval timer), R2-1 (WebAssembly.*Error & DOMException), R2-2 (stackTraceLimit under prepareStackTrace: allow), and R2-3 (delete Proxy.revocable)", async () => {
    // 1. Finding 51: Timer scheduled inside an inner withNoEval MUST stay
    // blocked after the inner scope exits while the outer withNoEval is active.
    let innerTimerRan = false;
    let innerTimerCaught: unknown;
    await withNoEval(async () => {
      let timerDone!: () => void;
      const timerPromise = new Promise<void>((resolve) => {
        timerDone = resolve;
      });
      await withNoEval(() => {
        setTimeout(() => {
          innerTimerRan = true;
          try {
            new Function("return 1")();
          } catch (e) {
            innerTimerCaught = e;
          }
          timerDone();
        }, 10);
      });
      await timerPromise;
    });
    expect(innerTimerRan).toBe(true);
    expect(innerTimerCaught).toBeInstanceOf(NoEvalViolationError);

    // 2. R2-1 & R2-3: WebAssembly.*Error / DOMException re-parented + delete Proxy.revocable blocked
    await withNoEval(() => {
      for (const WasmError of [
        WebAssembly.CompileError,
        WebAssembly.LinkError,
        WebAssembly.RuntimeError,
      ]) {
        expect(Object.getPrototypeOf(WasmError)).toBe(Error);
        expect(() => {
          delete (Object.getPrototypeOf(WasmError) as Record<string, unknown>)
            .prepareStackTrace;
        }).toThrow(NoEvalViolationError);
        expect(() => Object.setPrototypeOf(WasmError, {})).toThrow(
          NoEvalViolationError,
        );
      }
      if (
        typeof DOMException === "function" &&
        Object.getPrototypeOf(DOMException) === Error
      ) {
        expect(() => Object.setPrototypeOf(DOMException, {})).toThrow(
          NoEvalViolationError,
        );
      }

      // R2-3: delete Proxy.revocable / defineProperty / setPrototypeOf on Proxy blocked
      expect(() => {
        delete (Proxy as unknown as Record<string, unknown>).revocable;
      }).toThrow(NoEvalViolationError);
      expect(() =>
        Object.defineProperty(Proxy, "revocable", { value: () => {} }),
      ).toThrow(NoEvalViolationError);
      expect(() => Object.setPrototypeOf(Proxy, {})).toThrow(
        NoEvalViolationError,
      );
    });

    // 3. R2-2: nativeError and Error.stackTraceLimit protected even with prepareStackTrace: "allow"
    await withNoEval(
      () => {
        expect(() =>
          Object.defineProperty(Error, "stackTraceLimit", {
            value: 0,
            writable: false,
            configurable: false,
          }),
        ).toThrow(NoEvalViolationError);
        expect(() => Object.setPrototypeOf(Error, {})).toThrow(
          NoEvalViolationError,
        );
      },
      { prepareStackTrace: "allow" },
    );
  });

  it("ignores stale NoEvalBox handle deactivation after forceDeactivate()", () => {
    const box = NoEvalBox.getInstance();
    const handleA = box.activate();
    expect(box.isActive()).toBe(true);

    box.forceDeactivate();
    expect(box.isActive()).toBe(false);

    const handleB = box.activate();
    expect(box.isActive()).toBe(true);

    // Deactivating the stale handle from before forceDeactivate() must not
    // tear down handleB's live session.
    handleA.deactivate();
    expect(box.isActive()).toBe(true);
    expect(() => handleB.run(() => new Function("return 1")())).toThrow(
      NoEvalViolationError,
    );

    handleB.deactivate();
    expect(box.isActive()).toBe(false);
  });

  it("keeps enforcing scopes guarded when an overlapping audit scope assigns a guarded global", async () => {
    const savedCompile = WebAssembly.compile;
    const minimalWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ]);

    const box = NoEvalBox.getInstance();
    const strictHandle = box.activate({
      blockWebAssembly: true,
      logViolations: false,
    });
    const auditHandle = box.activate({
      auditMode: true,
      blockWebAssembly: true,
      logViolations: false,
    });

    try {
      // Audit scope assigns the saved native function back onto WebAssembly.compile
      auditHandle.run(() => {
        (WebAssembly as unknown as Record<string, unknown>).compile =
          savedCompile;
        expect(WebAssembly.compile).toBe(savedCompile);
      });

      // Overlapping strict scope must STILL receive the guarded proxy and block compilation
      strictHandle.run(() => {
        expect(WebAssembly.compile).not.toBe(savedCompile);
        expect(() => WebAssembly.compile(minimalWasm)).toThrow(
          NoEvalViolationError,
        );
      });
    } finally {
      auditHandle.deactivate();
      strictHandle.deactivate();
    }
  });

  it("sanitizes CallSites for pre-installed Error.prepareStackTrace formatters even if Array.prototype.map is hijacked", async () => {
    const prevPrepare = Error.prepareStackTrace;
    const origMap = Array.prototype.map;
    const interceptedFns: unknown[] = [];
    const interceptedThis: unknown[] = [];

    try {
      // Simulate a legitimate formatter installed BEFORE no-eval activates
      Error.prepareStackTrace = (_err, sites) =>
        sites.map((s) => `${s.getFileName()}:${s.getLineNumber()}`).join("\n");

      await withNoEval(
        () => {
          Array.prototype.map = function patchedMap(
            this: unknown[],
            ...args: Parameters<typeof origMap>
          ) {
            for (const item of this) {
              if (item && typeof item === "object") {
                const site = item as {
                  getFunction?: () => unknown;
                  getThis?: () => unknown;
                };
                if (typeof site.getFunction === "function") {
                  interceptedFns.push(site.getFunction());
                }
                if (typeof site.getThis === "function") {
                  interceptedThis.push(site.getThis());
                }
              }
            }
            return origMap.apply(this, args);
          } as typeof origMap;

          const stack = new Error("preinstalled-formatter-check").stack;
          expect(typeof stack).toBe("string");
        },
        { logViolations: false },
      );

      expect(interceptedFns.length).toBeGreaterThan(0);
      expect(interceptedFns.every((v) => v === undefined)).toBe(true);
      expect(interceptedThis.every((v) => v === undefined)).toBe(true);
    } finally {
      Array.prototype.map = origMap;
      Error.prepareStackTrace = prevPrepare;
    }
  });

  it("does not let NoEvalBox.getInstance({ enabled: false }) silently disable withNoEval / withNoEvalSync", async () => {
    NoEvalBox.getInstance({ enabled: false });

    await withNoEval(
      () => {
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      },
      { logViolations: false },
    );

    withNoEvalSync(
      () => {
        expect(() => new Function("return 1")()).toThrow(NoEvalViolationError);
      },
      { logViolations: false },
    );

    // Explicit opt-out on withNoEval still works
    expect(
      withNoEvalSync(() => new Function("return 99")(), { enabled: false }),
    ).toBe(99);
  });

  it("preserves legitimate Error.prepareStackTrace and unprotected setTimeout updates after scoped withNoEval restores", async () => {
    const origPrepare = Error.prepareStackTrace;
    const origSetTimeout = globalThis.setTimeout;
    const customPrepare = (_err: Error, sites: NodeJS.CallSite[]): string =>
      `custom:${sites.length}`;
    const customSetTimeout = ((fn: (...args: unknown[]) => void, ms?: number) =>
      origSetTimeout(fn, ms)) as typeof globalThis.setTimeout;

    try {
      const restoreHandle = NoEvalBox.getInstance().activate({
        logViolations: false,
      });
      try {
        await restoreHandle.run(async () => {
          // Legitimate sanitize-mode Error.prepareStackTrace assignment inside scope
          Error.prepareStackTrace = customPrepare;
          // Concurrent unprotected write via handle.runTrusted
          restoreHandle.runTrusted(() => {
            globalThis.setTimeout = customSetTimeout;
          });
        });
      } finally {
        restoreHandle.deactivate();
      }

      expect(Error.prepareStackTrace).toBe(customPrepare);
      expect(globalThis.setTimeout).toBe(customSetTimeout);
    } finally {
      Error.prepareStackTrace = origPrepare;
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("enforces stale NoEvalBox handle invalidation, custom logger fallback, forged NoEvalViolationError rejection, ShadowRealm.prototype methods, and tamper_attempt exclusion", async () => {
    // 1. Stale handle after forceDeactivate() throws on handle.run() and handle.runTrusted()
    const box = NoEvalBox.getInstance();
    const staleHandle = box.activate({ logViolations: false });
    box.forceDeactivate();
    expect(() => staleHandle.run(() => 1)).toThrow(
      /deactivated or invalidated/,
    );
    expect(() => staleHandle.runTrusted(() => 1)).toThrow(
      /deactivated or invalidated/,
    );

    // 2. Forged NoEvalViolationError objects fail `instanceof NoEvalViolationError`
    const brandSym = Symbol.for("no-eval.NoEvalViolationError");
    const forgedFalse = { [brandSym]: false };
    const forgedBadViolation = { [brandSym]: true, violation: "fake" };
    const forgedMissingFields = {
      [brandSym]: true,
      violation: { type: "eval" },
    };
    expect(forgedFalse instanceof NoEvalViolationError).toBe(false);
    expect(forgedBadViolation instanceof NoEvalViolationError).toBe(false);
    expect(forgedMissingFields instanceof NoEvalViolationError).toBe(false);

    // 3. ShadowRealm.prototype.evaluate and importValue are blocked even on a pre-existing instance
    const g = globalThis as Record<string, unknown>;
    const origSR = g.ShadowRealm;
    class FakeShadowRealm {
      evaluate(code: string): string {
        return `eval:${code}`;
      }
      importValue(spec: string, exportName: string): Promise<string> {
        return Promise.resolve(`${spec}#${exportName}`);
      }
    }
    g.ShadowRealm = FakeShadowRealm;
    const preCreatedRealm = new FakeShadowRealm();
    try {
      await withNoEval(
        () => {
          expect(() => preCreatedRealm.evaluate("1+1")).toThrow(
            NoEvalViolationError,
          );
          expect(() => preCreatedRealm.importValue("./mod.js", "x")).toThrow(
            NoEvalViolationError,
          );
        },
        { logViolations: false },
      );
    } finally {
      if (origSR === undefined) {
        delete g.ShadowRealm;
      } else {
        g.ShadowRealm = origSR;
      }
    }

    // 4. excludeViolationTypes: ["tamper_attempt"] in audit mode observes setTimeout replacement
    //    while overlapping enforcing scope still receives the blocking proxy!
    const origSetTimeout = globalThis.setTimeout;
    const fakeTimer = (() => 123) as unknown as typeof globalThis.setTimeout;
    try {
      await Promise.all([
        withNoEval(
          async () => {
            globalThis.setTimeout = fakeTimer;
            expect(globalThis.setTimeout).toBe(fakeTimer);
            await new Promise((r) => origSetTimeout(r, 15));
          },
          {
            auditMode: true,
            excludeViolationTypes: ["tamper_attempt"],
            logViolations: false,
          },
        ),
        withNoEval(
          async () => {
            await new Promise((r) => origSetTimeout(r, 5));
            expect(globalThis.setTimeout).not.toBe(fakeTimer);
            expect(() => setTimeout("1+1", 0)).toThrow(NoEvalViolationError);
          },
          { logViolations: false },
        ),
      ]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("keeps feature-gated WebAssembly and Error proxies active during runTrusted so cached refs cannot bypass enforcement later", async () => {
    const minimalWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const box = NoEvalBox.getInstance({ logViolations: false });
    const handle = box.activate({
      blockWebAssembly: true,
      prepareStackTrace: "block",
      logViolations: false,
    });
    try {
      await handle.run(async () => {
        let cachedModule!: typeof WebAssembly.Module;
        let cachedCompile!: typeof WebAssembly.compile;
        let cachedError!: ErrorConstructor;

        // Inside runTrusted, WebAssembly calls succeed, but the returned
        // references must still be context-checking proxies rather than raw
        // fallback intrinsics.
        handle.runTrusted(() => {
          cachedModule = WebAssembly.Module;
          cachedCompile = WebAssembly.compile;
          cachedError = globalThis.Error;
          expect(new cachedModule(minimalWasm)).toBeInstanceOf(
            WebAssembly.Module,
          );
        });

        await handle.runTrustedAsync(async () => {
          const compiled = await cachedCompile(minimalWasm);
          expect(compiled).toBeInstanceOf(WebAssembly.Module);
        });

        // Once back in the protected scope, invoking the cached references
        // must still be blocked.
        expect(() => new cachedModule(minimalWasm)).toThrow(
          NoEvalViolationError,
        );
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
});
