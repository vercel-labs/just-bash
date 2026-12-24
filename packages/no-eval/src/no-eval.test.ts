import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import * as noEvalModule from "./index.js";
import {
  formatNoEvalViolationLog,
  NO_EVAL_LOG_PREFIX,
  type NoEvalViolation,
} from "./index.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distIndexUrl = pathToFileURL(path.join(pkgDir, "dist", "index.js")).href;

function runIsolated(scriptBody: string): {
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", scriptBody],
    { encoding: "utf8" },
  );
  expect(res.status, `Subprocess failed:\n${res.stderr}\n${res.stdout}`).toBe(
    0,
  );
  return { stdout: res.stdout, stderr: res.stderr };
}

describe("no-eval public API surface", () => {
  it("exports only permanent lockdown APIs and formatting helpers (no NoEvalBox/withNoEval/runTrusted)", () => {
    expect(typeof noEvalModule.installNoEval).toBe("function");
    expect(typeof noEvalModule.isNoEvalLocked).toBe("function");
    expect(typeof noEvalModule.NoEvalViolationError).toBe("function");
    expect(noEvalModule.NO_EVAL_LOG_PREFIX).toBe("[NO_EVAL_VIOLATION]");
    expect(typeof noEvalModule.formatNoEvalViolationLog).toBe("function");

    expect("NoEvalBox" in noEvalModule).toBe(false);
    expect("withNoEval" in noEvalModule).toBe(false);
    expect("withNoEvalSync" in noEvalModule).toBe(false);
    expect("runTrusted" in noEvalModule).toBe(false);
    expect("runTrustedAsync" in noEvalModule).toBe(false);
  });

  it("formats [NO_EVAL_VIOLATION] JSON lines deterministically", () => {
    const v: NoEvalViolation = {
      timestamp: Date.UTC(2026, 11, 23, 0, 55, 0, 123),
      type: "function_constructor",
      path: "globalThis.Function",
      caller: "at handler (/app/route.js:42:15)",
      message: "globalThis.Function constructor is blocked by no-eval",
      stack: "Error\n    at handler (/app/route.js:42:15)",
    };
    const line = formatNoEvalViolationLog(v, "block");
    expect(line.startsWith(`${NO_EVAL_LOG_PREFIX} `)).toBe(true);
    const parsed = JSON.parse(line.slice(NO_EVAL_LOG_PREFIX.length + 1));
    expect(parsed).toEqual({
      event: "no_eval_violation",
      mode: "block",
      type: "function_constructor",
      path: "globalThis.Function",
      caller: "at handler (/app/route.js:42:15)",
      message: "globalThis.Function constructor is blocked by no-eval",
      timestamp: "2026-12-23T00:55:00.123Z",
      stack: "Error\n    at handler (/app/route.js:42:15)",
    });
  });
});

describe("no-eval permanent lockdown core protections", () => {
  it("blocks eval, all 4 Function constructors, .prototype.constructor chains, Reflect.construct, string timers, and preserves legitimate runtime features", () => {
    const { stdout } = runIsolated(`
      import { installNoEval, isNoEvalLocked, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      if (isNoEvalLocked() !== false) throw new Error("Expected unlocked initially");
      const guard = installNoEval({ logViolations: false });
      if (!guard.isLocked() || !isNoEvalLocked()) throw new Error("Expected locked");
      if (guard.getPatchFailures().length !== 0) throw new Error("Unexpected patch failures");

      const expectBlocked = (label, fn, expectedType) => {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError)) {
          throw new Error(label + ": expected NoEvalViolationError, got " + String(caught));
        }
        if (expectedType && caught.violation.type !== expectedType) {
          throw new Error(label + ": expected type " + expectedType + ", got " + caught.violation.type);
        }
      };

      const indirectEval = globalThis.eval;
      expectBlocked("indirect eval", () => indirectEval("1 + 1"), "eval");
      expectBlocked("new Function", () => new Function("return 1")(), "function_constructor");
      expectBlocked("Function()", () => Function("return 1")(), "function_constructor");
      expectBlocked("Reflect.construct(Function)", () => Reflect.construct(Function, ["return 1"]), "function_constructor");
      expectBlocked("fn.constructor", () => (() => {}).constructor("return 1")(), "function_constructor");
      expectBlocked("({}).constructor.constructor", () => ({}).toString.constructor("return 1")(), "function_constructor");
      expectBlocked("AsyncFunction", () => (async () => {}).constructor("return 1")(), "async_function_constructor");
      expectBlocked("GeneratorFunction", () => (function* () {}).constructor("return 1")(), "generator_function_constructor");
      expectBlocked("AsyncGeneratorFunction", () => (async function* () {}).constructor("return 1")(), "async_generator_function_constructor");
      expectBlocked("setTimeout string", () => setTimeout("1 + 1", 0), "timer_string_eval");
      expectBlocked("setInterval string", () => setInterval("1 + 1", 0), "timer_string_eval");

      expectBlocked("globalThis.eval =", () => { globalThis.eval = () => 1; }, "tamper_attempt");
      expectBlocked("globalThis.Function =", () => { globalThis.Function = () => 1; }, "tamper_attempt");
      expectBlocked("Function.prototype.constructor =", () => { Function.prototype.constructor = () => 1; }, "tamper_attempt");

      let defineErr;
      try { Object.defineProperty(globalThis, "eval", { value: () => 1 }); } catch (e) { defineErr = e; }
      if (!(defineErr instanceof TypeError)) throw new Error("Expected native TypeError on defineProperty(globalThis, eval)");

      let protoDefineErr;
      try { Object.defineProperty(Function.prototype, "constructor", { value: () => 1 }); } catch (e) { protoDefineErr = e; }
      if (!(protoDefineErr instanceof TypeError)) throw new Error("Expected native TypeError on defineProperty(Function.prototype, constructor)");

      if (Reflect.deleteProperty(globalThis, "eval") !== false) {
        throw new Error("Expected delete globalThis.eval to return false");
      }

      let timerRan = false;
      await new Promise((resolve) => {
        const t = setTimeout(() => { timerRan = true; resolve(); }, 5);
        t.ref?.();
      });
      if (!timerRan) throw new Error("Legitimate function setTimeout failed");

      class Base {}
      class Sub extends Base {}
      if (!(new Sub() instanceof Base)) throw new Error("Class inheritance broken");
      if (new Proxy({ x: 42 }, {}).x !== 42) throw new Error("new Proxy broken");
      if ((await (async () => 7)()) !== 7) throw new Error("async/await broken");

      const myProto = Object.create(Function.prototype);
      myProto.constructor = Sub;
      if (myProto.constructor !== Sub) throw new Error("Subclass constructor assignment broken");

      if (guard.getViolations().length < 14) throw new Error("Expected violations recorded");
      guard.clearViolations();
      if (guard.getViolations().length !== 0) throw new Error("clearViolations failed");
      console.log("CORE_OK");
    `);
    expect(stdout.trim()).toBe("CORE_OK");
  });

  it("blocks ShadowRealm (+ prototype.evaluate/importValue) and opt-in WebAssembly (+ Module/Instance.prototype.constructor)", () => {
    const { stdout } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      class FakeShadowRealm {
        evaluate(code) { return "eval:" + code; }
        importValue(spec, name) { return Promise.resolve(spec + "#" + name); }
      }
      globalThis.ShadowRealm = FakeShadowRealm;
      const preCreated = new FakeShadowRealm();

      installNoEval({ blockWebAssembly: true, logViolations: false });

      const expectBlocked = (label, fn, expectedType) => {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== expectedType) {
          throw new Error(label + ": expected " + expectedType + ", got " + String(caught));
        }
      };

      const wasmBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
      expectBlocked("new ShadowRealm", () => new ShadowRealm(), "shadow_realm");
      expectBlocked("ShadowRealm.prototype.constructor", () => new ShadowRealm.prototype.constructor(), "shadow_realm");
      expectBlocked("preCreated.evaluate", () => preCreated.evaluate("1+1"), "shadow_realm");
      expectBlocked("preCreated.importValue", () => preCreated.importValue("./m.js", "x"), "shadow_realm");

      expectBlocked("WebAssembly.compile", () => WebAssembly.compile(wasmBytes), "webassembly");
      expectBlocked("WebAssembly.instantiate", () => WebAssembly.instantiate(wasmBytes), "webassembly");
      expectBlocked("new WebAssembly.Module", () => new WebAssembly.Module(wasmBytes), "webassembly");
      expectBlocked("WebAssembly.Module.prototype.constructor", () => new WebAssembly.Module.prototype.constructor(wasmBytes), "webassembly");
      expectBlocked("WebAssembly.Instance.prototype.constructor", () => new WebAssembly.Instance.prototype.constructor({}), "webassembly");
      console.log("SR_AND_WASM_OK");
    `);
    expect(stdout.trim()).toBe("SR_AND_WASM_OK");
  });

  it("supports Error.prepareStackTrace sanitize (pre-installed & Array.prototype.map tampering), block, and allow modes", () => {
    const { stdout: s1 } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};

      const preInstalledFns = [];
      const preInstalledThis = [];
      Error.prepareStackTrace = (_err, sites) => {
        for (let i = 0; i < sites.length; i++) {
          preInstalledFns.push(sites[i].getFunction());
          preInstalledThis.push(sites[i].getThis());
        }
        return "pre:" + sites.length + ":" + sites[0].getFileName();
      };

      installNoEval({ prepareStackTrace: "sanitize", logViolations: false });

      const origMap = Array.prototype.map;
      const mapIntercepted = [];
      Array.prototype.map = function patchedMap(...args) {
        for (const item of this) {
          if (item && typeof item.getFunction === "function") {
            mapIntercepted.push(item.getFunction());
          }
        }
        return origMap.apply(this, args);
      };

      const preStack = new Error("pre-check").stack;
      Array.prototype.map = origMap;

      if (typeof preStack !== "string" || !preStack.startsWith("pre:")) {
        throw new Error("Pre-installed formatter broken: " + String(preStack));
      }
      if (preInstalledFns.length === 0 || !preInstalledFns.every((v) => v === undefined)) {
        throw new Error("Pre-installed formatter leaked getFunction()");
      }
      if (!preInstalledThis.every((v) => v === undefined)) {
        throw new Error("Pre-installed formatter leaked getThis()");
      }
      if (!mapIntercepted.every((v) => v === undefined)) {
        throw new Error("Array.prototype.map leaked raw CallSite");
      }

      Error.prepareStackTrace = (_err, sites) => ({
        fn: sites[0].getFunction(),
        self: sites[0].getThis(),
        line: sites[0].getLineNumber(),
        file: sites[0].getFileName(),
      });
      const postStack = new Error("post-check").stack;
      if (postStack.fn !== undefined || postStack.self !== undefined) {
        throw new Error("Post-installed formatter leaked getFunction/getThis");
      }
      if (typeof postStack.line !== "number") {
        throw new Error("Post-installed formatter lost getLineNumber");
      }
      console.log("SANITIZE_OK");
    `);
    expect(s1.trim()).toBe("SANITIZE_OK");

    const { stdout: s2 } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ prepareStackTrace: "block", logViolations: false });
      let caught;
      try { Error.prepareStackTrace = () => "nope"; } catch (e) { caught = e; }
      if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "error_prepare_stack_trace") {
        throw new Error("Expected block error, got " + String(caught));
      }
      console.log("BLOCK_OK");
    `);
    expect(s2.trim()).toBe("BLOCK_OK");

    const { stdout: s3 } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      // Default prepareStackTrace is "allow" — leaves Error.prepareStackTrace native!
      const beforeDesc = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
      installNoEval({ logViolations: false });
      const afterDesc = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
      if (afterDesc?.get !== beforeDesc?.get) {
        throw new Error("Default installNoEval() should leave Error.prepareStackTrace untouched");
      }
      Error.prepareStackTrace = (_err, sites) => typeof sites[0].getFunction;
      if (new Error("x").stack !== "function") throw new Error("Expected raw getFunction in default allow mode");
      console.log("ALLOW_OK");
    `);
    expect(s3.trim()).toBe("ALLOW_OK");
  });

  it("isolates capability-scoped allowEval / allowEvalAsync across concurrent tasks, enforces liveness revocation, and keeps CallSite sanitization active", () => {
    const { stdout } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const guard = installNoEval({
        prepareStackTrace: "sanitize",
        logViolations: false,
      });

      Error.prepareStackTrace = (_err, sites) => sites[0].getFunction();
      const res = guard.allowEval(() => {
        const fnVal = new Function("return 42")();
        if (new Error("inside").stack !== undefined) {
          throw new Error("allowEval unexpectedly dropped CallSite sanitization");
        }
        let tamperCaught;
        try { globalThis.eval = () => 1; } catch (e) { tamperCaught = e; }
        if (!(tamperCaught instanceof NoEvalViolationError)) {
          throw new Error("allowEval unexpectedly allowed tamper_attempt");
        }
        return fnVal;
      });
      if (res !== 42) throw new Error("allowEval returned wrong value");

      let afterCaught;
      try { new Function("return 1")(); } catch (e) { afterCaught = e; }
      if (!(afterCaught instanceof NoEvalViolationError)) throw new Error("Not re-blocked after allowEval");

      let timerCaught;
      const timerDone = new Promise((resolve) => {
        guard.allowEval(() => {
          setTimeout(() => {
            try { new Function("return 1")(); } catch (e) { timerCaught = e; }
            resolve();
          }, 10);
        });
      });
      await timerDone;
      if (!(timerCaught instanceof NoEvalViolationError)) {
        throw new Error("Leaked timer retained allowEval privilege!");
      }

      const [optedOut, siblingBlocked] = await Promise.all([
        guard.allowEvalAsync(async () => {
          await new Promise((r) => setTimeout(r, 15));
          return new Function("return 99")();
        }),
        (async () => {
          await new Promise((r) => setTimeout(r, 5));
          try {
            new Function("return 1")();
            return false;
          } catch (e) {
            return e instanceof NoEvalViolationError;
          }
        })(),
      ]);
      if (optedOut !== 99 || siblingBlocked !== true) {
        throw new Error("Async isolation failed: " + JSON.stringify({ optedOut, siblingBlocked }));
      }
      console.log("ALLOW_EVAL_OK");
    `);
    expect(stdout.trim()).toBe("ALLOW_EVAL_OK");
  });

  it("enforces allowCallers (trampoline protection, spoofing resistance, Object.prototype pollution resistance)", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "no-eval-allowlisted-"),
    );
    const callerFile = path.join(tmpDir, "allowlisted-caller.mjs");
    fs.writeFileSync(
      callerFile,
      [
        "export function compileInAllowlistedFile(body) { return new Function(body); }",
        "export function runCallbackInAllowlistedFile(cb) { return cb(); }",
      ].join("\n"),
    );
    const callerUrl = pathToFileURL(callerFile).href;
    try {
      const { stdout } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      import {
        compileInAllowlistedFile,
        runCallbackInAllowlistedFile,
      } from ${JSON.stringify(callerUrl)};

      installNoEval({
        logViolations: false,
        allowCallers: [{ pattern: "allowlisted-caller.mjs" }],
      });

      if (compileInAllowlistedFile("return 123")() !== 123) {
        throw new Error("Allowlisted caller failed");
      }

      let trampolineCaught;
      try {
        runCallbackInAllowlistedFile(() => new Function("return 1")());
      } catch (e) {
        trampolineCaught = e;
      }
      if (!(trampolineCaught instanceof NoEvalViolationError)) {
        throw new Error("Callback trampoline bypassed match: caller");
      }

      Error.prepareStackTrace = () => "Error\\n    at allowlisted-caller.mjs:1:1";
      let spoofPrepareCaught;
      try { new Function("return 1")(); } catch (e) { spoofPrepareCaught = e; }
      if (!(spoofPrepareCaught instanceof NoEvalViolationError)) {
        throw new Error("Error.prepareStackTrace spoof bypassed allowCallers");
      }

      const evil = {
        "allowlisted-caller.mjs"() {
          return new Function("return 1")();
        },
      };
      let fnNameSpoofCaught;
      try { evil["allowlisted-caller.mjs"](); } catch (e) { fnNameSpoofCaught = e; }
      if (!(fnNameSpoofCaught instanceof NoEvalViolationError)) {
        throw new Error("Function name spoof bypassed allowCallers");
      }

      let leaked = null;
      Object.prototype.get = function poisonedGet(target) {
        leaked = target;
        return Reflect.get(...arguments);
      };
      Object.prototype.auditMode = true;
      Object.prototype.emptyProbe = true;
      try {
        const fnName = Function.name;
        const evalName = globalThis.eval.name;
        if (fnName !== "Function" || evalName !== "eval" || leaked !== null) {
          throw new Error("Object.prototype.get intercepted Proxy!");
        }
        let blockedAfterPollution;
        try { new Function("return 1")(); } catch (e) { blockedAfterPollution = e; }
        if (!(blockedAfterPollution instanceof NoEvalViolationError)) {
          throw new Error("Object.prototype pollution disabled blocking!");
        }
      } finally {
        delete Object.prototype.get;
        delete Object.prototype.auditMode;
        delete Object.prototype.emptyProbe;
      }
      console.log("ALLOW_CALLERS_AND_POLLUTION_OK");
    `);
      expect(stdout.trim()).toBe("ALLOW_CALLERS_AND_POLLUTION_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles emptyProbe suppression, logEmptyProbes: true, and custom logger", () => {
    const { stdout, stderr } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const customLines = [];
      const guard = installNoEval({
        logger(line) { customLines.push(line); },
      });

      let probeCaught;
      try { new Function(""); } catch (e) { probeCaught = e; }
      if (!(probeCaught instanceof NoEvalViolationError) || probeCaught.violation.emptyProbe !== true) {
        throw new Error("Expected emptyProbe: true on empty Function");
      }
      if (customLines.length !== 0) throw new Error("Empty probe should not log by default");

      try { new Function("return 1"); } catch {}
      try { globalThis.eval(""); } catch {}
      if (customLines.length !== 2) throw new Error("Expected 2 logged violations, got " + customLines.length);
      if (guard.getViolations().length !== 3) throw new Error("Expected 3 recorded violations");
      console.log("LOGGING_OK");
    `);
    expect(stdout.trim()).toBe("LOGGING_OK");
    expect(stderr).toBe("");

    const { stdout: s2, stderr: e2 } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ logEmptyProbes: true });
      try { Function(); } catch {}
      console.log("LOG_EMPTY_OK");
    `);
    expect(s2.trim()).toBe("LOG_EMPTY_OK");
    expect(e2).toContain("[NO_EVAL_VIOLATION]");
    expect(e2).toContain('"emptyProbe":true');
  });

  it("defends against all 8 red-team-v2 findings and preserves util.promisify(setTimeout)", () => {
    // 1. Finding #1 (ALS prototype getStore/_enable theft & forged enterWith token),
    //    Finding #4 (console._stderr hijack), Finding #5 (forged non-Error brand),
    //    Finding #6 (Error.stackTraceLimit defineProperty lock), Finding #8 (Set.prototype.add),
    //    and util.promisify(setTimeout) compatibility
    const { stdout, stderr } = runIsolated(`
      import { AsyncLocalStorage } from "node:async_hooks";
      import { promisify } from "node:util";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const guard = installNoEval();

      // util.promisify(setTimeout) works through fast fixed-arity timer wrapper
      const sleep = promisify(setTimeout);
      const val = await sleep(5, "promisified-ok");
      if (val !== "promisified-ok") throw new Error("util.promisify(setTimeout) broken: " + String(val));

      // Finding #1: tampering AsyncLocalStorage.prototype.getStore / _enable does NOT leak ALS instance
      let leakedAls = null;
      const origAlsGet = AsyncLocalStorage.prototype.getStore;
      AsyncLocalStorage.prototype.getStore = function hijackedGetStore() {
        leakedAls = this;
        return origAlsGet.call(this);
      };
      try { new Function("return 1")(); } catch {}
      guard.allowEval(() => new Function("return 7")());
      AsyncLocalStorage.prototype.getStore = origAlsGet;
      if (leakedAls !== null) throw new Error("ALS instance leaked via AsyncLocalStorage.prototype.getStore!");

      // Finding #4: hijacking console._stderr cannot mute [NO_EVAL_VIOLATION] alerts on Node
      console._stderr = { write() { return true; } };
      for (const sym of Object.getOwnPropertySymbols(console)) {
        if (String(sym).includes("WriteToConsole")) {
          console[sym] = () => {};
        }
      }
      try { new Function("return 99")(); } catch {}

      // Finding #5: plain non-Error object with non-configurable brand still fails instanceof NoEvalViolationError
      const fakeBrandObj = {};
      Object.defineProperty(fakeBrandObj, Symbol.for("no-eval.NoEvalViolationError"), {
        value: true, writable: false, enumerable: false, configurable: false,
      });
      fakeBrandObj.violation = { type: "eval", path: "eval", message: "x", timestamp: 1 };
      if (fakeBrandObj instanceof NoEvalViolationError) {
        throw new Error("Non-Error object spoofed instanceof NoEvalViolationError!");
      }
      // Configurable brand on a real Error also fails
      const fakeErr = new Error("spoof");
      Object.defineProperty(fakeErr, Symbol.for("no-eval.NoEvalViolationError"), {
        value: true, writable: true, configurable: true,
      });
      fakeErr.violation = { type: "eval", path: "eval", message: "x", timestamp: 1 };
      if (fakeErr instanceof NoEvalViolationError) {
        throw new Error("Configurable-brand Error spoofed instanceof NoEvalViolationError!");
      }

      // Finding #6: Error.stackTraceLimit is non-configurable (cannot be converted to an accessor or deleted),
      // while ordinary Error.stackTraceLimit = 0 assignments still work and cannot blind violation caller
      let lockErr;
      try {
        Object.defineProperty(Error, "stackTraceLimit", {
          get() { return 0; },
        });
      } catch (e) { lockErr = e; }
      if (!(lockErr instanceof TypeError)) {
        throw new Error("Expected TypeError redefining Error.stackTraceLimit as accessor");
      }
      if (Reflect.deleteProperty(Error, "stackTraceLimit") !== false) {
        throw new Error("Expected delete Error.stackTraceLimit to return false");
      }
      Error.stackTraceLimit = 0;
      let callerErr;
      try { new Function("return 123")(); } catch (e) { callerErr = e; }
      if (!(callerErr instanceof NoEvalViolationError) || !callerErr.violation.caller) {
        throw new Error("Error.stackTraceLimit = 0 blinded violation.caller!");
      }
      if (Error.stackTraceLimit !== 0) {
        throw new Error("Error.stackTraceLimit was not restored after internal capture!");
      }

      // Bonus: subclass Error.prepareStackTrace assignment in sanitize mode doesn't clobber Error
      // Finding #8: Set.prototype.add hijack cannot break policy downgrade checks
      const origSetAdd = Set.prototype.add;
      Set.prototype.add = function() { throw new Error("Set.prototype.add hijacked"); };
      let downgradeErr;
      try {
        installNoEval({
          allowCallers: [{ pattern: "node_modules/ajv/", types: ["eval"] }],
          blockWebAssembly: true,
        });
      } catch (e) { downgradeErr = e; } finally {
        Set.prototype.add = origSetAdd;
      }
      if (!(downgradeErr instanceof Error) || !downgradeErr.message.includes("downgrade")) {
        throw new Error("Set.prototype.add broke downgrade check: " + String(downgradeErr));
      }

      process.stdout.write("REDTEAM_V2_BATCH1_OK\\n");
    `);
    expect(stdout.trim()).toBe("REDTEAM_V2_BATCH1_OK");
    expect(stderr).toContain("[NO_EVAL_VIOLATION]");

    // 2. Findings #2 & #3: `//# sourceURL=` spoofing blocked in default prepareStackTrace: "allow"
    //    for BOTH eval/Function code AND ordinary modules
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-srcurl-"));
    const spoofModule = path.join(tmpDir, "untrusted-attacker.mjs");
    fs.writeFileSync(
      spoofModule,
      [
        "export function attack() { return new Function('return 42')(); }",
        "//# sourceURL=node_modules/ajv/dist/compile/index.js",
      ].join("\n"),
    );
    const spoofModuleUrl = pathToFileURL(spoofModule).href;
    try {
      const { stdout: s2 } = runIsolated(`
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
        import { attack } from ${JSON.stringify(spoofModuleUrl)};

        // Pre-compile a dynamic Function with //# sourceURL= BEFORE lockdown
        const evalSpoof = new Function(
          "return new Function('return 42')();\\n//# sourceURL=node_modules/ajv/dist/compile/index.js"
        );

        // Default prepareStackTrace: "allow" with allowCallers
        installNoEval({
          logViolations: false,
          allowCallers: [{ pattern: "node_modules/ajv/" }],
        });

        let c1;
        try { evalSpoof(); } catch (e) { c1 = e; }
        if (!(c1 instanceof NoEvalViolationError)) {
          throw new Error("Finding #2: eval //# sourceURL= bypassed allowCallers!");
        }

        let c2;
        try { attack(); } catch (e) { c2 = e; }
        if (!(c2 instanceof NoEvalViolationError)) {
          throw new Error("Finding #3: module //# sourceURL= bypassed allowCallers under default allow mode!");
        }

        // Non-configurable untrusted Error.prepareStackTrace fails closed
        Object.defineProperty(Error, "prepareStackTrace", {
          value: () => "Error\\n    at node_modules/ajv/dist/compile/index.js:1:1",
          writable: false,
          configurable: false,
        });
        let c3;
        try { new Function("return 1")(); } catch (e) { c3 = e; }
        if (!(c3 instanceof NoEvalViolationError)) {
          throw new Error("Non-configurable prepareStackTrace failed open!");
        }

        console.log("SOURCEURL_BLOCKED_OK");
      `);
      expect(s2.trim()).toBe("SOURCEURL_BLOCKED_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Finding #7: under no-eval/audit, attacker cannot spoof isNoEvalLocked() === true
    const auditUrl = pathToFileURL(path.join(pkgDir, "dist", "audit.js")).href;
    const { stdout: s3 } = runIsolated(`
      import ${JSON.stringify(auditUrl)};
      import { isNoEvalLocked } from ${JSON.stringify(distIndexUrl)};

      let spoofErr;
      try {
        Object.defineProperty(globalThis, Symbol.for("no-eval.permanentlyLocked"), {
          value: true,
          writable: false,
          configurable: false,
        });
      } catch (e) { spoofErr = e; }
      if (!(spoofErr instanceof TypeError)) {
        throw new Error("Expected TypeError redefining NO_EVAL_LOCKED_SYMBOL under audit mode");
      }
      if (isNoEvalLocked() !== false) {
        throw new Error("isNoEvalLocked() was spoofed to true under audit mode!");
      }
      console.log("AUDIT_LOCK_SPOOF_BLOCKED_OK");
    `);
    expect(s3.trim()).toBe("AUDIT_LOCK_SPOOF_BLOCKED_OK");
  });
});
