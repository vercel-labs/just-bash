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
    expect(Array.isArray(noEvalModule.DEFAULT_BLOCKED_BUILTINS)).toBe(true);
    expect(Object.isFrozen(noEvalModule.DEFAULT_BLOCKED_BUILTINS)).toBe(true);
    expect(noEvalModule.DEFAULT_BLOCKED_BUILTINS).toEqual([
      "vm",
      "child_process",
      "worker_threads",
      "inspector",
      "inspector/promises",
      "repl",
    ]);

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
      import * as nodeModule from "node:module";
      import { installNoEval, isNoEvalLocked, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      if (isNoEvalLocked() !== false) throw new Error("Expected unlocked initially");
      const guard = installNoEval({ logViolations: false });
      if (!guard.isLocked() || !isNoEvalLocked()) throw new Error("Expected locked");
      const expectedFailures = typeof nodeModule.registerHooks === "function" ? [] : ["module.registerHooks(data_import)"];
      if (JSON.stringify(guard.getPatchFailures()) !== JSON.stringify(expectedFailures)) {
        throw new Error("Unexpected patch failures: " + JSON.stringify(guard.getPatchFailures()));
      }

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
        protoPollution: "allow",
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

describe("no-eval prototype-pollution hardening (protoPollution)", () => {
  it('enforces default protoPollution: "seal" without override mistake', () => {
    const { stdout } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};

      const guard = installNoEval({ logViolations: false });
      if (!guard.isLocked()) throw new Error("Expected locked");
      if (!Object.isSealed(Object.prototype)) {
        throw new Error("Expected Object.prototype to be sealed by default");
      }

      const expectTypeError = (label, fn) => {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof TypeError)) {
          throw new Error(label + ": expected TypeError, got " + String(caught));
        }
      };

      expectTypeError("({}).__proto__.polluted = 1", () => { ({}).__proto__.polluted = 1; });
      expectTypeError("({}).constructor.prototype.shell", () => { ({}).constructor.prototype.shell = "/bin/sh"; });
      expectTypeError("defineProperty(Object.prototype, env)", () => {
        Object.defineProperty(Object.prototype, "env", { value: { NODE_OPTIONS: "--require=evil" } });
      });
      expectTypeError("delete Object.prototype.hasOwnProperty", () => {
        delete Object.prototype.hasOwnProperty;
      });

      // Zero override mistake and full Express/prototype compatibility
      const o = {};
      o.toString = () => "ok";
      if (o.toString() !== "ok") throw new Error("o.toString override failed");

      function Foo() {}
      Foo.prototype.constructor = Foo;
      if (Foo.prototype.constructor !== Foo) throw new Error("Foo.prototype.constructor failed");

      const nullProto = { __proto__: null, a: 1 };
      if (Object.getPrototypeOf(nullProto) !== null || nullProto.a !== 1) {
        throw new Error("{ __proto__: null } failed");
      }

      const req = {};
      const customProto = { expressCompat: true };
      req.__proto__ = customProto;
      if (req.expressCompat !== true) throw new Error("req.__proto__ = proto failed");

      console.log("PROTO_SEAL_OK");
    `);
    expect(stdout.trim()).toBe("PROTO_SEAL_OK");
  });

  it('enforces protoPollution: "strict" with violation alerts, opt-out scoping, and zero override mistake', () => {
    const { stdout, stderr } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const guard = installNoEval({ protoPollution: "strict", logViolations: true });
      if (!guard.isLocked()) throw new Error("Expected locked");
      if (!Object.isSealed(Object.prototype)) {
        throw new Error("Expected Object.prototype sealed in strict mode");
      }

      const expectProtoBlocked = (label, fn, expectedPath) => {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError)) {
          throw new Error(label + ": expected NoEvalViolationError, got " + String(caught));
        }
        if (caught.violation.type !== "proto_pollution") {
          throw new Error(label + ": expected proto_pollution, got " + caught.violation.type);
        }
        if (caught.violation.path !== expectedPath) {
          throw new Error(label + ": expected path " + expectedPath + ", got " + caught.violation.path);
        }
      };

      expectProtoBlocked("obj.__proto__ =", () => { const x = {}; x.__proto__ = {}; }, "Object.prototype.__proto__");
      expectProtoBlocked("Object.prototype.toString =", () => { Object.prototype.toString = () => "evil"; }, "Object.prototype.toString");
      expectProtoBlocked("Object.prototype.constructor =", () => { Object.prototype.constructor = () => {}; }, "Object.prototype.constructor");

      // Default allowEval() (omitted types) must NOT permit proto_pollution
      let defaultAllowCaught;
      try {
        guard.allowEval(() => { const x = {}; x.__proto__ = {}; });
      } catch (e) {
        defaultAllowCaught = e;
      }
      if (!(defaultAllowCaught instanceof NoEvalViolationError) || defaultAllowCaught.violation.type !== "proto_pollution") {
        throw new Error("Default allowEval unexpectedly allowed proto_pollution!");
      }

      // Explicit opt-out with { types: ["proto_pollution"] } allows __proto__ setter
      const opted = {};
      const customProto = { allowed: 42 };
      guard.allowEval(() => { opted.__proto__ = customProto; }, { types: ["proto_pollution"] });
      if (opted.allowed !== 42) throw new Error("Explicit proto_pollution allowEval failed");

      // Zero override mistake on ordinary objects and null-proto literals
      const o = {};
      o.toString = () => "ok";
      o.valueOf = () => 7;
      if (o.toString() !== "ok" || o.valueOf() !== 7) {
        throw new Error("Override mistake occurred in strict mode!");
      }
      const nullObj = { __proto__: null, ok: true };
      if (Object.getPrototypeOf(nullObj) !== null || !nullObj.ok) {
        throw new Error("{ __proto__: null } failed in strict mode");
      }

      console.log("PROTO_STRICT_OK");
    `);
    expect(stdout.trim()).toBe("PROTO_STRICT_OK");
    expect(stderr).toContain("[NO_EVAL_VIOLATION]");
    expect(stderr).toContain('"type":"proto_pollution"');
    expect(stderr).toContain('"path":"Object.prototype.__proto__"');
    expect(stderr).toContain('"path":"Object.prototype.toString"');
  });

  it('supports protoPollution: "allow", auditMode observation, and fail-closed TypeError validation', () => {
    const { stdout: allowOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ protoPollution: "allow", logViolations: false });
      if (!Object.isExtensible(Object.prototype)) {
        throw new Error("Expected Object.prototype extensible in allow mode");
      }
      console.log("PROTO_ALLOW_OK");
    `);
    expect(allowOut.trim()).toBe("PROTO_ALLOW_OK");

    const { stdout: auditOut, stderr: auditErr } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ auditMode: true, protoPollution: "strict", logViolations: true });
      if (Object.isSealed(Object.prototype)) {
        throw new Error("auditMode must not seal Object.prototype");
      }
      const x = {};
      const p = { audited: true };
      x.__proto__ = p;
      if (!x.audited) throw new Error("auditMode should allow __proto__ mutation observationally");
      console.log("PROTO_AUDIT_OK");
    `);
    expect(auditOut.trim()).toBe("PROTO_AUDIT_OK");
    expect(auditErr).toContain('"mode":"audit"');
    expect(auditErr).toContain('"type":"proto_pollution"');

    const { stdout: valOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      for (const bad of ["freeze", "", 123, true, null]) {
        let caught;
        try { installNoEval({ protoPollution: bad }); } catch (e) { caught = e; }
        if (!(caught instanceof TypeError) || !/protoPollution/.test(caught.message)) {
          throw new Error("Expected TypeError for protoPollution=" + JSON.stringify(bad) + ", got " + String(caught));
        }
      }
      console.log("PROTO_VALIDATION_OK");
    `);
    expect(valOut.trim()).toBe("PROTO_VALIDATION_OK");
  });
});

describe("no-eval ESM data:/blob: import blocking (blockDataImports)", () => {
  it("blocks data:, DATA:, and blob: imports by default on Node >= 22.15, supports auditMode and explicit allowEvalAsync", () => {
    const { stdout, stderr } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
      const guard = installNoEval({ logViolations: true });

      if (!hasRegisterHooks) {
        if (!guard.isLocked()) throw new Error("Expected locked even without registerHooks");
        if (!guard.getPatchFailures().includes("module.registerHooks(data_import)")) {
          throw new Error("Expected module.registerHooks(data_import) in patchFailures on Node < 22.15");
        }
        console.log("DATA_IMPORT_NODE20_FALLBACK_OK");
      } else {
        for (const spec of [
          "data:text/javascript,export default 42",
          "DATA:text/javascript,export default 43",
          "  data:text/javascript,export default 44",
          "blob:https://example.com/12345",
        ]) {
          let caught;
          try { await import(spec); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "data_import") {
            throw new Error("Expected NoEvalViolationError(data_import) for " + spec + ", got " + String(caught));
          }
        }

        // Default allowEvalAsync (omitted types) must NOT permit data_import
        let defaultOptOutErr;
        try {
          await guard.allowEvalAsync(() => import("data:text/javascript,export default 99"));
        } catch (e) {
          defaultOptOutErr = e;
        }
        if (!(defaultOptOutErr instanceof NoEvalViolationError) || defaultOptOutErr.violation.type !== "data_import") {
          throw new Error("Default allowEvalAsync unexpectedly allowed data_import!");
        }

        // Explicit allowEvalAsync({ types: ["data_import"] }) permits data: import
        const allowedMod = await guard.allowEvalAsync(
          () => import("data:text/javascript,export default 42"),
          { types: ["data_import"] },
        );
        if (allowedMod.default !== 42) {
          throw new Error("Explicit data_import allowEvalAsync failed");
        }
        console.log("DATA_IMPORT_ENFORCE_OK");
      }
    `);

    if (stdout.trim() === "DATA_IMPORT_ENFORCE_OK") {
      expect(stderr).toContain("[NO_EVAL_VIOLATION]");
      expect(stderr).toContain('"type":"data_import"');
      expect(stderr).toContain('"path":"import(data:)"');
      expect(stderr).toContain('"path":"import(blob:)"');
    } else {
      expect(stdout.trim()).toBe("DATA_IMPORT_NODE20_FALLBACK_OK");
    }

    // auditMode and blockDataImports: false
    const { stdout: auditOut, stderr: auditErr } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ auditMode: true, logViolations: true });
      const mod = await import("data:text/javascript,export default 77");
      if (mod.default !== 77) throw new Error("auditMode data import failed");
      console.log(typeof nodeModule.registerHooks === "function" ? "DATA_AUDIT_OK" : "DATA_AUDIT_NODE20_OK");
    `);
    if (auditOut.trim() === "DATA_AUDIT_OK") {
      expect(auditErr).toContain('"mode":"audit"');
      expect(auditErr).toContain('"type":"data_import"');
    } else {
      expect(auditOut.trim()).toBe("DATA_AUDIT_NODE20_OK");
    }

    const { stdout: offOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      const guard = installNoEval({ blockDataImports: false, logViolations: false });
      const mod = await import("data:text/javascript,export default 88");
      if (mod.default !== 88) throw new Error("blockDataImports: false failed");
      if (guard.getViolations().length !== 0) throw new Error("Unexpected violations when blockDataImports: false");
      console.log("DATA_OFF_OK");
    `);
    expect(offOut.trim()).toBe("DATA_OFF_OK");
  });
});

describe("no-eval Node built-in module & native addon gating (blockBuiltins)", () => {
  it("blocks ESM/CJS built-ins, process.getBuiltinModule, Worker({ eval: true }), and process.dlopen while allowing normal file Workers", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-worker-"));
    const workerFile = path.join(tmpDir, "safe-worker.mjs");
    fs.writeFileSync(
      workerFile,
      'import { parentPort } from "node:worker_threads";\nparentPort?.postMessage("WORKER_FILE_OK");\n',
    );
    try {
      const { stdout, stderr } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
        const hasGetBuiltin = typeof process.getBuiltinModule === "function";
        const req = nodeModule.createRequire(import.meta.url);

        // Pre-grab Worker class before lockdown to test Worker({ eval: true }) guard even when worker_threads is blocked
        const preWt = req("node:worker_threads");

        const guard = installNoEval({
          blockBuiltins: {
            blockNativeAddons: true,
            blockWorkerEval: true,
          },
          logViolations: true,
        });

        const expectBlocked = async (label, fn, expectedType, expectedPath) => {
          let caught;
          try { await fn(); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError)) {
            throw new Error(label + ": expected NoEvalViolationError, got " + String(caught));
          }
          if (caught.violation.type !== expectedType) {
            throw new Error(label + ": expected type " + expectedType + ", got " + caught.violation.type);
          }
          if (expectedPath && caught.violation.path !== expectedPath) {
            throw new Error(label + ": expected path " + expectedPath + ", got " + caught.violation.path);
          }
        };

        // CJS require() blocked across Node 20, 22, and 24
        await expectBlocked("require(node:child_process)", () => req("node:child_process"), "builtin_module", "node:child_process");
        await expectBlocked("require(child_process)", () => req("child_process"), "builtin_module", "node:child_process");
        await expectBlocked("require(node:vm)", () => req("node:vm"), "builtin_module", "node:vm");
        await expectBlocked("require(vm)", () => req("vm"), "builtin_module", "node:vm");

        // Non-blocked built-in continues working
        if (typeof req("node:path").join !== "function") {
          throw new Error("Non-blocked node:path should remain usable");
        }

        // ESM import() blocked on Node >= 22.15 (registerHooks)
        if (hasRegisterHooks) {
          await expectBlocked("import(node:vm)", () => import("node:vm"), "builtin_module", "node:vm");
          await expectBlocked("import(vm)", () => import("vm"), "builtin_module", "node:vm");
          await expectBlocked("import(node:vm?bust=1)", () => import("node:vm?bust=1"), "builtin_module", "node:vm");
          await expectBlocked("import(node:inspector/promises)", () => import("node:inspector/promises"), "builtin_module", "node:inspector/promises");
        } else {
          if (!guard.getPatchFailures().includes("module.registerHooks(builtin_module)")) {
            throw new Error("Expected module.registerHooks(builtin_module) in patchFailures on Node < 22.15");
          }
        }

        // process.getBuiltinModule() blocked on runtimes that expose it
        if (hasGetBuiltin) {
          await expectBlocked("getBuiltinModule(node:vm)", () => process.getBuiltinModule("node:vm"), "builtin_module", "process.getBuiltinModule(vm)");
          await expectBlocked("getBuiltinModule(inspector/promises)", () => process.getBuiltinModule("inspector/promises"), "builtin_module", "process.getBuiltinModule(inspector/promises)");
          if (!process.getBuiltinModule("node:path")) {
            throw new Error("Non-blocked getBuiltinModule(node:path) should work");
          }
        }

        // worker_threads.Worker({ eval: true }) blocked (including TOCTOU getter!)
        await expectBlocked("new Worker(eval: true)", () => new preWt.Worker("1+1", { eval: true }), "builtin_module", "worker_threads.Worker(eval)");

        let flipCount = 0;
        const toctouOpts = { execArgv: [], get eval() { flipCount += 1; return flipCount > 1; } };
        let toctouErr;
        try {
          const w = new preWt.Worker(${JSON.stringify(workerFile)}, toctouOpts);
          const msg = await new Promise((resolve, reject) => {
            w.once("message", resolve);
            w.once("error", reject);
          });
          await w.terminate();
          if (msg !== "WORKER_FILE_OK") throw new Error("Unexpected TOCTOU worker message: " + msg);
        } catch (e) {
          toctouErr = e;
        }
        if (toctouErr) {
          throw new Error("Expected pinned eval: false file worker to succeed safely, got " + String(toctouErr));
        }

        // Normal file-path Worker passes straight through
        const fileWorker = new preWt.Worker(${JSON.stringify(workerFile)}, { execArgv: [] });
        const fileMsg = await new Promise((resolve, reject) => {
          fileWorker.once("message", resolve);
          fileWorker.once("error", reject);
        });
        await fileWorker.terminate();
        if (fileMsg !== "WORKER_FILE_OK") {
          throw new Error("Normal file Worker failed: " + String(fileMsg));
        }

        // process.dlopen blocked when blockNativeAddons: true
        await expectBlocked("process.dlopen", () => process.dlopen({ exports: {} }, "/nonexistent.node"), "native_addon", "process.dlopen");

        // Default allowEval() (omitted types) MUST NOT allow builtin_module or native_addon
        await expectBlocked("default allowEval -> require(vm)", () => guard.allowEval(() => req("node:vm")), "builtin_module");
        await expectBlocked("default allowEval -> dlopen", () => guard.allowEval(() => process.dlopen({ exports: {} }, "/x.node")), "native_addon");

        // Explicit allowEval({ types: ["builtin_module"] }) allows require(node:vm) and getBuiltinModule
        const vmMod = guard.allowEval(() => req("node:vm"), { types: ["builtin_module"] });
        if (typeof vmMod.runInNewContext !== "function") {
          throw new Error("Explicit builtin_module allowEval failed");
        }
        if (hasGetBuiltin) {
          const vmBuiltin = guard.allowEval(() => process.getBuiltinModule("node:vm"), { types: ["builtin_module"] });
          if (typeof vmBuiltin.runInNewContext !== "function") {
            throw new Error("Explicit builtin_module allowEval failed for getBuiltinModule");
          }
        }

        console.log("BUILTINS_CORE_OK");
      `);
      expect(stdout.trim()).toBe("BUILTINS_CORE_OK");
      expect(stderr).toContain("[NO_EVAL_VIOLATION]");
      expect(stderr).toContain('"type":"builtin_module"');
      expect(stderr).toContain('"type":"native_addon"');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces per-package allowPackages across plain, scoped, and pnpm-style node_modules paths", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-pkgs-"));
    const writeFile = (rel: string, content: string): string => {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };

    const trustedMjs = writeFile(
      "node_modules/trusted-pkg/index.mjs",
      [
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url);",
        'export const loadVmEsm = () => import("node:vm");',
        'export const loadVmCjs = () => req("node:vm");',
        'export const loadVmBuiltin = () => process.getBuiltinModule("node:vm");',
        'export const loadCpCjs = () => req("node:child_process");',
        'export const loadCpEsm = () => import("node:child_process");',
      ].join("\n"),
    );
    const scopedMjs = writeFile(
      "node_modules/@scope/worker-pkg/index.mjs",
      [
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url);",
        'export const loadWtCjs = () => req("node:worker_threads");',
        'export const loadWtEsm = () => import("node:worker_threads");',
        'export const loadVmCjs = () => req("node:vm");',
      ].join("\n"),
    );
    const pnpmMjs = writeFile(
      "node_modules/.pnpm/pino@9.0.0/node_modules/pino/index.mjs",
      [
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url);",
        'export const loadWtCjs = () => req("node:worker_threads");',
        'export const loadWtEsm = () => import("node:worker_threads");',
      ].join("\n"),
    );
    const untrustedMjs = writeFile(
      "node_modules/untrusted-pkg/index.mjs",
      [
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url);",
        'export const loadVmCjs = () => req("node:vm");',
        'export const loadVmEsm = () => import("node:vm");',
        'export const loadVmBuiltin = () => process.getBuiltinModule("node:vm");',
      ].join("\n"),
    );

    try {
      const { stdout } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
        import * as trusted from ${JSON.stringify(pathToFileURL(trustedMjs).href)};
        import * as scoped from ${JSON.stringify(pathToFileURL(scopedMjs).href)};
        import * as pinoPkg from ${JSON.stringify(pathToFileURL(pnpmMjs).href)};
        import * as untrusted from ${JSON.stringify(pathToFileURL(untrustedMjs).href)};

        const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
        const hasGetBuiltin = typeof process.getBuiltinModule === "function";
        const frozenScopedRe = Object.freeze(/^@scope\\/worker-pkg$/g);

        const guard = installNoEval({
          blockBuiltins: {
            allowPackages: [
              { package: "trusted-pkg", builtins: ["node:vm"] },
              { package: frozenScopedRe, builtins: ["worker_threads"] },
              { package: "pino", builtins: ["worker_threads"] },
            ],
          },
          logViolations: false,
        });

        // Allowed package + allowed built-in succeeds with zero violations!
        if (typeof trusted.loadVmCjs().runInNewContext !== "function") throw new Error("trusted CJS vm failed");
        if (hasRegisterHooks) {
          if (typeof (await trusted.loadVmEsm()).runInNewContext !== "function") throw new Error("trusted ESM vm failed");
        }
        if (hasGetBuiltin) {
          if (typeof trusted.loadVmBuiltin().runInNewContext !== "function") throw new Error("trusted getBuiltinModule(vm) failed");
        }
        if (typeof scoped.loadWtCjs().Worker !== "function") throw new Error("scoped CJS worker_threads failed");
        if (hasRegisterHooks) {
          if (typeof (await scoped.loadWtEsm()).Worker !== "function") throw new Error("scoped ESM worker_threads failed");
        }
        if (typeof pinoPkg.loadWtCjs().Worker !== "function") throw new Error("pnpm pino CJS worker_threads failed");
        if (hasRegisterHooks) {
          if (typeof (await pinoPkg.loadWtEsm()).Worker !== "function") throw new Error("pnpm pino ESM worker_threads failed");
        }
        if (guard.getViolations().length !== 0) {
          throw new Error("Allowlisted packages should not record violations: " + JSON.stringify(guard.getViolations()));
        }

        // Allowed package + UNLISTED built-in MUST be blocked!
        const expectBlocked = async (label, fn) => {
          let caught;
          try { await fn(); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
            throw new Error(label + ": expected NoEvalViolationError(builtin_module), got " + String(caught));
          }
        };
        await expectBlocked("trusted -> child_process CJS", () => trusted.loadCpCjs());
        if (hasRegisterHooks) {
          await expectBlocked("trusted -> child_process ESM", () => trusted.loadCpEsm());
        }
        await expectBlocked("scoped -> vm CJS", () => scoped.loadVmCjs());

        // Untrusted package MUST be blocked for every blocked built-in!
        await expectBlocked("untrusted -> vm CJS", () => untrusted.loadVmCjs());
        if (hasRegisterHooks) {
          await expectBlocked("untrusted -> vm ESM", () => untrusted.loadVmEsm());
        }
        if (hasGetBuiltin) {
          await expectBlocked("untrusted -> vm getBuiltinModule", () => untrusted.loadVmBuiltin());
        }

        console.log("ALLOW_PACKAGES_OK");
      `);
      expect(stdout.trim()).toBe("ALLOW_PACKAGES_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports auditMode for blockBuiltins and fail-closed validation of blockBuiltins / blockDataImports", () => {
    const { stdout: auditOut, stderr: auditErr } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      const req = nodeModule.createRequire(import.meta.url);
      installNoEval({ auditMode: true, blockBuiltins: true, logViolations: true });
      const vm = req("node:vm");
      if (typeof vm.runInNewContext !== "function") throw new Error("auditMode vm require failed");
      console.log("BUILTINS_AUDIT_OK");
    `);
    expect(auditOut.trim()).toBe("BUILTINS_AUDIT_OK");
    expect(auditErr).toContain('"mode":"audit"');
    expect(auditErr).toContain('"type":"builtin_module"');

    const { stdout: valOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      const badCases = [
        { blockDataImports: "yes" },
        { blockBuiltins: [] },
        { blockBuiltins: [""] },
        { blockBuiltins: ["  "] },
        { blockBuiltins: ["node:"] },
        { blockBuiltins: ["child process"] },
        { blockBuiltins: "vm" },
        { blockBuiltins: null },
        { blockBuiltins: { modules: [""] } },
        { blockBuiltins: { allowPackages: "pino" } },
        { blockBuiltins: { allowPackages: [null] } },
        { blockBuiltins: { allowPackages: [{ package: "", builtins: ["vm"] }] } },
        { blockBuiltins: { allowPackages: [{ package: "pino", builtins: [] }] } },
        { blockBuiltins: { allowPackages: [{ package: /(?:)/, builtins: ["vm"] }] } },
        { blockBuiltins: { blockNativeAddons: "yes" } },
        { blockBuiltins: { blockWorkerEval: 1 } },
      ];
      for (const bad of badCases) {
        let caught;
        try { installNoEval(bad); } catch (e) { caught = e; }
        if (!(caught instanceof Error)) {
          throw new Error("Expected validation error for " + JSON.stringify(bad));
        }
      }
      console.log("BUILTINS_VALIDATION_OK");
    `);
    expect(valOut.trim()).toBe("BUILTINS_VALIDATION_OK");
  });

  it("enforces policy-downgrade checks for protoPollution, blockDataImports, and blockBuiltins", () => {
    const expectDowngrade = (
      firstOpts: string,
      secondOpts: string,
      expectedMsgPattern: string,
    ): void => {
      const { stdout } = runIsolated(`
        import { installNoEval } from ${JSON.stringify(distIndexUrl)};
        installNoEval(${firstOpts});
        let caught;
        try { installNoEval(${secondOpts}); } catch (e) { caught = e; }
        if (!(caught instanceof Error) || !new RegExp(${JSON.stringify(expectedMsgPattern)}).test(caught.message)) {
          throw new Error("Expected downgrade error matching " + ${JSON.stringify(expectedMsgPattern)} + ", got " + String(caught));
        }
        console.log("DOWNGRADE_CAUGHT_OK");
      `);
      expect(stdout.trim()).toBe("DOWNGRADE_CAUGHT_OK");
    };

    expectDowngrade(
      '{ protoPollution: "allow", logViolations: false }',
      '{ protoPollution: "seal", logViolations: false }',
      "protoPollution",
    );
    expectDowngrade(
      '{ protoPollution: "seal", logViolations: false }',
      '{ protoPollution: "strict", logViolations: false }',
      "protoPollution",
    );
    expectDowngrade(
      "{ blockDataImports: false, logViolations: false }",
      "{ blockDataImports: true, logViolations: false }",
      "blockDataImports",
    );
    expectDowngrade(
      "{ blockBuiltins: false, logViolations: false }",
      "{ blockBuiltins: true, logViolations: false }",
      "built-in module",
    );
    expectDowngrade(
      '{ blockBuiltins: ["vm"], logViolations: false }',
      '{ blockBuiltins: ["vm", "child_process"], logViolations: false }',
      "child_process",
    );
    expectDowngrade(
      "{ blockBuiltins: { blockNativeAddons: false }, logViolations: false }",
      "{ blockBuiltins: { blockNativeAddons: true }, logViolations: false }",
      "blockNativeAddons",
    );
    expectDowngrade(
      "{ blockBuiltins: { blockWorkerEval: false }, logViolations: false }",
      "{ blockBuiltins: { blockWorkerEval: true }, logViolations: false }",
      "blockWorkerEval",
    );
    expectDowngrade(
      '{ blockBuiltins: { allowPackages: [{ package: "pino", builtins: ["worker_threads"] }] }, logViolations: false }',
      "{ blockBuiltins: true, logViolations: false }",
      "allowPackages",
    );

    // Stronger active policies MUST satisfy weaker/equivalent requests without Array.prototype.sort
    const { stdout: okOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      Object.defineProperty(Array.prototype, "sort", {
        value() { throw new Error("Array.prototype.sort must not be called"); },
        configurable: true,
        writable: true,
      });
      installNoEval({
        protoPollution: "strict",
        blockDataImports: true,
        blockBuiltins: {
          modules: ["vm", "child_process", "worker_threads"],
          allowPackages: [{ package: "pino", builtins: ["worker_threads", "vm"] }],
          blockNativeAddons: true,
          blockWorkerEval: true,
        },
        logViolations: false,
      });
      // Weaker request (default installNoEval with blockBuiltins: false, protoPollution: "seal") succeeds
      const h1 = installNoEval({ logViolations: false });
      // Reordered allowPackages builtins succeeds
      const h2 = installNoEval({
        protoPollution: "seal",
        blockBuiltins: {
          modules: ["vm"],
          allowPackages: [{ package: "pino", builtins: ["vm", "worker_threads"] }],
        },
        logViolations: false,
      });
      if (!h1.isLocked() || !h2.isLocked()) throw new Error("Expected locked handles");
      console.log("STRONGER_POLICY_OK");
    `);
    expect(okOut.trim()).toBe("STRONGER_POLICY_OK");
  });
});
