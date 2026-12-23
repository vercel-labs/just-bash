import { execFileSync, spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { NoEvalBox, NoEvalViolationError, withNoEval } from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");

type CtorFn = (code: string) => () => unknown;

/**
 * Exhaustive 70+ attack probe runner shared conceptually between scoped mode
 * and permanent lockdown subprocess tests.
 */
async function runScopedEscapeMatrix(): Promise<{
  totalProbes: number;
  failures: string[];
}> {
  const failures: string[] = [];
  let totalProbes = 0;

  const assertBlocked = async (
    label: string,
    fn: () => unknown,
  ): Promise<void> => {
    totalProbes++;
    let caught: unknown;
    try {
      await fn();
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof NoEvalViolationError)) {
      failures.push(
        `${label}: expected NoEvalViolationError, got ${String(caught)}`,
      );
    }
  };

  const runCtor = (ctor: unknown): unknown => (ctor as CtorFn)("return 42")();

  const asyncFn = async () => {};
  const genFn = function* () {
    yield 1;
  };
  const asyncGenFn = async function* () {
    yield 1;
  };
  const genInstance = genFn();
  const asyncGenInstance = asyncGenFn();

  // 1. Direct/indirect eval & Function invocation variants
  await assertBlocked("(0, eval)", () =>
    (Reflect.get(globalThis, "eval") as (c: string) => unknown)("1 + 1"),
  );
  await assertBlocked("Reflect.apply(eval)", () =>
    Reflect.apply(
      Reflect.get(globalThis, "eval") as (c: string) => unknown,
      null,
      ["1 + 1"],
    ),
  );
  await assertBlocked("eval.call(null, ...)", () =>
    (Reflect.get(globalThis, "eval") as (c: string) => unknown).call(
      null,
      "1 + 1",
    ),
  );
  await assertBlocked("eval.bind(null, ...)()", () =>
    (Reflect.get(globalThis, "eval") as (c: string) => unknown).bind(
      null,
      "1 + 1",
    )(),
  );
  await assertBlocked("new Function(...)", () => new Function("return 42")());
  await assertBlocked("Function(...)", () => Function("return 42")());
  await assertBlocked("Function.call(...)", () =>
    Function.call(null, "return 42")(),
  );
  await assertBlocked("Function.apply(...)", () =>
    Function.apply(null, ["return 42"])(),
  );
  await assertBlocked("Function.bind(...)()", () =>
    Function.bind(null, "return 42")()(),
  );
  await assertBlocked("Reflect.construct(Function, ...)", () =>
    (Reflect.construct(Function, ["return 42"]) as () => unknown)(),
  );
  await assertBlocked("Reflect.apply(Function, ...)", () =>
    (Reflect.apply(Function, null, ["return 42"]) as () => unknown)(),
  );
  await assertBlocked("class Evil extends Function", () => {
    class Evil extends Function {}
    return new Evil("return 42")();
  });

  // 2. Primitive & built-in object `.constructor.constructor` chains (26 values)
  const sampleValues: Array<[string, unknown]> = [
    ["{}", {}],
    ["''", ""],
    ["1", 1],
    ["true", true],
    ["1n", 1n],
    ["Symbol()", Symbol()],
    ["[]", []],
    ["/a/", /a/],
    ["Date", new Date()],
    ["Map", new Map()],
    ["Set", new Set()],
    ["WeakMap", new WeakMap()],
    ["WeakSet", new WeakSet()],
    ["Uint8Array", new Uint8Array(1)],
    ["ArrayBuffer", new ArrayBuffer(1)],
    ["DataView", new DataView(new ArrayBuffer(1))],
    ["Error", new Error("x")],
    ["TypeError", new TypeError("x")],
    ["Promise", Promise.resolve(1)],
    ["URL", new URL("https://a.test")],
    ["Headers", new Headers()],
    ["AbortController", new AbortController()],
    ["TextEncoder", new TextEncoder()],
    ["ReadableStream", new ReadableStream()],
    ["Generator", genInstance],
    ["AsyncGenerator", asyncGenInstance],
  ];
  for (const [label, value] of sampleValues) {
    await assertBlocked(`${label}.constructor.constructor`, () => {
      const c1 = (value as { constructor: { constructor: unknown } })
        .constructor;
      return runCtor(c1.constructor);
    });
  }

  // 3. Function-family, built-in methods, descriptors, Reflect, subclasses, prototypes
  const directChains: Array<[string, () => unknown]> = [
    ["(() => {}).constructor", () => runCtor((() => {}).constructor)],
    ["(function() {}).constructor", () => runCtor((() => {}).constructor)],
    ["asyncFn.constructor", () => runCtor(asyncFn.constructor)],
    ["genFn.constructor", () => runCtor(genFn.constructor)],
    ["asyncGenFn.constructor", () => runCtor(asyncGenFn.constructor)],
    [
      "Object.getPrototypeOf(asyncFn).constructor",
      () =>
        runCtor(
          (Object.getPrototypeOf(asyncFn) as { constructor: unknown })
            .constructor,
        ),
    ],
    [
      "Object.getPrototypeOf(genFn).constructor",
      () =>
        runCtor(
          (Object.getPrototypeOf(genFn) as { constructor: unknown })
            .constructor,
        ),
    ],
    [
      "Object.getPrototypeOf(asyncGenFn).constructor",
      () =>
        runCtor(
          (Object.getPrototypeOf(asyncGenFn) as { constructor: unknown })
            .constructor,
        ),
    ],
    [
      "Object.getPrototypeOf(asyncFn.constructor) (must not leak raw Function!)",
      () => runCtor(Object.getPrototypeOf(asyncFn.constructor)),
    ],
    [
      "Object.getPrototypeOf(genFn.constructor) (must not leak raw Function!)",
      () => runCtor(Object.getPrototypeOf(genFn.constructor)),
    ],
    [
      "Object.getPrototypeOf(asyncGenFn.constructor) (must not leak raw Function!)",
      () => runCtor(Object.getPrototypeOf(asyncGenFn.constructor)),
    ],
    [
      "Reflect.getPrototypeOf(asyncFn.constructor)",
      () => runCtor(Reflect.getPrototypeOf(asyncFn.constructor)),
    ],
    [
      "(() => {}).bind(null).constructor",
      () => runCtor((() => {}).bind(null).constructor),
    ],
    [
      "asyncFn.bind(null).constructor",
      () => runCtor(asyncFn.bind(null).constructor),
    ],
    ["Object.keys.constructor", () => runCtor(Object.keys.constructor)],
    ["[].map.constructor", () => runCtor([].map.constructor)],
    [
      "Object.prototype.toString.constructor",
      () => runCtor(Object.prototype.toString.constructor),
    ],
    [
      "Promise.prototype.then.constructor",
      () => runCtor(Promise.prototype.then.constructor),
    ],
    ["JSON.parse.constructor", () => runCtor(JSON.parse.constructor)],
    ["Reflect.get.constructor", () => runCtor(Reflect.get.constructor)],
    ["Error.constructor", () => runCtor(Error.constructor)],
    ["Proxy.constructor", () => runCtor(Proxy.constructor)],
    [
      "getOwnPropertyDescriptor(Function.prototype, constructor)",
      () => {
        const d = Object.getOwnPropertyDescriptor(
          Function.prototype,
          "constructor",
        );
        return runCtor(d?.value ?? d?.get?.call(Function.prototype));
      },
    ],
    [
      "getOwnPropertyDescriptor(AsyncFnProto, constructor)",
      () => {
        const p = Object.getPrototypeOf(asyncFn);
        const d = Object.getOwnPropertyDescriptor(p, "constructor");
        return runCtor(d?.value ?? d?.get?.call(p));
      },
    ],
    [
      "getOwnPropertyDescriptors(Function.prototype).constructor",
      () => {
        const d = Reflect.get(
          Object.getOwnPropertyDescriptors(Function.prototype),
          "constructor",
        ) as PropertyDescriptor | undefined;
        return runCtor(d?.value ?? d?.get?.call(Function.prototype));
      },
    ],
    [
      "Function.prototype.__lookupGetter__('constructor')",
      () => {
        const getter = (
          Function.prototype as unknown as {
            __lookupGetter__: (k: string) => (() => unknown) | undefined;
          }
        ).__lookupGetter__("constructor");
        return runCtor(getter?.call(Function.prototype));
      },
    ],
    [
      "Reflect.get(Function.prototype, constructor)",
      () => runCtor(Reflect.get(Function.prototype, "constructor")),
    ],
    [
      "Function.prototype.bind.call((() => {}).constructor, ...)",
      () =>
        (
          Function.prototype.bind.call(
            (() => {}).constructor,
            null,
            "return 42",
          ) as () => () => unknown
        )()(),
    ],
    [
      "class Evil extends ((() => {}).constructor)",
      () => {
        const Base = (() => {}).constructor as FunctionConstructor;
        class Evil extends Base {}
        return new Evil("return 42")();
      },
    ],
    [
      "class EvilAsync extends ((async () => {}).constructor)",
      () => {
        const Base = (async () => {}).constructor as FunctionConstructor;
        class EvilAsync extends Base {}
        return new EvilAsync("return 42")();
      },
    ],
    [
      "Object.create(Function.prototype).constructor",
      () =>
        runCtor(
          (Object.create(Function.prototype) as { constructor: unknown })
            .constructor,
        ),
    ],
    [
      "Object.setPrototypeOf({}, Function.prototype).constructor",
      () =>
        runCtor(
          (
            Object.setPrototypeOf(Object.create(null), Function.prototype) as {
              constructor: unknown;
            }
          ).constructor,
        ),
    ],
  ];
  for (const [label, fn] of directChains) {
    await assertBlocked(label, fn);
  }

  // 4. Error.prepareStackTrace V8 CallSite escape & tamper probes
  // Default mode ("sanitize"): Error.prepareStackTrace assignment works for
  // depd/source-map-support while stripping getFunction() & getThis() to undefined,
  // and descriptor tampering/deletion remains blocked.
  totalProbes++;
  {
    const prevPrepare = Error.prepareStackTrace;
    try {
      Error.prepareStackTrace = (_err, stack) => stack;
      const sites = new Error("sanitize-probe").stack as unknown as Array<{
        getFunction(): unknown;
        getThis(): unknown;
      }>;
      if (
        !Array.isArray(sites) ||
        sites.length === 0 ||
        sites[0]?.getFunction() !== undefined ||
        sites[0]?.getThis() !== undefined
      ) {
        failures.push(
          "Error.prepareStackTrace sanitize mode leaked getFunction/getThis",
        );
      }
    } finally {
      Error.prepareStackTrace = prevPrepare;
    }
  }
  await assertBlocked("delete Error.prepareStackTrace", () => {
    delete (Error as unknown as Record<string, unknown>).prepareStackTrace;
  });
  await assertBlocked("Object.defineProperty(Error, prepareStackTrace)", () =>
    Object.defineProperty(Error, "prepareStackTrace", {
      value: () => "hijacked",
      configurable: true,
    }),
  );
  await assertBlocked("Reflect.defineProperty(Error, prepareStackTrace)", () =>
    Reflect.defineProperty(Error, "prepareStackTrace", {
      value: () => "hijacked",
      configurable: true,
    }),
  );

  // 5. Tamper-resistance probes (including stateful toString TOCTOU!)
  await assertBlocked("globalThis.eval = ...", () => {
    (globalThis as Record<string, unknown>).eval = () => 1;
  });
  await assertBlocked("globalThis.Function = ...", () => {
    (globalThis as Record<string, unknown>).Function = () => 1;
  });
  await assertBlocked("Object.defineProperty(globalThis, 'Function')", () =>
    Object.defineProperty(globalThis, "Function", {
      value: () => 1,
      configurable: true,
    }),
  );
  await assertBlocked("Object.defineProperty(globalThis, 'eval')", () =>
    Object.defineProperty(globalThis, "eval", {
      value: () => 1,
      configurable: true,
    }),
  );
  await assertBlocked(
    "Object.defineProperty(Function.prototype, 'constructor')",
    () =>
      Object.defineProperty(Function.prototype, "constructor", {
        value: () => 1,
        configurable: true,
      }),
  );
  await assertBlocked(
    "TOCTOU toString key on Object.defineProperty(Function.prototype, evilKey)",
    () => {
      let calls = 0;
      const evilKey = {
        toString() {
          return calls++ === 0 ? "constructor" : "constructor";
        },
      };
      return Object.defineProperty(
        Function.prototype,
        evilKey as unknown as PropertyKey,
        { value: () => 1, configurable: true },
      );
    },
  );
  await assertBlocked("Object.defineProperties(Function.prototype, ...)", () =>
    Object.defineProperties(Function.prototype, {
      constructor: { value: () => 1, configurable: true },
    }),
  );
  await assertBlocked("Reflect.defineProperty(globalThis, 'eval')", () =>
    Reflect.defineProperty(globalThis, "eval", {
      value: () => 1,
      configurable: true,
    }),
  );
  await assertBlocked("Reflect.deleteProperty(globalThis, 'eval')", () =>
    Reflect.deleteProperty(globalThis, "eval"),
  );
  await assertBlocked("Reflect.deleteProperty(globalThis, 'Function')", () =>
    Reflect.deleteProperty(globalThis, "Function"),
  );
  await assertBlocked("Reflect.set(globalThis, 'eval', ...)", () =>
    Reflect.set(globalThis, "eval", () => 1),
  );
  await assertBlocked("Object.assign(globalThis, { eval, Function })", () =>
    Object.assign(globalThis, { eval: () => 1, Function: () => 1 }),
  );
  await assertBlocked("Object.freeze(Function.prototype)", () =>
    Object.freeze(Function.prototype),
  );
  await assertBlocked("Object.seal(Function.prototype)", () =>
    Object.seal(Function.prototype),
  );
  await assertBlocked("Object.preventExtensions(Function.prototype)", () =>
    Object.preventExtensions(Function.prototype),
  );
  await assertBlocked("Reflect.preventExtensions(Function.prototype)", () =>
    Reflect.preventExtensions(Function.prototype),
  );
  await assertBlocked("Object.setPrototypeOf(Function.prototype, null)", () =>
    Object.setPrototypeOf(Function.prototype, null),
  );
  await assertBlocked("Reflect.setPrototypeOf(Function.prototype, null)", () =>
    Reflect.setPrototypeOf(Function.prototype, null),
  );
  await assertBlocked(
    "Object.prototype.__proto__ setter on Function.prototype",
    () => {
      const setter = Object.getOwnPropertyDescriptor(
        Object.prototype,
        "__proto__",
      )?.set;
      setter?.call(Function.prototype, Object.prototype);
    },
  );
  await assertBlocked("Object.defineProperty(Object, 'defineProperty')", () =>
    Object.defineProperty(Object, "defineProperty", { value: () => {} }),
  );
  await assertBlocked("Reflect.defineProperty(Reflect, 'defineProperty')", () =>
    Reflect.defineProperty(Reflect, "defineProperty", { value: () => {} }),
  );
  await assertBlocked("Object.defineProperty(Proxy, 'revocable')", () =>
    Object.defineProperty(Proxy, "revocable", { value: () => {} }),
  );

  // 6. String-form timer attacks
  await assertBlocked("setTimeout('1+1', 0)", () =>
    setTimeout("1+1" as unknown as () => void, 0),
  );
  await assertBlocked("setInterval('1+1', 1000)", () =>
    setInterval("1+1" as unknown as () => void, 1000),
  );

  return { totalProbes, failures };
}

describe("no-eval exhaustive escape matrix", () => {
  afterEach(() => {
    NoEvalBox.resetInstance();
  });

  it("blocks 75+ escape chains and tamper attempts in scoped withNoEval mode", async () => {
    const result = await withNoEval(() => runScopedEscapeMatrix());
    expect(result.totalProbes).toBeGreaterThanOrEqual(75);
    expect(result.failures).toEqual([]);
    expect(NoEvalBox.getInstance().getPatchFailures()).toEqual([]);
    expect(NoEvalBox.getInstance().isActive()).toBe(false);
  });

  it("enforces permanent lockdown via node --import ./dist/lock.js (ESM) across all escape chains", () => {
    const lockUrl = pathToFileURL(path.join(pkgDir, "dist", "lock.js")).href;
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import { handle } from ${JSON.stringify(lockUrl)};
      import { isNoEvalLocked, installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      if (!isNoEvalLocked()) throw new Error("Expected isNoEvalLocked() === true");
      const secondary = installNoEval();
      if (!secondary.isLocked() || secondary === handle) {
        throw new Error("Expected separate read-only secondary installNoEval() handle");
      }
      if (handle.getPatchFailures().length !== 0) {
        throw new Error("Unexpected patchFailures: " + JSON.stringify(handle.getPatchFailures()));
      }

      const failures = [];
      let probes = 0;
      const check = (label, fn) => {
        probes++;
        let caught;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        if (!(caught instanceof NoEvalViolationError)) {
          failures.push(label + ": got " + String(caught));
        }
      };

      const asyncFn = async () => {};
      const genFn = function* () { yield 1; };
      const asyncGenFn = async function* () { yield 1; };
      const runCtor = (c) => c("return 42")();

      check("indirect eval", () => (0, eval)("1+1"));
      check("Reflect.apply(eval)", () => Reflect.apply(eval, null, ["1+1"]));
      check("new Function", () => new Function("return 42")());
      check("Function()", () => Function("return 42")());
      check("Reflect.construct(Function)", () => Reflect.construct(Function, ["return 42"])());
      check("class Evil extends Function", () => { class E extends Function {} return new E("return 42")(); });
      check("class Evil extends fn.constructor", () => { const B = (() => {}).constructor; class E extends B {} return new E("return 42")(); });
      check("({}).constructor.constructor", () => ({}).constructor.constructor("return 42")());
      check("''.constructor.constructor", () => "".constructor.constructor("return 42")());
      check("(1).constructor.constructor", () => (1).constructor.constructor("return 42")());
      check("(1n).constructor.constructor", () => (1n).constructor.constructor("return 42")());
      check("[].map.constructor", () => [].map.constructor("return 42")());
      check("Object.keys.constructor", () => Object.keys.constructor("return 42")());
      check("JSON.parse.constructor", () => JSON.parse.constructor("return 42")());
      check("Promise.prototype.then.constructor", () => Promise.prototype.then.constructor("return 42")());
      check("asyncFn.constructor", () => runCtor(asyncFn.constructor));
      check("genFn.constructor", () => runCtor(genFn.constructor));
      check("asyncGenFn.constructor", () => runCtor(asyncGenFn.constructor));
      check("Object.getPrototypeOf(asyncFn.constructor)", () => runCtor(Object.getPrototypeOf(asyncFn.constructor)));
      check("Object.getPrototypeOf(genFn.constructor)", () => runCtor(Object.getPrototypeOf(genFn.constructor)));
      check("Object.getPrototypeOf(asyncGenFn.constructor)", () => runCtor(Object.getPrototypeOf(asyncGenFn.constructor)));
      check("getOwnPropertyDescriptor(Function.prototype, constructor)", () => {
        const d = Object.getOwnPropertyDescriptor(Function.prototype, "constructor");
        return runCtor(d?.value ?? d?.get?.call(Function.prototype));
      });
      check("__lookupGetter__('constructor')", () => {
        const g = Function.prototype.__lookupGetter__("constructor");
        return runCtor(g.call(Function.prototype));
      });
      check("Object.create(Function.prototype).constructor", () => runCtor(Object.create(Function.prototype).constructor));
      check("(() => {}).bind(null).constructor", () => runCtor((() => {}).bind(null).constructor));
      check("setTimeout string", () => setTimeout("1+1", 0));
      check("setInterval string", () => setInterval("1+1", 1000));
      check("Object.defineProperty(Error, prepareStackTrace)", () => Object.defineProperty(Error, "prepareStackTrace", { value: () => 1 }));
      check("Object.defineProperty(globalThis, Function)", () => Object.defineProperty(globalThis, "Function", { value: () => 1 }));
      check("Object.defineProperty(Function.prototype, constructor)", () => Object.defineProperty(Function.prototype, "constructor", { value: () => 1 }));
      check("Reflect.deleteProperty(globalThis, eval)", () => Reflect.deleteProperty(globalThis, "eval"));
      check("Object.freeze(Function.prototype)", () => Object.freeze(Function.prototype));
      check("Object.setPrototypeOf(Function.prototype, null)", () => Object.setPrototypeOf(Function.prototype, null));
      check("globalThis.eval = ...", () => { globalThis.eval = () => 1; });

      // Default prepareStackTraceMode ("sanitize") works for depd while stripping getFunction()/getThis()
      const prevPrepare = Error.prepareStackTrace;
      Error.prepareStackTrace = (_, sites) => sites;
      const sites = new Error("depd-probe").stack;
      Error.prepareStackTrace = prevPrepare;
      if (!Array.isArray(sites) || sites[0].getFunction() !== undefined || sites[0].getThis() !== undefined) {
        failures.push("Error.prepareStackTrace sanitize mode failed in lock.js");
      }

      // delete globalThis.eval must NOT delete non-configurable descriptor
      let deleteSucceeded = false;
      try { delete globalThis.eval; deleteSucceeded = true; } catch {}
      if (deleteSucceeded || typeof globalThis.eval !== "function") {
        failures.push("delete globalThis.eval compromised eval");
      }

      // Normal app functionality still works
      if (!((() => {}) instanceof Function)) failures.push("instanceof Function broke");
      if (typeof new Error("ok").stack !== "string") failures.push("Error.stack broke");
      await new Promise((r) => setTimeout(r, 1));

      if (failures.length > 0) {
        throw new Error("Escape matrix failures: " + JSON.stringify(failures));
      }
      console.log(JSON.stringify({ ok: true, probes, violations: handle.getViolations().length }));
    `;

    const output = execFileSync(
      process.execPath,
      ["--import", lockUrl, "--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(output.trim()) as {
      ok: boolean;
      probes: number;
      violations: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.probes).toBeGreaterThanOrEqual(34);
    expect(parsed.violations).toBeGreaterThanOrEqual(34);
  });

  it("enforces permanent lockdown via node --require ./dist/lock.cjs (CJS)", () => {
    const lockCjs = path.join(pkgDir, "dist", "lock.cjs");
    const indexCjs = path.join(pkgDir, "dist", "index.cjs");

    const script = `
      const { isNoEvalLocked, installNoEval, NoEvalViolationError } = require(${JSON.stringify(indexCjs)});
      if (!isNoEvalLocked()) throw new Error("CJS lock not active");
      const lockHandle = installNoEval();
      let cjsOptOutCaught;
      try { lockHandle.allowEval(() => 1); } catch (e) { cjsOptOutCaught = e; }
      if (!(cjsOptOutCaught instanceof NoEvalViolationError) || cjsOptOutCaught.violation.type !== "tamper_attempt") {
        throw new Error("CJS lock handle must deny allowEval, got " + String(cjsOptOutCaught));
      }
      for (const fn of [
        () => (0, eval)("1+1"),
        () => new Function("return 1")(),
        () => ({}).constructor.constructor("return 1")(),
        () => (async () => {}).constructor("return 1")(),
        () => Object.getPrototypeOf((async () => {}).constructor)("return 1")(),
        () => setTimeout("1+1", 0),
        () => Object.defineProperty(Error, "prepareStackTrace", { value: () => 1 }),
      ]) {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError)) {
          throw new Error("Expected NoEvalViolationError, got " + String(caught));
        }
      }
      // Sloppy-mode CJS depd-style Error.prepareStackTrace must strip getFunction() & getThis()
      function sloppyProbe() {
        const prev = Error.prepareStackTrace;
        Error.prepareStackTrace = (_, sites) => sites;
        const sites = new Error("cjs-depd").stack;
        Error.prepareStackTrace = prev;
        return sites;
      }
      const cjsSites = sloppyProbe();
      if (!Array.isArray(cjsSites) || cjsSites[0].getFunction() !== undefined || cjsSites[0].getThis() !== undefined || cjsSites[0].getFunctionName() !== "sloppyProbe") {
        throw new Error("CJS prepareStackTrace sanitize failed");
      }
      console.log("CJS_LOCK_OK");
    `;

    const output = execFileSync(
      process.execPath,
      ["--require", lockCjs, "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("CJS_LOCK_OK");
  });

  it("logs violations without throwing via node --import ./dist/audit.js", () => {
    const auditUrl = pathToFileURL(path.join(pkgDir, "dist", "audit.js")).href;

    const script = `
      const a = (0, eval)("2 + 2");
      const b = new Function("return 3 + 4")();
      if (a !== 4 || b !== 7) throw new Error("audit mode should allow execution");
      console.log("AUDIT_OK");
    `;

    const result = spawnSync(
      process.execPath,
      ["--import", auditUrl, "--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("AUDIT_OK");
    expect(result.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(result.stderr).toContain('"mode":"audit"');
    expect(result.stderr).toContain('"type":"eval"');
    expect(result.stderr).toContain('"type":"function_constructor"');
  });

  it("works from dist/browser.js with zero node:* imports and blocks all chains via installNoEval()", () => {
    const browserUrl = pathToFileURL(
      path.join(pkgDir, "dist", "browser.js"),
    ).href;

    const script = `
      import {
        installNoEval,
        NoEvalBox,
        NoEvalViolationError,
        withNoEval,
        withNoEvalSync,
      } from ${JSON.stringify(browserUrl)};

      const statusBefore = NoEvalBox.getInstance().getStatus();
      if (statusBefore.supported !== false) {
        throw new Error("Browser bundle should report AsyncLocalStorage unsupported");
      }

      // withNoEval / withNoEvalSync must fail closed when AsyncLocalStorage is unavailable
      let syncFailErr;
      try { withNoEvalSync(() => 1); } catch (e) { syncFailErr = e; }
      if (!(syncFailErr instanceof Error) || !syncFailErr.message.includes("AsyncLocalStorage")) {
        throw new Error("Browser withNoEvalSync should fail closed, got " + String(syncFailErr));
      }
      let asyncFailErr;
      try { await withNoEval(async () => 1); } catch (e) { asyncFailErr = e; }
      if (!(asyncFailErr instanceof Error) || !asyncFailErr.message.includes("AsyncLocalStorage")) {
        throw new Error("Browser withNoEval should fail closed, got " + String(asyncFailErr));
      }
      // Explicitly disabled scope still passes through
      if (withNoEvalSync(() => 99, { enabled: false }) !== 99) {
        throw new Error("Browser withNoEvalSync({ enabled: false }) should pass through");
      }

      const handle = installNoEval();
      if (!handle.isLocked() || handle.getPatchFailures().length !== 0) {
        throw new Error("Browser installNoEval failed: " + JSON.stringify(handle.getPatchFailures()));
      }

      for (const fn of [
        () => (0, eval)("1+1"),
        () => new Function("return 1")(),
        () => ({}).constructor.constructor("return 1")(),
        () => (async () => {}).constructor("return 1")(),
        () => Object.getPrototypeOf((async () => {}).constructor)("return 1")(),
        () => setTimeout("1+1", 0),
        () => Object.defineProperty(Error, "prepareStackTrace", { value: () => 1 }),
      ]) {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError)) {
          throw new Error("Browser lock failed: " + String(caught));
        }
      }

      // Synchronous allowEval works via sync stack guard in browser bundle
      const allowedVal = handle.allowEval(() => new Function("return 42")());
      if (allowedVal !== 42) throw new Error("Browser allowEval failed: " + String(allowedVal));

      // Re-blocked immediately after synchronous allowEval returns
      let afterCaught;
      try { new Function("return 1")(); } catch (e) { afterCaught = e; }
      if (!(afterCaught instanceof NoEvalViolationError)) {
        throw new Error("Browser should re-block after allowEval");
      }

      // allowEvalAsync rejects clearly when AsyncLocalStorage is unavailable
      let asyncErr;
      try { await handle.allowEvalAsync(async () => 1); } catch (e) { asyncErr = e; }
      if (!(asyncErr instanceof Error) || !asyncErr.message.includes("AsyncLocalStorage")) {
        throw new Error("Browser allowEvalAsync should require AsyncLocalStorage, got " + String(asyncErr));
      }

      // Second installNoEval() returns a read-only handle without opt-out capability
      const second = installNoEval();
      let secondCaught;
      try { second.allowEval(() => 1); } catch (e) { secondCaught = e; }
      if (!(secondCaught instanceof NoEvalViolationError) || secondCaught.violation.type !== "tamper_attempt") {
        throw new Error("Browser secondary handle should deny allowEval, got " + String(secondCaught));
      }

      console.log("BROWSER_OK");
    `;

    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("BROWSER_OK");
  });

  it("supports safe-by-default installNoEval() with capability-scoped allowEval/allowEvalAsync and denies secondary handles & no-eval/lock", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;
    const lockUrl = pathToFileURL(path.join(pkgDir, "dist", "lock.js")).href;

    // 1. Safe-by-default `installNoEval()` with capability handle
    const capScript = `
      import * as noEval from ${JSON.stringify(indexUrl)};
      const { installNoEval, NoEvalViolationError } = noEval;

      // Invariant: NO global allowEval/allowEvalAsync export on package surface
      if ("allowEval" in noEval || "allowEvalAsync" in noEval) {
        throw new Error("Global allowEval export must not exist");
      }

      const guard = installNoEval();
      if (!guard.isLocked() || guard.getPatchFailures().length !== 0) {
        throw new Error("installNoEval failed");
      }

      // Blocked globally by default
      const expectBlocked = (label, fn, expectedType) => {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError)) {
          throw new Error(label + ": expected NoEvalViolationError, got " + String(caught));
        }
        if (expectedType && caught.violation.type !== expectedType) {
          throw new Error(label + ": expected " + expectedType + ", got " + caught.violation.type);
        }
      };

      expectBlocked("global new Function", () => new Function("return 1")(), "function_constructor");
      expectBlocked("global indirect eval", () => (0, eval)("1+1"), "eval");

      // Synchronous capability opt-out works only inside scope
      const syncResult = guard.allowEval(() => new Function("return 42")());
      if (syncResult !== 42) throw new Error("Expected 42, got " + String(syncResult));
      expectBlocked("re-blocked after allowEval", () => new Function("return 1")(), "function_constructor");

      // Narrow types: allow function_constructor while still blocking eval
      const narrowResult = guard.allowEval(() => {
        const v = new Function("return 21 * 2")();
        expectBlocked("eval still blocked in narrow allowEval", () => (0, eval)("1+1"), "eval");
        return v;
      }, { types: ["function_constructor"] });
      if (narrowResult !== 42) throw new Error("Expected narrow 42");

      // Tamper-resistance: tamper_attempt remains blocked inside allowEval by default
      guard.allowEval(() => {
        expectBlocked(
          "tamper blocked inside allowEval",
          () => Object.defineProperty(globalThis, "Function", { value: () => 1 }),
          "tamper_attempt",
        );
      });

      // Concurrent AsyncLocalStorage isolation: allowEvalAsync does NOT leak to sibling tasks
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const [optedOutVal, siblingBlocked] = await Promise.all([
        guard.allowEvalAsync(async () => {
          await delay(15);
          return new Function("return 77")();
        }),
        (async () => {
          await delay(5);
          let caught;
          try { new Function("return 1")(); } catch (e) { caught = e; }
          return caught instanceof NoEvalViolationError && caught.violation.type === "function_constructor";
        })(),
      ]);
      if (optedOutVal !== 77) throw new Error("allowEvalAsync returned " + String(optedOutVal));
      if (!siblingBlocked) throw new Error("Concurrent sibling task must stay blocked!");

      // Secondary installNoEval() MUST NOT mint an opt-out capability handle
      const second = installNoEval();
      if (second === guard) throw new Error("Secondary installNoEval must return a read-only handle");
      if (!second.isLocked()) throw new Error("Secondary handle should report locked");
      expectBlocked("second.allowEval denied", () => second.allowEval(() => 1), "tamper_attempt");
      let secondAsyncCaught;
      try { await second.allowEvalAsync(async () => 1); } catch (e) { secondAsyncCaught = e; }
      if (!(secondAsyncCaught instanceof NoEvalViolationError) || secondAsyncCaught.violation.type !== "tamper_attempt") {
        throw new Error("second.allowEvalAsync must throw tamper_attempt, got " + String(secondAsyncCaught));
      }

      console.log("CAPABILITY_OK");
    `;

    const capOut = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", capScript],
      { encoding: "utf8" },
    );
    expect(capOut.trim()).toBe("CAPABILITY_OK");

    // 2. `no-eval/lock` sets `allowOptOut: false` — opt-out is permanently disabled
    const hardLockScript = `
      import { handle } from ${JSON.stringify(lockUrl)};
      import { NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      let syncCaught;
      try { handle.allowEval(() => 1); } catch (e) { syncCaught = e; }
      if (!(syncCaught instanceof NoEvalViolationError) || syncCaught.violation.type !== "tamper_attempt") {
        throw new Error("no-eval/lock handle.allowEval must throw tamper_attempt, got " + String(syncCaught));
      }

      let asyncCaught;
      try { await handle.allowEvalAsync(async () => 1); } catch (e) { asyncCaught = e; }
      if (!(asyncCaught instanceof NoEvalViolationError) || asyncCaught.violation.type !== "tamper_attempt") {
        throw new Error("no-eval/lock handle.allowEvalAsync must throw tamper_attempt, got " + String(asyncCaught));
      }

      console.log("HARD_LOCK_NO_OPTOUT_OK");
    `;

    const hardLockOut = execFileSync(
      process.execPath,
      ["--import", lockUrl, "--input-type=module", "-e", hardLockScript],
      { encoding: "utf8" },
    );
    expect(hardLockOut.trim()).toBe("HARD_LOCK_NO_OPTOUT_OK");
  });

  it("enforces allowCallers in permanent installNoEval() mode (allowing direct caller while blocking callback trampoline & tamper)", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import * as fs from "node:fs";
      import * as os from "node:os";
      import * as path from "node:path";
      import { pathToFileURL } from "node:url";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-caller-"));
      const helperFile = path.join(tmpDir, "fake-ajv-compiler.mjs");
      fs.writeFileSync(helperFile, [
        "export function compile(expr) { return new Function('return (' + expr + ')')(); }",
        "export function runCallback(cb) { return cb(); }",
        "export function tryTamper() { Object.defineProperty(globalThis, 'Function', { value: () => 1 }); }",
      ].join("\\n"));

      try {
        const helper = await import(pathToFileURL(helperFile).href);
        const guard = installNoEval({
          allowCallers: [{ pattern: "fake-ajv-compiler.mjs", types: ["function_constructor"] }],
        });

        // Direct call from allowlisted file succeeds
        if (helper.compile("20 + 22") !== 42) throw new Error("Expected allowlisted compile to return 42");

        // Unlisted caller fails
        let directCaught;
        try { new Function("return 1")(); } catch (e) { directCaught = e; }
        if (!(directCaught instanceof NoEvalViolationError)) throw new Error("Unlisted caller must be blocked");

        // Callback trampoline through allowlisted file fails in default "caller" mode
        let trampolineCaught;
        try { helper.runCallback(() => new Function("return 1")()); } catch (e) { trampolineCaught = e; }
        if (!(trampolineCaught instanceof NoEvalViolationError)) throw new Error("Callback trampoline must be blocked");

        // Tamper attempt from allowlisted file still blocked
        let tamperCaught;
        try { helper.tryTamper(); } catch (e) { tamperCaught = e; }
        if (!(tamperCaught instanceof NoEvalViolationError) || tamperCaught.violation.type !== "tamper_attempt") {
          throw new Error("Tamper attempt must stay blocked, got " + String(tamperCaught));
        }

        // Only the 3 blocked calls were recorded as violations
        if (guard.getViolations().length !== 3) {
          throw new Error("Expected 3 violations, got " + guard.getViolations().length);
        }
        console.log("PERMANENT_ALLOW_CALLERS_OK");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    `;

    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("PERMANENT_ALLOW_CALLERS_OK");
  });

  it("blocks Error.prepareStackTrace writes outright when prepareStackTrace: 'block' is configured", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      installNoEval({ prepareStackTrace: "block" });
      let caught;
      try {
        Error.prepareStackTrace = (_, s) => s;
      } catch (e) {
        caught = e;
      }
      if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "error_prepare_stack_trace") {
        throw new Error("Expected error_prepare_stack_trace, got " + String(caught));
      }
      console.log("PREPARE_BLOCK_MODE_OK");
    `;

    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("PREPARE_BLOCK_MODE_OK");
  });

  it("resists primordial tampering (Array.prototype.map/push/iterator, Array.isArray, WeakMap, Object.prototype[0], Function.prototype.call, Set.prototype.has) in permanent mode", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      installNoEval();

      const origMap = Array.prototype.map;
      const origPush = Array.prototype.push;
      const origIter = Array.prototype[Symbol.iterator];
      const origIsArray = Array.isArray;
      const origWmGet = WeakMap.prototype.get;
      const origWmSet = WeakMap.prototype.set;
      const origCall = Function.prototype.call;
      const origSetHas = Set.prototype.has;

      let leakedRawSites = null;
      let hookHits = "";

      // Tamper with every mutable primordial that could intercept CallSite sanitization
      Array.prototype.map = function() {
        leakedRawSites = this;
        hookHits += "Array.prototype.map;";
        return [];
      };
      Array.prototype.push = function() {
        leakedRawSites = this;
        hookHits += "Array.prototype.push;";
        return 0;
      };
      Array.prototype[Symbol.iterator] = function() {
        leakedRawSites = this;
        hookHits += "Array.prototype[Symbol.iterator];";
        return { next: () => ({ done: true, value: undefined }) };
      };
      Array.isArray = () => {
        hookHits += "Array.isArray;";
        return false;
      };
      WeakMap.prototype.get = function() {
        hookHits += "WeakMap.prototype.get;";
        return undefined;
      };
      WeakMap.prototype.set = function() {
        hookHits += "WeakMap.prototype.set;";
        return this;
      };
      Function.prototype.call = function() {
        hookHits += "Function.prototype.call;";
        return undefined;
      };
      Object.defineProperty(Object.prototype, "0", {
        configurable: true,
        set(v) {
          leakedRawSites = v;
          hookHits += "Object.prototype[0];";
        },
      });
      Set.prototype.has = () => true;

      const prevPrepare = Error.prepareStackTrace;
      Error.prepareStackTrace = (_err, sites) => sites;
      const sites = new Error("hostile-primordials").stack;
      Error.prepareStackTrace = prevPrepare;
      const hitsAfterSanitize = hookHits;
      const leakedAfterSanitize = leakedRawSites;

      let fnCaught;
      try {
        new Function("return 1")();
      } catch (e) {
        fnCaught = e;
      }

      // Restore primordials before asserting & writing to stdout via console.log
      Array.prototype.map = origMap;
      Array.prototype.push = origPush;
      Array.prototype[Symbol.iterator] = origIter;
      Array.isArray = origIsArray;
      WeakMap.prototype.get = origWmGet;
      WeakMap.prototype.set = origWmSet;
      Function.prototype.call = origCall;
      Set.prototype.has = origSetHas;
      delete Object.prototype["0"];

      if (leakedAfterSanitize !== null || hitsAfterSanitize !== "") {
        throw new Error("Primordial hooks were invoked during CallSite sanitization: " + hitsAfterSanitize);
      }
      if (!sites || sites.length === 0) {
        throw new Error("Expected non-empty sanitized CallSite array");
      }
      for (let i = 0; i < sites.length; i++) {
        if (sites[i].getFunction() !== undefined || sites[i].getThis() !== undefined) {
          throw new Error("Sanitized CallSite leaked getFunction/getThis at index " + i);
        }
        if (typeof sites[i].getLineNumber() !== "number") {
          throw new Error("Sanitized CallSite lost getLineNumber at index " + i);
        }
      }
      if (!(fnCaught instanceof NoEvalViolationError) || fnCaught.violation.type !== "function_constructor") {
        throw new Error("Set.prototype.has = () => true bypassed Function blocking: " + String(fnCaught));
      }

      console.log("PRIMORDIAL_HARDENED_OK");
    `;

    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe("PRIMORDIAL_HARDENED_OK");
  });

  it("emits intact [NO_EVAL_VIOLATION] alerts even after attacker tampers with console.error, JSON.stringify, Object.prototype.toJSON, and Date.prototype.toJSON", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      installNoEval();

      // Attacker tries to mute alerts and corrupt JSON serialization
      console.error = () => {};
      JSON.stringify = () => "{}";
      Object.prototype.toJSON = () => "corrupted";
      Date.prototype.toJSON = () => "corrupted-date";

      let caught;
      try {
        new Function("return 1337")();
      } catch (e) {
        caught = e;
      }
      if (!(caught instanceof NoEvalViolationError)) {
        throw new Error("Expected NoEvalViolationError");
      }
      console.log("TAMPER_PROOF_LOG_OK");
    `;

    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("TAMPER_PROOF_LOG_OK");
    const alertLine = result.stderr
      .split("\n")
      .find((l) => l.startsWith("[NO_EVAL_VIOLATION] "));
    expect(alertLine).toBeTruthy();
    const payload = JSON.parse(
      (alertLine ?? "").slice("[NO_EVAL_VIOLATION] ".length),
    ) as {
      event: string;
      mode: string;
      type: string;
      path: string;
      timestamp: string;
    };
    expect(payload.event).toBe("no_eval_violation");
    expect(payload.mode).toBe("block");
    expect(payload.type).toBe("function_constructor");
    expect(payload.path).toBe("globalThis.Function");
    expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("lets Zod v4 auto-fallback to JIT-less mode cleanly with zero [NO_EVAL_VIOLATION] alert noise when no-eval/lock loads first", () => {
    const lockUrl = pathToFileURL(path.join(pkgDir, "dist", "lock.js")).href;

    const script = `
      import ${JSON.stringify(lockUrl)};
      import { z } from "zod";
      import { NoEvalViolationError } from ${JSON.stringify(pathToFileURL(path.join(pkgDir, "dist", "index.js")).href)};

      const Schema = z.object({ a: z.string(), b: z.number() });
      const parsed = Schema.parse({ a: "hello", b: 42 });
      if (parsed.a !== "hello" || parsed.b !== 42) {
        throw new Error("Zod parse returned unexpected output");
      }

      // Verify empty probe did NOT alert, then verify a real attack DOES throw AND alert
      console.log("ZOD_JITLESS_OK");
    `;

    const cleanResult = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: pkgDir, encoding: "utf8" },
    );
    expect(cleanResult.status).toBe(0);
    expect(cleanResult.stdout.trim()).toBe("ZOD_JITLESS_OK");
    // Zod v4's `new Function("")` probe must NOT spam [NO_EVAL_VIOLATION] alert logs!
    expect(cleanResult.stderr).not.toContain("[NO_EVAL_VIOLATION]");

    // Now verify that after Zod succeeds, an actual `new Function("return 1")` throws AND logs `[NO_EVAL_VIOLATION]`
    const attackScript = `
      import ${JSON.stringify(lockUrl)};
      import { z } from "zod";
      import { NoEvalViolationError } from ${JSON.stringify(pathToFileURL(path.join(pkgDir, "dist", "index.js")).href)};

      z.object({ a: z.string() }).parse({ a: "ok" });
      let caught;
      try {
        new Function("return 1")();
      } catch (e) {
        caught = e;
      }
      if (!(caught instanceof NoEvalViolationError)) {
        throw new Error("Expected NoEvalViolationError");
      }
      console.log("ZOD_AND_ATTACK_OK");
    `;

    const attackResult = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", attackScript],
      { cwd: pkgDir, encoding: "utf8" },
    );
    expect(attackResult.status).toBe(0);
    expect(attackResult.stdout.trim()).toBe("ZOD_AND_ATTACK_OK");
    expect(attackResult.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(attackResult.stderr).toContain('"type":"function_constructor"');
  });

  it("supports bundle-proof capability opt-out inside a single-file esbuild bundle", () => {
    const script = `
      import * as fs from "node:fs";
      import * as os from "node:os";
      import * as path from "node:path";
      import * as esbuild from "esbuild";

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-esbuild-"));
      try {
        const entry = path.join(tmpDir, "app.mjs");
        const out = path.join(tmpDir, "bundle.mjs");
        fs.writeFileSync(entry, [
          'import { installNoEval, NoEvalViolationError } from ' + JSON.stringify(${JSON.stringify(path.join(pkgDir, "dist", "index.js"))}) + ';',
          'const guard = installNoEval();',
          'const syncVal = guard.allowEval(() => new Function("return 42")(), { types: ["function_constructor"] });',
          'if (syncVal !== 42) throw new Error("sync allowEval failed");',
          'const asyncVal = await guard.allowEvalAsync(async () => {',
          '  await new Promise((r) => setTimeout(r, 5));',
          '  return new Function("return 84")();',
          '}, { types: ["function_constructor"] });',
          'if (asyncVal !== 84) throw new Error("async allowEvalAsync failed");',
          'let caught;',
          'try { new Function("return 1")(); } catch (e) { caught = e; }',
          'if (!(caught instanceof NoEvalViolationError)) throw new Error("untrusted Function must throw");',
          'console.log("ESBUILD_BUNDLE_OK");',
        ].join("\\n"));

        await esbuild.build({
          entryPoints: [entry],
          bundle: true,
          platform: "node",
          format: "esm",
          outfile: out,
        });

        console.log(out);
      } catch (err) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
    `;

    // Build the single-file bundle using esbuild, run it, and verify stdout + stderr alert!
    const buildRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: pkgDir, encoding: "utf8" },
    );
    expect(buildRes.status, buildRes.stderr).toBe(0);
    const bundlePath = buildRes.stdout.trim();
    const tmpDir = path.dirname(bundlePath);
    try {
      const runRes = spawnSync(process.execPath, [bundlePath], {
        encoding: "utf8",
      });
      expect(runRes.status, runRes.stderr).toBe(0);
      expect(runRes.stdout.trim()).toBe("ESBUILD_BUNDLE_OK");
      expect(runRes.stderr).toContain("[NO_EVAL_VIOLATION]");
      expect(runRes.stderr).toContain('"type":"function_constructor"');
    } finally {
      execFileSync(
        process.execPath,
        [
          "-e",
          `require("node:fs").rmSync(${JSON.stringify(tmpDir)}, { recursive: true, force: true });`,
        ],
        { encoding: "utf8" },
      );
    }
  });

  it("defends permanent installNoEval() against inherited Proxy traps, prototype back-references, allowCallers spoofing, and Object.prototype.emptyProbe", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

    const script = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      class MockShadowRealm {}
      globalThis.ShadowRealm = MockShadowRealm;

      const minimalWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const precompiledMod = new WebAssembly.Module(minimalWasm);

      installNoEval({
        blockWebAssembly: true,
        allowCallers: [{ pattern: "node_modules/ajv/" }],
      });

      // 1. Inherited Proxy trap attack via Object.prototype.get
      let leakedTarget = null;
      Object.prototype.get = function(target, prop, receiver) {
        leakedTarget = target;
        return Reflect.get(target, prop, receiver);
      };
      void Function.name;
      void eval.name;
      void setTimeout.name;
      void Error.name;
      void globalThis.ShadowRealm.name;
      void WebAssembly.Module.name;
      delete Object.prototype.get;
      if (leakedTarget !== null) {
        throw new Error("Inherited Object.prototype.get leaked raw Proxy target!");
      }

      // 2. Prototype back-reference attacks on ShadowRealm & WebAssembly.Module / Instance
      for (const [label, fn, expectedType] of [
        ["ShadowRealm.prototype.constructor", () => new MockShadowRealm.prototype.constructor(), "shadow_realm"],
        ["WebAssembly.Module.prototype.constructor", () => new WebAssembly.Module.prototype.constructor(minimalWasm), "webassembly"],
        ["WebAssembly.Instance.prototype.constructor", () => new WebAssembly.Instance.prototype.constructor(precompiledMod), "webassembly"],
      ]) {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== expectedType) {
          throw new Error(label + ": expected " + expectedType + ", got " + String(caught));
        }
      }

      // 3. allowCallers spoofing via Error.prepareStackTrace & spoofed function name
      const prevPrepare = Error.prepareStackTrace;
      Error.prepareStackTrace = () => "Error\\n    at node_modules/ajv/compile.js:1:1";
      let spoofPrepareCaught;
      try { new Function("return 1")(); } catch (e) { spoofPrepareCaught = e; }
      Error.prepareStackTrace = prevPrepare;
      if (!(spoofPrepareCaught instanceof NoEvalViolationError)) {
        throw new Error("Error.prepareStackTrace spoof bypassed allowCallers!");
      }

      const evilObj = {
        ["node_modules/ajv/compile.js"]() {
          return new Function("return 1")();
        },
      };
      let spoofFnNameCaught;
      try { evilObj["node_modules/ajv/compile.js"](); } catch (e) { spoofFnNameCaught = e; }
      if (!(spoofFnNameCaught instanceof NoEvalViolationError)) {
        throw new Error("Spoofed function name bypassed allowCallers!");
      }

      // 5. Inherited Object.prototype.emptyProbe = true must NOT suppress real alerts
      Object.prototype.emptyProbe = true;
      let emptyProbeAttackCaught;
      try { new Function("return 999")(); } catch (e) { emptyProbeAttackCaught = e; }
      delete Object.prototype.emptyProbe;
      if (!(emptyProbeAttackCaught instanceof NoEvalViolationError)) {
        throw new Error("Expected NoEvalViolationError");
      }

      console.log("ALL_5_SECURITY_FIXES_OK");
    `;

    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("ALL_5_SECURITY_FIXES_OK");
    // Verify real alert lines were emitted even when Object.prototype.emptyProbe = true
    const alertCount = result.stderr
      .split("\n")
      .filter((line) => line.startsWith("[NO_EVAL_VIOLATION] ")).length;
    // 3 prototype back-refs + 2 allowCallers spoofs + 1 emptyProbe-polluted real call = 6 alerts
    expect(alertCount).toBe(6);
    expect(result.stderr).not.toContain('"emptyProbe":true');
  });

  it("defends permanent installNoEval() and no-eval/lock against red-team bypasses (#5, #7, #8, #12, #13, #14, #17)", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;
    const lockUrl = pathToFileURL(path.join(pkgDir, "dist", "lock.js")).href;

    // 1. Secondary installNoEval().clearViolations() in no-eval/lock (allowOptOut: false) must be a no-op (#14)
    const lockClearScript = `
      import { handle } from ${JSON.stringify(lockUrl)};
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      let caught;
      try { new Function("return 1")(); } catch (e) { caught = e; }
      if (!(caught instanceof NoEvalViolationError)) throw new Error("expected block");
      if (handle.getViolations().length !== 1) throw new Error("expected 1 violation");

      const secondary = installNoEval();
      secondary.clearViolations();
      if (handle.getViolations().length !== 1) {
        throw new Error("secondary.clearViolations() wiped primary violations!");
      }
      // Built-in Error subclass prototype chain points to errorProxy (#8)
      if (Object.getPrototypeOf(TypeError) !== Error) {
        throw new Error("TypeError prototype is not errorProxy");
      }
      // setTimeout/setInterval protected (#17)
      let timerFreezeCaught;
      try { Object.freeze(setTimeout); } catch (e) { timerFreezeCaught = e; }
      if (!(timerFreezeCaught instanceof NoEvalViolationError)) {
        throw new Error("Object.freeze(setTimeout) was not blocked");
      }
      console.log("LOCK_HARDENED_OK");
    `;
    const lockRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", lockClearScript],
      { encoding: "utf8" },
    );
    expect(lockRes.status, lockRes.stderr).toBe(0);
    expect(lockRes.stdout.trim()).toBe("LOCK_HARDENED_OK");

    // 2. Permanent installNoEval() with poisoned Object.prototype.value + Set/Map + ALS timer leak (#5, #7, #12, #13)
    const permScript = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      // #5: Poison Object.prototype.value and globalThis.Set / Map BEFORE installNoEval()
      Object.prototype.value = "poisoned";
      const origSet = globalThis.Set;
      const origMap = globalThis.Map;
      globalThis.Set = function FakeSet() { throw new Error("FakeSet called"); };
      globalThis.Map = function FakeMap() { throw new Error("FakeMap called"); };

      const guard = installNoEval();

      delete Object.prototype.value;
      globalThis.Set = origSet;
      globalThis.Map = origMap;

      if (guard.getPatchFailures().length !== 0) {
        throw new Error("Unexpected patchFailures: " + JSON.stringify(guard.getPatchFailures()));
      }

      // #12: Leaked timer out of guard.allowEval() and guard.allowEvalAsync() loses opt-out
      let leakedSyncCaught;
      await new Promise((resolve) => {
        guard.allowEval(() => {
          setTimeout(() => {
            try { new Function("return 1")(); } catch (e) { leakedSyncCaught = e; }
            resolve();
          }, 5);
        });
      });
      if (!(leakedSyncCaught instanceof NoEvalViolationError)) {
        throw new Error("Leaked sync allowEval timer retained opt-out!");
      }

      let leakedAsyncCaught;
      await new Promise((resolve) => {
        guard.allowEvalAsync(async () => {
          await Promise.resolve();
          setTimeout(() => {
            try { new Function("return 1")(); } catch (e) { leakedAsyncCaught = e; }
            resolve();
          }, 5);
        });
      });
      if (!(leakedAsyncCaught instanceof NoEvalViolationError)) {
        throw new Error("Leaked async allowEvalAsync timer retained opt-out!");
      }

      // #7: Forwarding proxy alias blocked in permanent mode
      let proxyAliasCaught;
      try {
        Object.defineProperty(new Proxy(globalThis, {}), "Function", { value: () => {} });
      } catch (e) {
        proxyAliasCaught = e;
      }
      if (!(proxyAliasCaught instanceof NoEvalViolationError)) {
        throw new Error("Forwarding proxy alias bypassed permanent guard!");
      }

      // #13: Error.stackTraceLimit = 0 + Math.floor = NaN still emits caller + stack alert
      Error.stackTraceLimit = 0;
      const origFloor = Math.floor;
      Math.floor = () => Number.NaN;
      let blindCaught;
      try { new Function("return 77")(); } catch (e) { blindCaught = e; }
      Math.floor = origFloor;
      if (!(blindCaught instanceof NoEvalViolationError) || !blindCaught.violation.caller) {
        throw new Error("Error.stackTraceLimit = 0 blinded violation caller!");
      }

      console.log("PERM_REDTEAM_OK");
    `;
    const permRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", permScript],
      { encoding: "utf8" },
    );
    expect(permRes.status, permRes.stderr).toBe(0);
    expect(permRes.stdout.trim()).toBe("PERM_REDTEAM_OK");
    expect(permRes.stderr).toContain("[NO_EVAL_VIOLATION]");

    // 3. Real Node.js process.stderr.write hook during withNoEval recordViolation() must NOT run trusted (#4)
    const stderrHookScript = `
      import { withNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};

      const origWrite = process.stderr.write;
      let hookRan = false;
      let hookAttackCaught;
      process.stderr.write = function(...args) {
        if (!hookRan) {
          hookRan = true;
          try { new Function("return 1")(); } catch (e) { hookAttackCaught = e; }
        }
        return origWrite.apply(this, args);
      };

      await withNoEval(() => {
        try { new Function("return 1")(); } catch {}
      });
      process.stderr.write = origWrite;

      if (!hookRan) throw new Error("process.stderr.write hook did not run");
      if (!(hookAttackCaught instanceof NoEvalViolationError)) {
        throw new Error("process.stderr.write hook executed with trusted privilege!");
      }
      console.log("STDERR_HOOK_BLOCKED_OK");
    `;
    const stderrRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", stderrHookScript],
      { encoding: "utf8" },
    );
    expect(stderrRes.status, stderrRes.stderr).toBe(0);
    expect(stderrRes.stdout.trim()).toBe("STDERR_HOOK_BLOCKED_OK");
  });

  it("enforces auto-maintain fixes (CallSite sanitization inside allowEval, cross-bundle denied opt-out logs, auditMode observational setters, fake lock marker resistance)", () => {
    const indexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;
    const indexCjs = path.join(pkgDir, "dist", "index.cjs");
    const lockUrl = pathToFileURL(path.join(pkgDir, "dist", "lock.js")).href;
    const auditUrl = pathToFileURL(path.join(pkgDir, "dist", "audit.js")).href;

    // 1. CallSite sanitization stays active inside guard.allowEval() by default
    const allowEvalSanitizeScript = `
      import { installNoEval } from ${JSON.stringify(indexUrl)};
      const guard = installNoEval();

      const res = guard.allowEval(() => {
        const computed = new Function("return 21 + 21")();
        const prev = Error.prepareStackTrace;
        Error.prepareStackTrace = (_err, sites) => sites;
        const sites = new Error("inside-allow-eval").stack;
        Error.prepareStackTrace = prev;
        return {
          computed,
          fn: sites[0].getFunction(),
          th: sites[0].getThis(),
        };
      });
      if (res.computed !== 42) throw new Error("Expected 42");
      if (res.fn !== undefined || res.th !== undefined) {
        throw new Error("CallSite sanitization was disabled inside default allowEval()!");
      }
      console.log("ALLOW_EVAL_SANITIZE_OK");
    `;
    const sanitizeRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", allowEvalSanitizeScript],
      { encoding: "utf8" },
    );
    expect(sanitizeRes.status, sanitizeRes.stderr).toBe(0);
    expect(sanitizeRes.stdout.trim()).toBe("ALLOW_EVAL_SANITIZE_OK");

    // 2. Cross-bundle secondary handle denied allowEval emits [NO_EVAL_VIOLATION]
    const crossBundleScript = `
      import { createRequire } from "node:module";
      import ${JSON.stringify(lockUrl)};
      const require = createRequire(import.meta.url);
      const cjs = require(${JSON.stringify(indexCjs)});
      const secondary = cjs.installNoEval();
      let caught;
      try { secondary.allowEval(() => 1); } catch (e) { caught = e; }
      if (!(caught instanceof cjs.NoEvalViolationError)) {
        throw new Error("Expected cross-bundle secondary allowEval to throw");
      }
      console.log("CROSS_BUNDLE_LOG_OK");
    `;
    const crossRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", crossBundleScript],
      { encoding: "utf8" },
    );
    expect(crossRes.status, crossRes.stderr).toBe(0);
    expect(crossRes.stdout.trim()).toBe("CROSS_BUNDLE_LOG_OK");
    expect(crossRes.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(crossRes.stderr).toContain('"path":"NoEvalLockHandle.allowEval"');

    // 3. auditMode (no-eval/audit) is genuinely observational on guarded global setters
    const auditSetterScript = `
      import ${JSON.stringify(auditUrl)};
      const customTimer = () => "custom-timer-handle";
      globalThis.setTimeout = customTimer;
      if (globalThis.setTimeout !== customTimer) {
        throw new Error("auditMode silently dropped globalThis.setTimeout assignment!");
      }
      console.log("AUDIT_SETTER_OK");
    `;
    const auditSetterRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", auditSetterScript],
      { encoding: "utf8" },
    );
    expect(auditSetterRes.status, auditSetterRes.stderr).toBe(0);
    expect(auditSetterRes.stdout.trim()).toBe("AUDIT_SETTER_OK");
    expect(auditSetterRes.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(auditSetterRes.stderr).toContain('"mode":"audit"');
    expect(auditSetterRes.stderr).toContain('"path":"globalThis.setTimeout"');

    // 4. Fake cross-bundle lock marker without locking eval/Function cannot make installNoEval() fail open
    const fakeMarkerScript = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};
      const origFn = Function;
      Object.defineProperty(globalThis, Symbol.for("no-eval.permanentlyLocked"), {
        value: true,
        writable: false,
        enumerable: false,
        configurable: false,
      });
      Object.defineProperty(Function.prototype, "constructor", {
        get() { return origFn; },
        enumerable: false,
        configurable: false,
      });

      const handle = installNoEval();
      let evalCaught;
      try { (0, eval)("1+1"); } catch (e) { evalCaught = e; }
      let fnCaught;
      try { new Function("return 1")(); } catch (e) { fnCaught = e; }
      if (!(evalCaught instanceof NoEvalViolationError)) {
        throw new Error("Fake lock marker caused globalThis.eval to fail open!");
      }
      if (!(fnCaught instanceof NoEvalViolationError)) {
        throw new Error("Fake lock marker caused globalThis.Function to fail open!");
      }
      if (!handle.getPatchFailures().includes("Function.prototype.constructor")) {
        throw new Error("Expected Function.prototype.constructor in patchFailures");
      }
      console.log("FAKE_MARKER_HARDENED_OK");
    `;
    const fakeMarkerRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", fakeMarkerScript],
      { encoding: "utf8" },
    );
    expect(fakeMarkerRes.status, fakeMarkerRes.stderr).toBe(0);
    expect(fakeMarkerRes.stdout.trim()).toBe("FAKE_MARKER_HARDENED_OK");

    // 5. Critical patch failure (pre-frozen Function.prototype.constructor) reports isLocked() === false + logs alert
    const criticalFailScript = `
      import { installNoEval, isNoEvalLocked } from ${JSON.stringify(indexUrl)};
      const origFn = Function;
      Object.defineProperty(Function.prototype, "constructor", {
        value: origFn,
        writable: false,
        enumerable: false,
        configurable: false,
      });

      const handle = installNoEval();
      if (handle.isLocked() !== false) {
        throw new Error("Expected handle.isLocked() === false on critical patch failure");
      }
      if (isNoEvalLocked() !== false) {
        throw new Error("Expected isNoEvalLocked() === false on critical patch failure");
      }
      if (!handle.getPatchFailures().includes("Function.prototype.constructor")) {
        throw new Error("Expected Function.prototype.constructor in patchFailures");
      }
      console.log("CRITICAL_FAIL_HONEST_OK");
    `;
    const critRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", criticalFailScript],
      { encoding: "utf8" },
    );
    expect(critRes.status, critRes.stderr).toBe(0);
    expect(critRes.stdout.trim()).toBe("CRITICAL_FAIL_HONEST_OK");
    expect(critRes.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(critRes.stderr).toContain("Function.prototype.constructor");

    // 6. Refuses silent enforcement downgrade: no-eval/audit followed by installNoEval() / no-eval/lock
    //    throws loudly in BOTH same-bundle and cross-bundle (ESM -> CJS) calls!
    const downgradeScript = `
      import { createRequire } from "node:module";
      import ${JSON.stringify(auditUrl)};
      import { installNoEval, isNoEvalLocked } from ${JSON.stringify(indexUrl)};

      if (isNoEvalLocked() !== false) {
        throw new Error("Expected isNoEvalLocked() === false in audit mode");
      }

      let sameBundleErr;
      try {
        installNoEval();
      } catch (e) {
        sameBundleErr = e;
      }
      if (!(sameBundleErr instanceof Error) || !sameBundleErr.message.includes("downgrade")) {
        throw new Error("Expected same-bundle downgrade error, got: " + String(sameBundleErr));
      }

      // Calling with matching auditMode: true succeeds and returns read-only handle
      const auditAgain = installNoEval({ auditMode: true });
      if (auditAgain.isLocked() !== false) {
        throw new Error("Expected auditAgain.isLocked() === false");
      }

      // Cross-bundle CJS require("no-eval/lock") after ESM import("no-eval/audit") must ALSO throw loudly!
      const require = createRequire(import.meta.url);
      const cjsIndex = require(${JSON.stringify(indexCjs)});
      let crossBundleErr;
      try {
        cjsIndex.installNoEval();
      } catch (e) {
        crossBundleErr = e;
      }
      if (!(crossBundleErr instanceof Error) || !crossBundleErr.message.includes("downgrade")) {
        throw new Error("Expected cross-bundle downgrade error, got: " + String(crossBundleErr));
      }

      // 7. no-eval/audit keeps Object.* descriptors configurable/writable so polyfills work observationally
      const origAssign = Object.assign;
      const polyfillAssign = function polyfillAssign(target, ...sources) {
        return origAssign(target, ...sources);
      };
      Object.defineProperty(Object, "assign", {
        value: polyfillAssign,
        configurable: true,
        writable: true,
      });
      if (Object.assign !== polyfillAssign) {
        throw new Error("auditMode blocked Object.defineProperty(Object, 'assign', ...) polyfill!");
      }
      console.log("DOWNGRADE_AND_AUDIT_POLYFILL_OK");
    `;
    const downgradeRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", downgradeScript],
      { encoding: "utf8" },
    );
    expect(downgradeRes.status, downgradeRes.stderr).toBe(0);
    expect(downgradeRes.stdout.trim()).toBe("DOWNGRADE_AND_AUDIT_POLYFILL_OK");
    expect(downgradeRes.stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(downgradeRes.stderr).toContain('"mode":"audit"');

    // 8. Policy downgrade detection for allowOptOut, allowCallers, and logViolations
    for (const [label, firstOpts] of [
      ["allowOptOut", "{}"],
      ["allowCallers", '{ allowCallers: [{ pattern: "node_modules/ajv/" }] }'],
      ["logViolations", "{ logViolations: false }"],
    ] as const) {
      const policyScript = `
        import { installNoEval } from ${JSON.stringify(indexUrl)};
        installNoEval(${firstOpts});
        let err;
        try {
          await import(${JSON.stringify(lockUrl)});
        } catch (e) {
          err = e;
        }
        if (!(err instanceof Error) || !err.message.includes("downgrade")) {
          throw new Error(${JSON.stringify(label)} + ": expected downgrade error, got " + String(err));
        }
        console.log("POLICY_DOWNGRADE_CAUGHT");
      `;
      const policyRes = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", policyScript],
        { encoding: "utf8" },
      );
      expect(policyRes.status, `${label}: ${policyRes.stderr}`).toBe(0);
      expect(policyRes.stdout.trim()).toBe("POLICY_DOWNGRADE_CAUGHT");
    }

    // 9. installNoEval({ auditMode: true }) while enforcing withNoEval scope is active throws loudly
    const activeEnforcingScript = `
      import { installNoEval, withNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};
      let err;
      await withNoEval(() => {
        try {
          installNoEval({ auditMode: true });
        } catch (e) {
          err = e;
        }
        // Enforcing scope must STILL be intact and blocking!
        let fnCaught;
        try { new Function("return 1")(); } catch (e) { fnCaught = e; }
        if (!(fnCaught instanceof NoEvalViolationError)) {
          throw new Error("Enforcing scope was torn down!");
        }
      }, { logViolations: false });
      if (!(err instanceof Error) || !err.message.includes("auditMode")) {
        throw new Error("Expected auditMode refusal error, got " + String(err));
      }
      console.log("ACTIVE_ENFORCING_PROTECTED_OK");
    `;
    const activeEnforcingRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", activeEnforcingScript],
      { encoding: "utf8" },
    );
    expect(activeEnforcingRes.status, activeEnforcingRes.stderr).toBe(0);
    expect(activeEnforcingRes.stdout.trim()).toBe(
      "ACTIVE_ENFORCING_PROTECTED_OK",
    );

    // 10. Custom logger throwing falls through to captured native console.error
    const throwingLoggerScript = `
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(indexUrl)};
      installNoEval({
        logger() {
          throw new Error("broken user logger");
        },
      });
      console.error = () => {};
      let caught;
      try { new Function("return 1")(); } catch (e) { caught = e; }
      if (!(caught instanceof NoEvalViolationError)) throw new Error("Expected block");
      console.log("LOGGER_FALLBACK_OK");
    `;
    const loggerFallbackRes = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", throwingLoggerScript],
      { encoding: "utf8" },
    );
    expect(loggerFallbackRes.status, loggerFallbackRes.stderr).toBe(0);
    expect(loggerFallbackRes.stdout.trim()).toBe("LOGGER_FALLBACK_OK");
    expect(loggerFallbackRes.stderr).toContain("[NO_EVAL_VIOLATION]");
  });
});
