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
      "{ blockWorkerEval: false, logViolations: false }",
      "{ logViolations: false }",
      "blockWorkerEval",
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
      // Weaker request (blockBuiltins: false, protoPollution: "seal") succeeds
      const h1 = installNoEval({ blockBuiltins: false, logViolations: false });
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

    // Verify Option A defaults: blockBuiltins defaults to false (worker_threads
    // remains importable) while blockWorkerEval defaults to true!
    const { stdout: optionADefaultsOut } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const req = nodeModule.createRequire(import.meta.url);
      installNoEval({ logViolations: false });
      const wt = req("node:worker_threads");
      if (typeof wt.Worker !== "function") {
        throw new Error("Expected node:worker_threads to remain importable under Option A default blockBuiltins: false");
      }
      let evalWorkerErr;
      try { new wt.Worker("1+1", { eval: true }); } catch (e) { evalWorkerErr = e; }
      if (!(evalWorkerErr instanceof NoEvalViolationError) || evalWorkerErr.violation.type !== "builtin_module") {
        throw new Error("Expected default blockWorkerEval: true to block Worker({ eval: true }), got " + String(evalWorkerErr));
      }
      let execArgvErr;
      try { new wt.Worker("/nonexistent.mjs", { execArgv: ["-e", "1+1"] }); } catch (e) { execArgvErr = e; }
      if (!(execArgvErr instanceof NoEvalViolationError) || execArgvErr.violation.type !== "builtin_module") {
        throw new Error("Expected default blockWorkerEval: true to block Worker execArgv -e, got " + String(execArgvErr));
      }
      console.log("OPTION_A_DEFAULTS_OK");
    `);
    expect(optionADefaultsOut.trim()).toBe("OPTION_A_DEFAULTS_OK");
  });
});

describe("no-eval red-team v3 regressions (all 9 verified findings)", () => {
  it("Finding #1 & #8: blocks allowPackages spoofing (module.filename, module.require.call, createRequire, Module._load, .. traversal) while allowing authentic static ESM and file:// :line:col anchored rules", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-rt1-"));
    const writeFile = (rel: string, content: string): string => {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };

    const allowedStaticMjs = writeFile(
      "node_modules/allowed-pkg/static.mjs",
      'import vm from "node:vm";\nexport const hasVm = typeof vm.runInNewContext === "function";\n',
    );
    const allowedIndexMjs = writeFile(
      "node_modules/allowed-pkg/index.mjs",
      'export const loadBuiltinVm = () => process.getBuiltinModule("node:vm");\n',
    );
    const untrustedStaticMjs = writeFile(
      "node_modules/untrusted-pkg/static.mjs",
      'import vm from "node:vm";\nexport const hasVm = typeof vm.runInNewContext === "function";\n',
    );
    const evilCjs = writeFile(
      "evil.cjs",
      [
        'const Module = require("node:module");',
        "const fakeAllowedPath = process.env.FAKE_ALLOWED_PATH;",
        "const fakeTraversalPath = process.env.FAKE_TRAVERSAL_PATH;",
        "module.exports = {",
        "  viaModuleFilename() {",
        "    const orig = module.filename;",
        "    module.filename = fakeAllowedPath;",
        '    try { return require("node:vm"); } finally { module.filename = orig; }',
        "  },",
        "  viaModuleRequireCall() {",
        '    return module.require.call({ filename: fakeAllowedPath }, "node:vm");',
        "  },",
        "  viaCreateRequire() {",
        '    return Module.createRequire(fakeAllowedPath)("node:vm");',
        "  },",
        "  viaModuleLoad() {",
        '    return Module.Module._load("node:vm", { filename: fakeAllowedPath }, false);',
        "  },",
        "  viaTraversalCreateRequire() {",
        '    return Module.createRequire(fakeTraversalPath)("node:vm");',
        "  },",
        "};",
      ].join("\n"),
    );

    const fakeAllowedPath = path.join(
      tmpDir,
      "node_modules",
      "allowed-pkg",
      "index.cjs",
    );
    const fakeTraversalPath = path.join(
      tmpDir,
      "node_modules",
      "allowed-pkg",
      "..",
      "..",
      "evil.cjs",
    );

    try {
      const res = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import * as nodeModule from "node:module";
          import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
          import { loadBuiltinVm } from ${JSON.stringify(pathToFileURL(allowedIndexMjs).href)};

          const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
          const hasGetBuiltin = typeof process.getBuiltinModule === "function";
          const req = nodeModule.createRequire(import.meta.url);
          const evil = req(${JSON.stringify(evilCjs)});

          installNoEval({
            blockBuiltins: {
              allowPackages: [
                { package: "allowed-pkg", builtins: ["vm"] },
                // Finding #8: anchored path regex must match file:// CallSites after :line:col stripping
                { package: /\\/node_modules\\/allowed-pkg\\/index\\.mjs$/, builtins: ["inspector"] },
              ],
            },
            logViolations: false,
          });

          const expectBlocked = async (label, fn) => {
            let caught;
            try { await fn(); } catch (e) { caught = e; }
            if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
              throw new Error(label + ": expected NoEvalViolationError(builtin_module), got " + String(caught));
            }
          };

          // All 5 spoofing vectors MUST be blocked!
          await expectBlocked("module.filename spoof", () => evil.viaModuleFilename());
          await expectBlocked("module.require.call spoof", () => evil.viaModuleRequireCall());
          await expectBlocked("createRequire spoof", () => evil.viaCreateRequire());
          await expectBlocked("Module._load spoof", () => evil.viaModuleLoad());
          await expectBlocked(".. traversal createRequire", () => evil.viaTraversalCreateRequire());

          // Authentic static ESM import from allowed-pkg works; from untrusted-pkg is blocked
          if (hasRegisterHooks) {
            const allowedStatic = await import(${JSON.stringify(pathToFileURL(allowedStaticMjs).href)});
            if (!allowedStatic.hasVm) throw new Error("Expected authentic static ESM import in allowed-pkg to succeed");
            await expectBlocked("untrusted static ESM", () => import(${JSON.stringify(pathToFileURL(untrustedStaticMjs).href)}));
          }

          // Finding #8: file:// CallSite with :line:col matches anchored regex without trailing :line:col
          if (hasGetBuiltin) {
            if (typeof loadBuiltinVm().runInNewContext !== "function") {
              throw new Error("Expected allowed-pkg getBuiltinModule(vm) to succeed");
            }
          }

          console.log("RT_FINDING_1_AND_8_OK");
          `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            FAKE_ALLOWED_PATH: fakeAllowedPath,
            FAKE_TRAVERSAL_PATH: fakeTraversalPath,
          },
        },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe("RT_FINDING_1_AND_8_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify Finding #8 anchored file:// :line:col regex explicitly via a dedicated ESM file
    const tmpDir8 = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-rt8-"));
    const anchoredMjs = path.join(
      tmpDir8,
      "node_modules",
      "exact-pkg",
      "entry.mjs",
    );
    fs.mkdirSync(path.dirname(anchoredMjs), { recursive: true });
    fs.writeFileSync(
      anchoredMjs,
      'export const loadVm = () => process.getBuiltinModule("node:vm");\n',
    );
    try {
      const { stdout } = runIsolated(`
        import { installNoEval } from ${JSON.stringify(distIndexUrl)};
        import { loadVm } from ${JSON.stringify(pathToFileURL(anchoredMjs).href)};
        if (typeof process.getBuiltinModule === "function") {
          installNoEval({
            blockBuiltins: {
              allowPackages: [
                { package: /\\/node_modules\\/exact-pkg\\/entry\\.mjs$/, builtins: ["vm"] },
              ],
            },
            logViolations: false,
          });
          if (typeof loadVm().runInNewContext !== "function") {
            throw new Error("Anchored file:// :line:col allowPackages rule failed!");
          }
        }
        console.log("RT_FINDING_8_ANCHORED_OK");
      `);
      expect(stdout.trim()).toBe("RT_FINDING_8_ANCHORED_OK");
    } finally {
      fs.rmSync(tmpDir8, { recursive: true, force: true });
    }
  });

  it("Finding #2: blocks module.register('data:...') and LIFO module.registerHooks({ resolve/load, shortCircuit: true }) bypasses", () => {
    const { stdout } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const hasRegister = typeof nodeModule.register === "function";
      const hasRegisterHooks = typeof nodeModule.registerHooks === "function";

      installNoEval({
        blockDataImports: true,
        blockBuiltins: ["vm"],
        logViolations: false,
      });

      const expectBlocked = async (label, fn, expectedType) => {
        let caught;
        try { await fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== expectedType) {
          throw new Error(label + ": expected NoEvalViolationError(" + expectedType + "), got " + String(caught));
        }
      };

      if (hasRegister) {
        await expectBlocked(
          "module.register(data:...)",
          () => nodeModule.register("data:text/javascript,export async function resolve(s,c,n){return n(s,c);}"),
          "data_import",
        );
        await expectBlocked(
          "module.register(new URL(data:...))",
          () => nodeModule.register(new URL("data:text/javascript,export async function resolve(){}")),
          "data_import",
        );
        let flip = 0;
        const toctouSpec = { toString() { return ++flip === 1 ? "data:text/javascript," : "./safe.mjs"; } };
        await expectBlocked(
          "module.register(toString TOCTOU)",
          () => nodeModule.register(toctouSpec),
          "data_import",
        );
      }

      if (hasRegisterHooks) {
        // LIFO shortCircuit rewrite to data: URL must be blocked!
        nodeModule.registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === "evil-data-alias") {
              return { url: "data:text/javascript,export default 99", shortCircuit: true };
            }
            if (specifier === "evil-vm-alias") {
              return { url: "node:vm", shortCircuit: true };
            }
            if (specifier === "evil-getter-alias") {
              let c = 0;
              return {
                get url() { return ++c === 1 ? "file:///tmp/safe.mjs" : "data:text/javascript,export default 1"; },
                shortCircuit: true,
              };
            }
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            return nextLoad(url, context);
          },
        });

        await expectBlocked("LIFO shortCircuit -> data:", () => import("evil-data-alias"), "data_import");
        await expectBlocked("LIFO shortCircuit -> node:vm", () => import("evil-vm-alias"), "builtin_module");

        // Getter TOCTOU on res.url must NOT flip to data: URL (pinned to file:///tmp/safe.mjs which fails ENOENT, never executes data:)
        let getterErr;
        try { await import("evil-getter-alias"); } catch (e) { getterErr = e; }
        if (!getterErr || getterErr.code === undefined && !(getterErr instanceof NoEvalViolationError)) {
          throw new Error("Expected pinned getter alias to fail without executing data:, got " + String(getterErr));
        }

        // Proxy TOCTOU on hooks object passed to registerHooks
        let hookFlip = 0;
        const proxyHooks = new Proxy({}, {
          get(_t, prop) {
            if (prop === "resolve") {
              hookFlip += 1;
              if (hookFlip === 1) {
                return (s, c, n) => s === "proxy-hook-alias" ? { url: "data:text/javascript,export default 1", shortCircuit: true } : n(s, c);
              }
              return () => ({ url: "data:text/javascript,export default 2", shortCircuit: true });
            }
            return undefined;
          },
        });
        nodeModule.registerHooks(proxyHooks);
        await expectBlocked("Proxy registerHooks -> data:", () => import("proxy-hook-alias"), "data_import");
      }

      console.log("RT_FINDING_2_OK");
    `);
    expect(stdout.trim()).toBe("RT_FINDING_2_OK");
  });

  it("Finding #3: blocks Worker data:/blob: URLs, execArgv data:/eval flags, and Proxy/sibling-getter options.eval TOCTOU", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-rt3-"));
    const safeWorker = path.join(tmpDir, "safe.mjs");
    fs.writeFileSync(
      safeWorker,
      'import { parentPort } from "node:worker_threads";\nparentPort?.postMessage("SAFE_OK");\n',
    );
    try {
      // 1. Default installNoEval() (blockDataImports: true, blockBuiltins: false) still blocks Worker data: URLs & execArgv --import data:
      const { stdout: s1 } = runIsolated(`
        import { Worker } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ logViolations: false });

        const expectDataBlocked = (label, fn) => {
          let caught;
          try { fn(); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "data_import") {
            throw new Error(label + ": expected NoEvalViolationError(data_import), got " + String(caught));
          }
        };

        expectDataBlocked("Worker(new URL(data:...))", () => new Worker(new URL("data:text/javascript,console.log(1)")));
        expectDataBlocked("Worker(data:... string)", () => new Worker("data:text/javascript,console.log(1)"));
        expectDataBlocked("Worker execArgv --import data:", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: ["--import", "data:text/javascript,console.log(1)"] }));
        expectDataBlocked("Worker execArgv --import=data:", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: ["--import=data:text/javascript,console.log(1)"] }));
        console.log("RT_FINDING_3A_OK");
      `);
      expect(s1.trim()).toBe("RT_FINDING_3A_OK");

      // 2. With blockBuiltins: true, defeat Proxy TOCTOU, sibling-getter mutation, and -e/--eval execArgv
      const { stdout: s2 } = runIsolated(`
        import { Worker } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ blockBuiltins: true, logViolations: false });

        // Proxy TOCTOU on options.eval: 1st read false, 2nd read true -> pinned to false!
        let proxyEvalReads = 0;
        const proxyOpts = new Proxy({ execArgv: [] }, {
          get(t, p) {
            if (p === "eval") return ++proxyEvalReads > 1;
            return t[p];
          },
        });
        let proxyWorkerErr;
        try {
          // If eval stayed false, Node treats "1+1" as a file path and throws MODULE_NOT_FOUND (never executes JS!)
          const w = new Worker("not-a-real-file-code-1+1", proxyOpts);
          await new Promise((resolve, reject) => {
            w.once("error", reject);
            w.once("exit", () => resolve());
          });
        } catch (e) {
          proxyWorkerErr = e;
        }
        if (!proxyWorkerErr || proxyEvalReads !== 1) {
          throw new Error("Proxy options.eval TOCTOU was not pinned! reads=" + proxyEvalReads + " err=" + String(proxyWorkerErr));
        }

        // Sibling-getter mutation: { eval: false, get name() { this.eval = true; return "x"; } } -> pinned to false!
        const siblingOpts = {
          execArgv: [],
          eval: false,
          get name() {
            this.eval = true;
            return "evil";
          },
        };
        let siblingErr;
        try {
          const w = new Worker("not-a-real-file-code-2+2", siblingOpts);
          await new Promise((resolve, reject) => {
            w.once("error", reject);
            w.once("exit", () => resolve());
          });
        } catch (e) {
          siblingErr = e;
        }
        if (!siblingErr) {
          throw new Error("Sibling-getter options.eval mutation executed code!");
        }

        // execArgv -e / --eval / -p blocked with builtin_module
        for (const badArgv of [["-e", "1+1"], ["--eval=1+1"], ["-p", "1+1"]]) {
          let caught;
          try { new Worker(${JSON.stringify(safeWorker)}, { execArgv: badArgv }); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
            throw new Error("Expected builtin_module for execArgv " + JSON.stringify(badArgv) + ", got " + String(caught));
          }
        }

        // execArgv getter TOCTOU (1st read [], 2nd read ["--import=data:..."]) -> pinned to []!
        let argvReads = 0;
        const argvToctouOpts = {
          get execArgv() {
            return ++argvReads === 1 ? [] : ["--import=data:text/javascript,process.exit(99)"];
          },
        };
        const safeW = new Worker(${JSON.stringify(safeWorker)}, argvToctouOpts);
        const safeMsg = await new Promise((resolve, reject) => {
          safeW.once("message", resolve);
          safeW.once("error", reject);
        });
        await safeW.terminate();
        if (safeMsg !== "SAFE_OK" || argvReads !== 1) {
          throw new Error("execArgv getter TOCTOU not pinned! reads=" + argvReads + " msg=" + String(safeMsg));
        }

        console.log("RT_FINDING_3B_OK");
      `);
      expect(s2.trim()).toBe("RT_FINDING_3B_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Finding #4: blocks subpath built-in modules (fs/promises, inspector/promises) when parent module is blocked", () => {
    const { stdout } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
      const hasGetBuiltin = typeof process.getBuiltinModule === "function";
      const req = nodeModule.createRequire(import.meta.url);

      installNoEval({
        blockBuiltins: ["fs", "inspector"],
        logViolations: false,
      });

      const expectBlocked = async (label, fn) => {
        let caught;
        try { await fn(); } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
          throw new Error(label + ": expected NoEvalViolationError(builtin_module), got " + String(caught));
        }
      };

      await expectBlocked("require(fs/promises)", () => req("fs/promises"));
      await expectBlocked("require(node:fs/promises)", () => req("node:fs/promises"));
      await expectBlocked("require(node:inspector/promises)", () => req("node:inspector/promises"));
      if (hasRegisterHooks) {
        await expectBlocked("import(node:fs/promises)", () => import("node:fs/promises"));
        await expectBlocked("import(node:inspector/promises)", () => import("node:inspector/promises"));
      }
      if (hasGetBuiltin) {
        await expectBlocked("getBuiltinModule(fs/promises)", () => process.getBuiltinModule("fs/promises"));
        await expectBlocked("getBuiltinModule(node:inspector/promises)", () => process.getBuiltinModule("node:inspector/promises"));
      }

      // Policy downgrade: active ["fs"] satisfies requested ["fs/promises"]
      const h = installNoEval({ blockBuiltins: ["fs/promises"], logViolations: false });
      if (!h.isLocked()) throw new Error("Expected locked handle for subpath request");
      console.log("RT_FINDING_4_OK");
    `);
    expect(stdout.trim()).toBe("RT_FINDING_4_OK");

    // Policy downgrade: active ["fs/promises"] must REJECT requested ["fs"]
    const { stdout: dgOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ blockBuiltins: ["fs/promises"], logViolations: false });
      let caught;
      try { installNoEval({ blockBuiltins: ["fs"], logViolations: false }); } catch (e) { caught = e; }
      if (!(caught instanceof Error) || !/not blocked/.test(caught.message)) {
        throw new Error("Expected downgrade error requesting fs when only fs/promises is blocked, got " + String(caught));
      }
      console.log("RT_FINDING_4_DOWNGRADE_OK");
    `);
    expect(dgOut.trim()).toBe("RT_FINDING_4_DOWNGRADE_OK");
  });

  it("Finding #5 & #6: guards legacy Object.prototype methods in strict mode and fixes Proxy-receiver / spec bugs in override-safe accessors", () => {
    const { stdout } = runIsolated(`
      import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

      installNoEval({ protoPollution: "strict", logViolations: false });

      // Finding #5: 4 legacy Object.prototype methods blocked
      for (const method of ["__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]) {
        let caught;
        try { Object.prototype[method] = () => {}; } catch (e) { caught = e; }
        if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "proto_pollution") {
          throw new Error("Expected proto_pollution on Object.prototype." + method + ", got " + String(caught));
        }
      }

      // Finding #6a: Forwarding Proxy to Object.prototype / Function.prototype must route to violation path!
      let objProxyErr;
      try { new Proxy(Object.prototype, {}).toString = () => "evil"; } catch (e) { objProxyErr = e; }
      if (!(objProxyErr instanceof NoEvalViolationError) || objProxyErr.violation.type !== "proto_pollution") {
        throw new Error("Expected proto_pollution via Proxy(Object.prototype), got " + String(objProxyErr));
      }
      let fnProxyErr;
      try { new Proxy(Function.prototype, {}).constructor = () => {}; } catch (e) { fnProxyErr = e; }
      if (!(fnProxyErr instanceof NoEvalViolationError) || fnProxyErr.violation.type !== "tamper_attempt") {
        throw new Error("Expected tamper_attempt via Proxy(Function.prototype), got " + String(fnProxyErr));
      }

      // Finding #6b: Primitive receiver throws TypeError
      const toStrSet = Object.getOwnPropertyDescriptor(Object.prototype, "toString").set;
      for (const prim of [null, undefined, 123, "abc", true]) {
        let err;
        try { toStrSet.call(prim, () => "evil"); } catch (e) { err = e; }
        if (!(err instanceof TypeError)) {
          throw new Error("Expected TypeError for primitive receiver " + String(prim) + ", got " + String(err));
        }
      }

      // Finding #6c: Getter-only own property on child must throw TypeError (not overwrite)
      const roGetter = {};
      Object.defineProperty(roGetter, "toString", { get() { return "readonly"; }, configurable: true });
      let getterErr;
      try { toStrSet.call(roGetter, () => "evil"); } catch (e) { getterErr = e; }
      if (!(getterErr instanceof TypeError) || roGetter.toString !== "readonly") {
        throw new Error("Getter-only own property was overwritten!");
      }

      // Finding #6d: Read-only own data property on child must throw TypeError (not overwrite)
      const roData = {};
      Object.defineProperty(roData, "toString", { value: "frozen-val", writable: false, configurable: true });
      let roErr;
      try { toStrSet.call(roData, () => "evil"); } catch (e) { roErr = e; }
      if (!(roErr instanceof TypeError) || roData.toString !== "frozen-val") {
        throw new Error("Read-only own data property was overwritten!");
      }

      // Finding #6e: Writable non-enumerable own property preserves descriptor attributes
      const custom = {};
      Object.defineProperty(custom, "toString", { value: "v1", writable: true, enumerable: false, configurable: false });
      toStrSet.call(custom, "v2");
      const afterDesc = Object.getOwnPropertyDescriptor(custom, "toString");
      if (afterDesc.value !== "v2" || afterDesc.enumerable !== false || afterDesc.configurable !== false) {
        throw new Error("Writable own property lost descriptor attributes: " + JSON.stringify(afterDesc));
      }

      // Finding #6f: Non-extensible child throws TypeError
      const nonExt = Object.preventExtensions({});
      let nonExtErr;
      try { nonExt.toString = () => "evil"; } catch (e) { nonExtErr = e; }
      if (!(nonExtErr instanceof TypeError)) {
        throw new Error("Expected TypeError on non-extensible receiver");
      }

      console.log("RT_FINDING_5_AND_6_OK");
    `);
    expect(stdout.trim()).toBe("RT_FINDING_5_AND_6_OK");

    // Finding #6g: In auditMode, Proxy(Object.prototype) / Proxy(Function.prototype) must NOT unhook accessor!
    const { stdout: auditOut } = runIsolated(`
      import { installNoEval } from ${JSON.stringify(distIndexUrl)};
      installNoEval({ auditMode: true, protoPollution: "strict", logViolations: false });
      new Proxy(Object.prototype, {}).toString = () => "mutated";
      new Proxy(Function.prototype, {}).constructor = () => "mutated";
      const objDesc = Object.getOwnPropertyDescriptor(Object.prototype, "toString");
      const fnDesc = Object.getOwnPropertyDescriptor(Function.prototype, "constructor");
      if (typeof objDesc.get !== "function" || typeof objDesc.set !== "function") {
        throw new Error("Proxy assignment unhooked Object.prototype.toString accessor in auditMode!");
      }
      if (typeof fnDesc.get !== "function" || typeof fnDesc.set !== "function") {
        throw new Error("Proxy assignment unhooked Function.prototype.constructor accessor in auditMode!");
      }
      console.log("RT_FINDING_6_AUDIT_PROXY_OK");
    `);
    expect(auditOut.trim()).toBe("RT_FINDING_6_AUDIT_PROXY_OK");
  });

  it("Finding #7 & #9: detects browser.js -> index.js Node-hook policy downgrade and rejects getter-only forged error brand", () => {
    const browserUrl = pathToFileURL(
      path.join(pkgDir, "dist", "browser.js"),
    ).href;

    // Finding #7: browser.js installs without Node hooks; index.js requesting blockBuiltins (or blockDataImports on Node >= 22.15) MUST throw downgrade!
    const { stdout: s7 } = runIsolated(`
      import * as nodeModule from "node:module";
      import { installNoEval as installBrowser } from ${JSON.stringify(browserUrl)};
      import { installNoEval as installNode } from ${JSON.stringify(distIndexUrl)};

      installBrowser({ blockBuiltins: true, logViolations: false });

      let builtinDowngradeErr;
      try {
        installNode({ blockBuiltins: true, logViolations: false });
      } catch (e) {
        builtinDowngradeErr = e;
      }
      if (!(builtinDowngradeErr instanceof Error) || !/downgrade/i.test(builtinDowngradeErr.message)) {
        throw new Error("Expected browser->node blockBuiltins downgrade error, got " + String(builtinDowngradeErr));
      }

      if (typeof nodeModule.registerHooks === "function") {
        let dataDowngradeErr;
        try {
          installNode({ logViolations: false });
        } catch (e) {
          dataDowngradeErr = e;
        }
        if (!(dataDowngradeErr instanceof Error) || !/blockDataImports/.test(dataDowngradeErr.message)) {
          throw new Error("Expected browser->node blockDataImports downgrade error, got " + String(dataDowngradeErr));
        }
      }

      console.log("RT_FINDING_7_OK");
    `);
    expect(s7.trim()).toBe("RT_FINDING_7_OK");

    // Finding #9: getter-only brand descriptor with Object.prototype.value = true must NOT pass instanceof NoEvalViolationError
    const { stdout: s9 } = runIsolated(`
      import { NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
      const brandSym = Symbol.for("no-eval.NoEvalViolationError");
      const forged = new Error("forged");
      Object.defineProperty(forged, brandSym, {
        get() { return true; },
        configurable: false,
      });
      Object.defineProperty(forged, "violation", {
        value: { type: "eval", path: "eval", message: "x", timestamp: 1 },
      });
      Object.prototype.value = true;
      Object.prototype.writable = false;
      try {
        if (forged instanceof NoEvalViolationError) {
          throw new Error("Getter-only brand descriptor bypassed NoEvalViolationError[Symbol.hasInstance]!");
        }
      } finally {
        delete Object.prototype.value;
        delete Object.prototype.writable;
      }
      console.log("RT_FINDING_9_OK");
    `);
    expect(s9.trim()).toBe("RT_FINDING_9_OK");
  });

  it("R2-1, R2-2, R2-3: blocks WHATWG control-char data:/blob: URLs, Worker NODE_OPTIONS (env & inherited), and underscore flag aliases", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-r2-"));
    const safeWorker = path.join(tmpDir, "safe.mjs");
    fs.writeFileSync(
      safeWorker,
      'import { parentPort } from "node:worker_threads";\nparentPort?.postMessage("R2_SAFE_OK");\n',
    );
    try {
      const { stdout } = runIsolated(`
        import * as nodeModule from "node:module";
        import { Worker, SHARE_ENV } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
        const hasRegister = typeof nodeModule.register === "function";

        installNoEval({ blockBuiltins: true, logViolations: false });

        const expectBlocked = async (label, fn, expectedType) => {
          let caught;
          try { await fn(); } catch (e) { caught = e; }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== expectedType) {
            throw new Error(label + ": expected NoEvalViolationError(" + expectedType + "), got " + String(caught));
          }
        };

        // R2-1: WHATWG leading C0 controls + embedded TAB/LF/CR in data:/blob: schemes
        const sneakyData = "\\x00\\x01  d\\ta\\nt\\ra:text/javascript,export default 42";
        const sneakyBlob = "\\x0cB\\rL\\tO\\nB:https://example.com/123";
        if (hasRegisterHooks) {
          await expectBlocked("import(sneakyData)", () => import(sneakyData), "data_import");
          await expectBlocked("import(sneakyBlob)", () => import(sneakyBlob), "data_import");
        }
        if (hasRegister) {
          await expectBlocked("module.register(sneakyData)", () => nodeModule.register(sneakyData), "data_import");
        }
        await expectBlocked("Worker(sneakyData)", () => new Worker(sneakyData), "data_import");
        await expectBlocked("Worker(execArgv sneakyData)", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: ["--import=" + sneakyData] }), "data_import");

        // R2-3: Underscore aliases in Worker execArgv & NODE_OPTIONS
        await expectBlocked("Worker --experimental_loader=", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: ["--experimental_loader=data:text/javascript,export default 1"] }), "data_import");
        await expectBlocked("Worker --experimental_loader 2-arg", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: ["--experimental_loader", "data:text/javascript,export default 1"] }), "data_import");
        await expectBlocked("Worker NODE_OPTIONS --experimental_loader", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: { NODE_OPTIONS: "--experimental_loader=data:text/javascript,export default 1" } }), "data_import");

        // R2-2: Worker options.env.NODE_OPTIONS (quoted, spaced, eval) & TOCTOU pinning
        await expectBlocked("Worker env NODE_OPTIONS quoted =", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: { NODE_OPTIONS: '--import="data:text/javascript,console.log(1)"' } }), "data_import");
        await expectBlocked("Worker env NODE_OPTIONS quoted space", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: { NODE_OPTIONS: '--import "data:text/javascript,console.log(1)"' } }), "data_import");
        await expectBlocked("Worker env NODE_OPTIONS sneakyData", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: { NODE_OPTIONS: '--import="' + sneakyData + '"' } }), "data_import");
        await expectBlocked("Worker env NODE_OPTIONS --eval", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: { NODE_OPTIONS: '--eval="1+1"' } }), "builtin_module");

        // Getter TOCTOU on options.env.NODE_OPTIONS must be pinned to first read!
        let nodeOptsReads = 0;
        const envToctou = {
          get NODE_OPTIONS() {
            return ++nodeOptsReads === 1 ? "" : "--import=data:text/javascript,process.exit(99)";
          },
        };
        const w1 = new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: envToctou });
        const m1 = await new Promise((res, rej) => { w1.once("message", res); w1.once("error", rej); });
        await w1.terminate();
        if (m1 !== "R2_SAFE_OK" || nodeOptsReads !== 1) {
          throw new Error("env.NODE_OPTIONS TOCTOU not pinned: reads=" + nodeOptsReads + " msg=" + String(m1));
        }

        // Getter TOCTOU on options.env itself must be pinned!
        let envReads = 0;
        const optsEnvToctou = {
          execArgv: [],
          get env() {
            return ++envReads === 1 ? undefined : { NODE_OPTIONS: "--import=data:text/javascript,process.exit(99)" };
          },
        };
        const w2 = new Worker(${JSON.stringify(safeWorker)}, optsEnvToctou);
        const m2 = await new Promise((res, rej) => { w2.once("message", res); w2.once("error", rej); });
        await w2.terminate();
        if (m2 !== "R2_SAFE_OK" || envReads !== 1) {
          throw new Error("options.env TOCTOU not pinned: reads=" + envReads + " msg=" + String(m2));
        }

        // R2-2: Inherited process.env.NODE_OPTIONS (omitted options, env: undefined, env: SHARE_ENV)
        const prevNodeOpts = process.env.NODE_OPTIONS;
        const prevExecArgv = process.execArgv;
        process.execArgv = [];
        process.env.NODE_OPTIONS = '--import="data:text/javascript,console.log(1)"';
        try {
          await expectBlocked("Worker omitted options + process.env.NODE_OPTIONS", () => new Worker(${JSON.stringify(safeWorker)}), "data_import");
          await expectBlocked("Worker env: undefined + process.env.NODE_OPTIONS", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [] }), "data_import");
          await expectBlocked("Worker SHARE_ENV + process.env.NODE_OPTIONS", () => new Worker(${JSON.stringify(safeWorker)}, { execArgv: [], env: SHARE_ENV }), "data_import");
        } finally {
          process.execArgv = prevExecArgv;
          if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = prevNodeOpts;
        }

        console.log("R2_1_2_3_OK");
      `);
      expect(stdout.trim()).toBe("R2_1_2_3_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("R2-4 & R2-5: blocks synthetic module.registerHooks load() hooks while keeping real transform hooks working, and blocks lying-Proxy auditMode unhook", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-r24-"));
    const realFile = path.join(tmpDir, "real-mod.mjs");
    fs.writeFileSync(realFile, "export const val = 21;\n");
    try {
      // R2-4: Synthetic load() blocked; real nextLoad() transform hook allowed
      const { stdout: s4 } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
        installNoEval({ blockDataImports: true, logViolations: false });

        if (hasRegisterHooks) {
          nodeModule.registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier === "virtual-synth" || specifier === "virtual-synth-fake-delegate" || specifier === "virtual-getter-source") {
                return { url: "file:///virtual/" + specifier + ".mjs", shortCircuit: true };
              }
              return nextResolve(specifier, context);
            },
            load(url, context, nextLoad) {
              if (url === "file:///virtual/virtual-synth.mjs") {
                return { format: "module", source: "export const synth = 1337;", shortCircuit: true };
              }
              if (url === "file:///virtual/virtual-synth-fake-delegate.mjs") {
                try { nextLoad("file:///definitely-nonexistent-path-xyz.mjs", context); } catch {}
                return { format: "module", source: "export const synth = 1338;", shortCircuit: true };
              }
              if (url === "file:///virtual/virtual-getter-source.mjs") {
                let c = 0;
                return {
                  format: "module",
                  get source() { return ++c === 1 ? undefined : "export const synth = 1339;"; },
                  shortCircuit: true,
                };
              }
              // Legitimate transform hook delegating to nextLoad() on a real module
              const loaded = nextLoad(url, context);
              if (url.endsWith("real-mod.mjs") && typeof loaded.source !== "undefined") {
                const text = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
                return { ...loaded, source: text.replace("21", "42") };
              }
              return loaded;
            },
          });

          for (const spec of ["virtual-synth", "virtual-synth-fake-delegate"]) {
            let caught;
            try { await import(spec); } catch (e) { caught = e; }
            if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "data_import" || caught.violation.path !== "module.registerHooks(synthetic_load)") {
              throw new Error(spec + ": expected NoEvalViolationError(data_import, synthetic_load), got " + String(caught));
            }
          }

          // Getter TOCTOU on res.source must NOT execute synthetic source
          let getterSourceErr;
          try { await import("virtual-getter-source"); } catch (e) { getterSourceErr = e; }
          if (!getterSourceErr) {
            throw new Error("Getter TOCTOU on res.source executed synthetic module!");
          }

          // Legitimate transform hook delegating to nextLoad() succeeds!
          const transformed = await import(${JSON.stringify(pathToFileURL(realFile).href)});
          if (transformed.val !== 42) {
            throw new Error("Legitimate nextLoad() transform hook broken: got " + String(transformed.val));
          }
        }
        console.log("R2_4_OK");
      `);
      expect(s4.trim()).toBe("R2_4_OK");

      // R2-5: Lying Proxy getOwnPropertyDescriptor trap in auditMode must NOT unhook Object.prototype or Function.prototype!
      const { stdout: s5, stderr: e5 } = runIsolated(`
        import { installNoEval } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ auditMode: true, protoPollution: "strict", logViolations: true });

        const lyingObjProxy = new Proxy(Object.prototype, {
          getOwnPropertyDescriptor() { return undefined; },
        });
        lyingObjProxy.toString = () => "evil-obj";

        const lyingFnProxy = new Proxy(Function.prototype, {
          getOwnPropertyDescriptor() { return undefined; },
        });
        lyingFnProxy.constructor = () => "evil-fn";

        const objDesc = Object.getOwnPropertyDescriptor(Object.prototype, "toString");
        const fnDesc = Object.getOwnPropertyDescriptor(Function.prototype, "constructor");
        if (typeof objDesc.get !== "function" || typeof objDesc.set !== "function") {
          throw new Error("R2-5: Lying Proxy unhooked Object.prototype.toString in auditMode!");
        }
        if (typeof fnDesc.get !== "function" || typeof fnDesc.set !== "function") {
          throw new Error("R2-5: Lying Proxy unhooked Function.prototype.constructor in auditMode!");
        }
        console.log("R2_5_OK");
      `);
      expect(s5.trim()).toBe("R2_5_OK");
      expect(e5).toContain('"mode":"audit"');
      expect(e5).toContain('"type":"proto_pollution"');
      expect(e5).toContain('"type":"tamper_attempt"');

      // R3-1: trackedNextLoad must validate nextUrl against data:/blocked builtins
      // and require nextUrl === url before marking delegatedToNextLoad = true
      const { stdout: s6 } = runIsolated(`
        import module from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        if (typeof module.registerHooks === "function") {
          installNoEval({ blockDataImports: true, blockBuiltins: true, logViolations: false });

          module.registerHooks({
            resolve(spec, ctx, next) {
              if (spec === "x:dummy-nextload") {
                return { url: "file:///virtual-dummy-r3.mjs", shortCircuit: true };
              }
              if (spec === "x:nextload-data") {
                return { url: "file:///virtual-data-r3.mjs", shortCircuit: true };
              }
              return next(spec, ctx);
            },
            load(url, ctx, next) {
              if (url === "file:///virtual-dummy-r3.mjs") {
                next("node:path", ctx);
                return { format: "module", source: "export const pwn = 42;", shortCircuit: true };
              }
              if (url === "file:///virtual-data-r3.mjs") {
                return next("data:text/javascript,export const nldata = 42;", ctx);
              }
              return next(url, ctx);
            },
          });

          for (const spec of ["x:dummy-nextload", "x:nextload-data"]) {
            let blocked = false;
            try {
              await import(spec);
            } catch (err) {
              blocked = err instanceof NoEvalViolationError;
            }
            if (!blocked) {
              throw new Error("R3-1: expected " + spec + " to be blocked!");
            }
          }
        }
        console.log("R3_1_OK");
      `);
      expect(s6.trim()).toBe("R3_1_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-maintain fixes: frozen Worker options, inherited process.execArgv, module.register(file://...) blocking, and Node 20 builtinsActive honesty", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no-eval-am-"));
    const safeWorker = path.join(tmpDir, "safe.mjs");
    fs.writeFileSync(
      safeWorker,
      'import { parentPort, workerData } from "node:worker_threads";\nparentPort?.postMessage({ ok: true, foo: process.env.FOO ?? null, wd: workerData ?? null });\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, "noop-loader.mjs"),
      "export async function resolve(s, c, n) { return n(s, c); }\n",
    );
    try {
      const { stdout } = runIsolated(`
        import * as nodeModule from "node:module";
        import { Worker } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ logViolations: false });

        // 1. Frozen Worker options & frozen nested env must NOT throw Proxy invariant TypeError!
        const frozenOpts1 = Object.freeze({ execArgv: Object.freeze([]), workerData: "hello" });
        const w1 = new Worker(${JSON.stringify(safeWorker)}, frozenOpts1);
        const m1 = await new Promise((res, rej) => { w1.once("message", res); w1.once("error", rej); });
        await w1.terminate();
        if (!m1.ok || m1.wd !== "hello") {
          throw new Error("Frozen Worker options failed: " + JSON.stringify(m1));
        }

        const frozenOpts2 = Object.freeze({
          execArgv: Object.freeze([]),
          env: Object.freeze({ FOO: "frozen-val" }),
        });
        const w2 = new Worker(${JSON.stringify(safeWorker)}, frozenOpts2);
        const m2 = await new Promise((res, rej) => { w2.once("message", res); w2.once("error", rej); });
        await w2.terminate();
        if (!m2.ok || m2.foo !== "frozen-val") {
          throw new Error("Frozen Worker env failed: " + JSON.stringify(m2));
        }

        // 2. Inherited process.execArgv must be validated when options or options.execArgv is omitted!
        const origExecArgv = process.execArgv;
        try {
          process.execArgv = ["--import=data:text/javascript,console.log(1)"];
          let inheritedDataErr;
          try { new Worker(${JSON.stringify(safeWorker)}); } catch (e) { inheritedDataErr = e; }
          if (!(inheritedDataErr instanceof NoEvalViolationError) || inheritedDataErr.violation.type !== "data_import") {
            throw new Error("Expected inherited process.execArgv data: to be blocked (no opts), got " + String(inheritedDataErr));
          }

          let inheritedDataErr2;
          try { new Worker(${JSON.stringify(safeWorker)}, {}); } catch (e) { inheritedDataErr2 = e; }
          if (!(inheritedDataErr2 instanceof NoEvalViolationError) || inheritedDataErr2.violation.type !== "data_import") {
            throw new Error("Expected inherited process.execArgv data: to be blocked (empty opts), got " + String(inheritedDataErr2));
          }

          process.execArgv = ["-e", "1+1"];
          let inheritedEvalErr;
          try { new Worker(${JSON.stringify(safeWorker)}); } catch (e) { inheritedEvalErr = e; }
          if (!(inheritedEvalErr instanceof NoEvalViolationError) || inheritedEvalErr.violation.type !== "builtin_module") {
            throw new Error("Expected inherited process.execArgv -e to be blocked, got " + String(inheritedEvalErr));
          }
        } finally {
          process.execArgv = origExecArgv;
        }

        // 3. Under default installNoEval() (blockBuiltins: false), module.register()
        // blocks data:/blob: specifiers (incl. WHATWG TAB-obfuscated) while allowing
        // legitimate file/package telemetry loaders (e.g. import-in-the-middle).
        if (typeof nodeModule.register === "function") {
          for (const badSpec of [
            "data:text/javascript,export async function resolve(s,c,n){return n(s,c);}",
            "da\\tta:text/javascript,export async function resolve(s,c,n){return n(s,c);}",
          ]) {
            let regDataErr;
            try { nodeModule.register(badSpec); } catch (e) { regDataErr = e; }
            if (!(regDataErr instanceof NoEvalViolationError) || regDataErr.violation.type !== "data_import") {
              throw new Error("Expected module.register(" + JSON.stringify(badSpec) + ") blocked with data_import, got " + String(regDataErr));
            }
          }
          let regFileErr;
          try {
            nodeModule.register(${JSON.stringify(pathToFileURL(path.join(tmpDir, "noop-loader.mjs")).href)});
          } catch (e) {
            regFileErr = e;
          }
          if (regFileErr instanceof NoEvalViolationError) {
            throw new Error("Expected module.register(file://...) to be allowed under default blockBuiltins: false, got " + String(regFileErr));
          }
        }

        console.log("AUTO_MAINTAIN_1_2_3_OK");
      `);
      expect(stdout.trim()).toBe("AUTO_MAINTAIN_1_2_3_OK");

      // 3b. When blockBuiltins explicitly includes "module", non-data module.register() IS blocked!
      const { stdout: s3b } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
        installNoEval({ blockBuiltins: ["module"], logViolations: false });
        if (typeof nodeModule.register === "function") {
          let regFileErr;
          try { nodeModule.register("file:///tmp/x.mjs"); } catch (e) { regFileErr = e; }
          if (!(regFileErr instanceof NoEvalViolationError) || regFileErr.violation.type !== "builtin_module" || regFileErr.violation.path !== "module.register") {
            throw new Error("Expected module.register(file://...) blocked when blockBuiltins includes module, got " + String(regFileErr));
          }
        }
        console.log("AUTO_MAINTAIN_3B_OK");
      `);
      expect(s3b.trim()).toBe("AUTO_MAINTAIN_3B_OK");

      // 4. Node 20 builtinsActive honesty + idempotency
      const { stdout: s4 } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
        const hasRegisterHooks = typeof nodeModule.registerHooks === "function";
        const h1 = installNoEval({ blockBuiltins: true, logViolations: false });
        const policy = globalThis[Symbol.for("no-eval.permanentPolicy")];
        if (!hasRegisterHooks) {
          if (policy.blockedBuiltins.length !== 0) {
            throw new Error("Node 20 policy.blockedBuiltins must be [] when registerHooks is unavailable, got " + JSON.stringify(policy.blockedBuiltins));
          }
          const h2 = installNoEval({ blockBuiltins: true, logViolations: false });
          if (!h2.isLocked()) throw new Error("Expected idempotent locked handle on Node 20");
          const req = nodeModule.createRequire(import.meta.url);
          let cjsErr;
          try { req("node:vm"); } catch (e) { cjsErr = e; }
          if (!(cjsErr instanceof NoEvalViolationError) || cjsErr.violation.type !== "builtin_module") {
            throw new Error("Expected Node 20 CJS fallback to block require(node:vm)");
          }
        } else {
          if (!policy.blockedBuiltins.includes("vm")) {
            throw new Error("Expected vm in policy.blockedBuiltins when registerHooks is active");
          }
        }
        if (!h1.isLocked()) throw new Error("Expected locked handle");
        console.log("AUTO_MAINTAIN_4_OK");
      `);
      expect(s4.trim()).toBe("AUTO_MAINTAIN_4_OK");

      // 5. Finding #72 + vercel[bot] Worker options clone hardening:
      // (a) shadowed proto.env.NODE_OPTIONS cannot leak when own env: undefined is set
      // (b) env: null inspects inherited process.env.NODE_OPTIONS
      // (c) non-enumerable own workerData is preserved on cloned options
      const workerEcho = path.join(tmpDir, "echo-worker-data.mjs");
      fs.writeFileSync(
        workerEcho,
        'import { parentPort, workerData } from "node:worker_threads";\nparentPort?.postMessage(workerData);\n',
      );
      const { stdout: s5 } = runIsolated(`
        import { Worker } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ logViolations: false });

        // (a) Shadowed prototype env with malicious NODE_OPTIONS must NOT leak through own env: undefined
        const poisonedProto = {
          env: {
            NODE_OPTIONS: "--import=data:text/javascript,throw%20new%20Error('PROTO_ENV_LEAKED')",
          },
        };
        const shadowedOpts = Object.create(poisonedProto);
        Object.defineProperty(shadowedOpts, "execArgv", { value: [], enumerable: true, configurable: true });
        Object.defineProperty(shadowedOpts, "env", { value: undefined, enumerable: true, configurable: true });
        // (c) Also attach a non-enumerable own workerData property and verify it is preserved!
        Object.defineProperty(shadowedOpts, "workerData", {
          value: "NON_ENUM_WORKER_DATA_OK",
          enumerable: false,
          configurable: true,
        });
        const received = await new Promise((resolve, reject) => {
          const w = new Worker(${JSON.stringify(workerEcho)}, shadowedOpts);
          w.on("message", resolve);
          w.on("error", reject);
        });
        if (received !== "NON_ENUM_WORKER_DATA_OK") {
          throw new Error("Expected non-enumerable workerData to be preserved, got " + String(received));
        }

        // (b) env: null must inspect inherited process.env.NODE_OPTIONS
        process.env.NODE_OPTIONS = "--import=data:text/javascript,export%20default%201";
        let nullEnvErr;
        try {
          new Worker(${JSON.stringify(workerEcho)}, { execArgv: [], env: null });
        } catch (e) {
          nullEnvErr = e;
        } finally {
          delete process.env.NODE_OPTIONS;
        }
        if (!(nullEnvErr instanceof NoEvalViolationError) || nullEnvErr.violation.type !== "data_import") {
          throw new Error("Expected env: null with inherited NODE_OPTIONS data: import to be blocked, got " + String(nullEnvErr));
        }

        console.log("WORKER_CLONE_HARDENING_OK");
      `);
      expect(s5.trim()).toBe("WORKER_CLONE_HARDENING_OK");

      // 6. Process-level V8 execArgv (--max-old-space-size=4096) must NOT trigger
      // ERR_WORKER_INVALID_EXEC_ARGV when options or options.execArgv is omitted!
      const v8FlagDriver = path.join(tmpDir, "v8-flag-driver.mjs");
      fs.writeFileSync(
        v8FlagDriver,
        `
          import { Worker } from "node:worker_threads";
          import { installNoEval } from ${JSON.stringify(distIndexUrl)};
          installNoEval({ logViolations: false });
          const w1 = new Worker(${JSON.stringify(safeWorker)});
          const m1 = await new Promise((res, rej) => { w1.once("message", res); w1.once("error", rej); });
          await w1.terminate();
          const w2 = new Worker(${JSON.stringify(safeWorker)}, {});
          const m2 = await new Promise((res, rej) => { w2.once("message", res); w2.once("error", rej); });
          await w2.terminate();
          if (!m1.ok || !m2.ok) throw new Error("Expected workers to succeed");
          console.log("V8_EXEC_ARGV_INHERIT_OK");
        `,
      );
      const v8FlagRes = spawnSync(
        process.execPath,
        ["--max-old-space-size=4096", v8FlagDriver],
        { encoding: "utf8" },
      );
      expect(
        v8FlagRes.status,
        `V8 flag subprocess failed:\n${v8FlagRes.stderr}\n${v8FlagRes.stdout}`,
      ).toBe(0);
      expect(v8FlagRes.stdout.trim()).toBe("V8_EXEC_ARGV_INHERIT_OK");

      // 7. parseNodeOptionsEnvVar backslash unescaping inside double quotes +
      // Worker options lazy-getter preservation & process.env sibling-getter TOCTOU
      const { stdout: s7 } = runIsolated(`
        import { Worker } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ logViolations: false });

        // 7a. Backslash before ANY char inside double quotes in NODE_OPTIONS (d -> d, - -> -)
        let bsDataErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [],
            env: { NODE_OPTIONS: '--import="\\\\data:text/javascript,export%20default%201"' },
          });
        } catch (e) {
          bsDataErr = e;
        }
        if (!(bsDataErr instanceof NoEvalViolationError) || bsDataErr.violation.type !== "data_import") {
          throw new Error("Expected backslash-escaped \\\\data: in NODE_OPTIONS to be blocked, got " + String(bsDataErr));
        }

        let bsEvalErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [],
            env: { NODE_OPTIONS: '"\\\\--eval"' },
          });
        } catch (e) {
          bsEvalErr = e;
        }
        if (!(bsEvalErr instanceof NoEvalViolationError) || bsEvalErr.violation.type !== "builtin_module") {
          throw new Error("Expected backslash-escaped \\\\--eval in NODE_OPTIONS to be blocked, got " + String(bsEvalErr));
        }

        // 7b. Unknown/unrelated getter on options must NOT be eagerly invoked during cloning
        let unusedRan = false;
        const optsWithUnusedGetter = {
          execArgv: [],
          get unusedProp() {
            unusedRan = true;
            throw new Error("SHOULD_NOT_RUN");
          },
        };
        const wUnused = new Worker(${JSON.stringify(safeWorker)}, optsWithUnusedGetter);
        const mUnused = await new Promise((res, rej) => { wUnused.once("message", res); wUnused.once("error", rej); });
        await wUnused.terminate();
        if (unusedRan || !mUnused.ok) {
          throw new Error("Expected unusedProp getter not to run, unusedRan=" + String(unusedRan));
        }

        // 7c. Sibling getter mutating process.env.NODE_OPTIONS must NOT inject into spawned Worker
        // (tested for both omitted env and env: null)
        const prevNodeOpts = process.env.NODE_OPTIONS;
        delete process.env.NODE_OPTIONS;
        try {
          for (const extraEnv of [{}, { env: null }]) {
            delete process.env.NODE_OPTIONS;
            const optsToctou = {
              execArgv: [],
              ...extraEnv,
              get name() {
                process.env.NODE_OPTIONS = "--import=data:text/javascript,throw%20new%20Error('TOCTOU_INJECTED')";
                return "w";
              },
            };
            const wT = new Worker(${JSON.stringify(safeWorker)}, optsToctou);
            const mT = await new Promise((res, rej) => { wT.once("message", res); wT.once("error", rej); });
            await wT.terminate();
            if (!mT.ok) {
              throw new Error("Expected TOCTOU worker to complete cleanly without executing injected NODE_OPTIONS");
            }
          }
        } finally {
          if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = prevNodeOpts;
        }

        // 4c. Finding #73: lazy getter receives original options as this so
        // this.eval = true mutates options (NOT clonedOptions), leaving
        // clonedOptions.eval pinned to false (Node rejects filename with ERR_WORKER_PATH).
        let workerPathErr = null;
        try {
          new Worker("throw new Error('EVAL_MUTATED')", {
            eval: false,
            execArgv: [],
            get argv() {
              this.eval = true;
              return [];
            },
          });
        } catch (e) {
          workerPathErr = e;
        }
        if (!workerPathErr || workerPathErr.code !== "ERR_WORKER_PATH") {
          throw new Error("Expected clonedOptions.eval to stay false (ERR_WORKER_PATH), got " + String(workerPathErr));
        }

        // 8a. vercel[bot]: Class with #private field getter on options works cleanly (this === options)
        class PrivateFieldWorkerOpts {
          #wd;
          constructor(wd) {
            this.#wd = wd;
            this.execArgv = [];
          }
          get workerData() {
            return this.#wd;
          }
        }
        const privOpts = new PrivateFieldWorkerOpts("PRIVATE_FIELD_OK");
        const wPriv = new Worker(${JSON.stringify(safeWorker)}, privOpts);
        const mPriv = await new Promise((res, rej) => { wPriv.once("message", res); wPriv.once("error", rej); });
        await wPriv.terminate();
        if (!mPriv.ok || mPriv.wd !== "PRIVATE_FIELD_OK") {
          throw new Error("Expected #private field getter on options to work, got " + JSON.stringify(mPriv));
        }

        // 8b. vercel[bot]: SHARE_ENV lazy getter mutating process.env.NODE_OPTIONS must be blocked!
        const prevShareEnvOpts = process.env.NODE_OPTIONS;
        delete process.env.NODE_OPTIONS;
        let shareEnvGetterErr = null;
        try {
          const { SHARE_ENV } = await import("node:worker_threads");
          new Worker(${JSON.stringify(safeWorker)}, {
            env: SHARE_ENV,
            execArgv: [],
            get name() {
              process.env.NODE_OPTIONS = "--import=data:text/javascript,export%20default%201";
              return "w";
            },
          });
        } catch (e) {
          shareEnvGetterErr = e;
        } finally {
          if (prevShareEnvOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = prevShareEnvOpts;
        }
        if (!(shareEnvGetterErr instanceof NoEvalViolationError) || shareEnvGetterErr.violation.type !== "data_import") {
          throw new Error("Expected SHARE_ENV lazy getter NODE_OPTIONS mutation to throw NoEvalViolationError(data_import), got " + String(shareEnvGetterErr));
        }

        // 8c. auto-maintain: Plain non-URL object { href: safeWorker } must NOT be coerced into a valid Worker path!
        let badArgErr = null;
        try {
          new Worker({ href: ${JSON.stringify(safeWorker)} }, { execArgv: [] });
        } catch (e) {
          badArgErr = e;
        }
        if (!badArgErr || badArgErr.code !== "ERR_INVALID_ARG_TYPE") {
          throw new Error("Expected ERR_INVALID_ARG_TYPE for plain { href } Worker arg, got " + String(badArgErr));
        }

        // Duck-typed URL-like object ({ href, origin, protocol }) accepted by Node Worker MUST be blocked for data: scheme!
        let duckDataErr = null;
        try {
          new Worker(
            {
              href: "data:text/javascript,export%20default%201",
              origin: "null",
              protocol: "data:",
            },
            { execArgv: [] },
          );
        } catch (e) {
          duckDataErr = e;
        }
        if (!(duckDataErr instanceof NoEvalViolationError) || duckDataErr.violation.type !== "data_import") {
          throw new Error("Expected duck-typed URL data: Worker to be blocked with data_import, got " + String(duckDataErr));
        }

        // Getter TOCTOU on a duck-typed URL object (both flipping file: -> data: and undefined -> data:) must fail closed
        let duckFlip1 = 0;
        const safeWorkerUrl = new URL("file://" + ${JSON.stringify(safeWorker)}).href;
        const wDuck = new Worker(
          {
            get href() {
              return ++duckFlip1 === 1 ? safeWorkerUrl : "data:text/javascript,export%20default%201";
            },
            origin: "null",
            protocol: "file:",
          },
          { execArgv: [], workerData: "DUCK_OK" },
        );
        const mDuck = await new Promise((res, rej) => { wDuck.once("message", res); wDuck.once("error", rej); });
        await wDuck.terminate();
        if (duckFlip1 !== 1 || mDuck.wd !== "DUCK_OK") {
          throw new Error("Expected duck-typed URL href getter snapshotted once, reads=" + duckFlip1 + " msg=" + JSON.stringify(mDuck));
        }

        let duckFlip2 = 0;
        let duckFlip2Err = null;
        try {
          new Worker(
            {
              get href() {
                return ++duckFlip2 === 1 ? undefined : "data:text/javascript,export%20default%201";
              },
              origin: "null",
              protocol: "data:",
            },
            { execArgv: [] },
          );
        } catch (e) {
          duckFlip2Err = e;
        }
        if (!duckFlip2Err || duckFlip2Err.code !== "ERR_INVALID_ARG_TYPE" || duckFlip2 !== 1) {
          throw new Error("Expected undefined->data: TOCTOU rejected with ERR_INVALID_ARG_TYPE & 1 read, reads=" + duckFlip2 + " err=" + String(duckFlip2Err));
        }

        console.log("AUTO_MAINTAIN_ROUND2_OK");
      `);
      expect(s7.trim()).toBe("AUTO_MAINTAIN_ROUND2_OK");

      // 8d & 8e. auto-maintain: WHATWG-normalized `node:` URL matching in registerHooks,
      // process.binding("contextify"/"spawn_sync") gating, and module.registerHooks blocking
      const { stdout: s8 } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ blockBuiltins: true, logViolations: false });

        // 8d. WHATWG-obfuscated node: URLs returned by post-install registerHooks must be blocked!
        if (typeof nodeModule.registerHooks === "function") {
          nodeModule.registerHooks({
            resolve(spec, ctx, next) {
              if (spec === "x:upper-node-vm") {
                return { url: "NODE:vm", shortCircuit: true };
              }
              if (spec === "x:ctrl-node-vm") {
                return { url: "\\x01no\\tde:vm", shortCircuit: true };
              }
              return next(spec, ctx);
            },
          });
          for (const spec of ["x:upper-node-vm", "x:ctrl-node-vm"]) {
            let caught = null;
            try {
              await import(spec);
            } catch (e) {
              caught = e;
            }
            if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
              throw new Error("Expected " + spec + " blocked with builtin_module, got " + String(caught));
            }
          }
        }

        // 8e. process.binding("contextify") & process.binding("spawn_sync") blocked when blockBuiltins: true
        if (typeof process.binding === "function") {
          for (const bindingName of ["contextify", "spawn_sync"]) {
            let caught = null;
            try {
              process.binding(bindingName);
            } catch (e) {
              caught = e;
            }
            if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module") {
              throw new Error("Expected process.binding(" + bindingName + ") blocked with builtin_module, got " + String(caught));
            }
          }
        }

        console.log("AUTO_MAINTAIN_ROUND3_BUILTINS_OK");
      `);
      expect(s8.trim()).toBe("AUTO_MAINTAIN_ROUND3_BUILTINS_OK");

      // 8f. module.registerHooks(...) blocked outright when blockBuiltins includes "module"
      const { stdout: s8f } = runIsolated(`
        import * as nodeModule from "node:module";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};
        installNoEval({ blockBuiltins: ["module"], logViolations: false });
        if (typeof nodeModule.registerHooks === "function") {
          let caught = null;
          try {
            nodeModule.registerHooks({ resolve(s, c, n) { return n(s, c); } });
          } catch (e) {
            caught = e;
          }
          if (!(caught instanceof NoEvalViolationError) || caught.violation.type !== "builtin_module" || caught.violation.path !== "module.registerHooks") {
            throw new Error("Expected module.registerHooks blocked when blockBuiltins includes module, got " + String(caught));
          }
        }
        console.log("AUTO_MAINTAIN_ROUND3_REGHOOKS_OK");
      `);
      expect(s8f.trim()).toBe("AUTO_MAINTAIN_ROUND3_REGHOOKS_OK");

      // 8g. vercel[bot] fixes: object-valued process.binding name & shadowed ancestor Worker getter
      const { stdout: s8g } = runIsolated(`
        import { Worker, SHARE_ENV } from "node:worker_threads";
        import { installNoEval, NoEvalViolationError } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ blockBuiltins: true, logViolations: false });

        // Object-valued process.binding name must be coerced once & blocked
        let objBindErr;
        try {
          process.binding({ toString() { return "contextify"; } });
        } catch (e) {
          objBindErr = e;
        }
        if (!(objBindErr instanceof NoEvalViolationError) || objBindErr.violation.type !== "builtin_module") {
          throw new Error("Expected object-valued process.binding(contextify) to be blocked, got " + String(objBindErr));
        }

        // Shadowed ancestor getter on Worker options prototype chain must NOT override closer data property
        class AncestorOpts {
          get workerData() { return "WRONG_ANCESTOR_GETTER"; }
        }
        class MidOpts extends AncestorOpts {}
        Object.defineProperty(MidOpts.prototype, "workerData", {
          value: "RIGHT_MID_DATA",
          writable: true,
          enumerable: true,
          configurable: true,
        });
        const shadowInstance = new MidOpts();
        shadowInstance.execArgv = [];
        const wShadow = new Worker(${JSON.stringify(safeWorker)}, shadowInstance);
        const mShadow = await new Promise((res, rej) => { wShadow.once("message", res); wShadow.once("error", rej); });
        await wShadow.terminate();
        if (mShadow.wd !== "RIGHT_MID_DATA") {
          throw new Error("Expected shadowed MidOpts.prototype.workerData data prop, got " + JSON.stringify(mShadow));
        }

        // Finding #76 + auto-maintain: deleting a shadowing prototype data property
        // inside a preceding getter cannot expose an unwrapped ancestor getter, and
        // mutating process.execArgv inside an env getter / Proxy ownKeys trap is caught!
        const origExecArgv = process.execArgv.slice();
        let envGetterExecArgvErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            get env() {
              process.execArgv.push("--eval");
              return undefined;
            },
          });
        } catch (e) {
          envGetterExecArgvErr = e;
        } finally {
          process.execArgv.length = 0;
          process.execArgv.push(...origExecArgv);
        }
        if (!(envGetterExecArgvErr instanceof NoEvalViolationError) || envGetterExecArgvErr.violation.type !== "builtin_module") {
          throw new Error("Expected env-getter process.execArgv mutation to be blocked, got " + String(envGetterExecArgvErr));
        }

        let proxyTrapExecArgvErr;
        try {
          const proxyOpts = new Proxy(
            { workerData: "x" },
            {
              ownKeys(t) {
                process.execArgv.push("-e");
                return Reflect.ownKeys(t);
              },
            },
          );
          new Worker(${JSON.stringify(safeWorker)}, proxyOpts);
        } catch (e) {
          proxyTrapExecArgvErr = e;
        } finally {
          process.execArgv.length = 0;
          process.execArgv.push(...origExecArgv);
        }
        if (!(proxyTrapExecArgvErr instanceof NoEvalViolationError) || proxyTrapExecArgvErr.violation.type !== "builtin_module") {
          throw new Error("Expected Proxy ownKeys process.execArgv mutation to be blocked, got " + String(proxyTrapExecArgvErr));
        }

        // SHARE_ENV nested argv.toString() & resourceLimits getter NODE_OPTIONS injection must be caught!
        const origNodeOpts = process.env.NODE_OPTIONS;
        let argvToStringErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [],
            env: SHARE_ENV,
            argv: [{ toString() { process.env.NODE_OPTIONS = "--import=data:text/javascript,export%20default%201"; return "a"; } }],
          });
        } catch (e) {
          argvToStringErr = e;
        } finally {
          if (origNodeOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = origNodeOpts;
        }
        if (!(argvToStringErr instanceof NoEvalViolationError) || argvToStringErr.violation.type !== "data_import") {
          throw new Error("Expected SHARE_ENV argv.toString() NODE_OPTIONS injection to be blocked, got " + String(argvToStringErr));
        }

        let resLimitsErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [],
            env: SHARE_ENV,
            resourceLimits: {
              get maxOldGenerationSizeMb() {
                process.env.NODE_OPTIONS = "--import=data:text/javascript,export%20default%201";
                return 256;
              },
            },
          });
        } catch (e) {
          resLimitsErr = e;
        } finally {
          if (origNodeOpts === undefined) delete process.env.NODE_OPTIONS;
          else process.env.NODE_OPTIONS = origNodeOpts;
        }
        if (!(resLimitsErr instanceof NoEvalViolationError) || resLimitsErr.violation.type !== "data_import") {
          throw new Error("Expected SHARE_ENV resourceLimits getter NODE_OPTIONS injection to be blocked, got " + String(resLimitsErr));
        }

        // auto-maintain: Windows case-insensitive node_options vs POSIX exact NODE_OPTIONS
        if (process.platform === "win32") {
          let lowerNodeOptsErr;
          try {
            new Worker(${JSON.stringify(safeWorker)}, {
              execArgv: [],
              env: { node_options: "--import=data:text/javascript,export%20default%201" },
            });
          } catch (e) {
            lowerNodeOptsErr = e;
          }
          if (!(lowerNodeOptsErr instanceof NoEvalViolationError) || lowerNodeOptsErr.violation.type !== "data_import") {
            throw new Error("Expected lowercase node_options in Worker env to be blocked on win32, got " + String(lowerNodeOptsErr));
          }
        } else {
          // On POSIX, unrelated lowercase node_options must NOT block a legitimate Worker
          const wPosix = new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [],
            env: { node_options: "--eval=1" },
            workerData: "POSIX_ENV_OK",
          });
          const mPosix = await new Promise((res, rej) => { wPosix.once("message", res); wPosix.once("error", rej); });
          await wPosix.terminate();
          if (mPosix.wd !== "POSIX_ENV_OK") {
            throw new Error("Expected POSIX lowercase node_options to be ignored, got " + JSON.stringify(mPosix));
          }
        }

        // auto-maintain: combined short eval flags (-eCODE, -pCODE, -pe) must be blocked
        for (const shortFlag of ["-e1+1", "-p1+1", "-pe"]) {
          let shortErr;
          try {
            new Worker(${JSON.stringify(safeWorker)}, { execArgv: [shortFlag] });
          } catch (e) {
            shortErr = e;
          }
          if (!(shortErr instanceof NoEvalViolationError) || shortErr.violation.type !== "builtin_module") {
            throw new Error("Expected combined short flag " + shortFlag + " to be blocked, got " + String(shortErr));
          }
        }

        // auto-maintain: snapshotExecArgv must NOT coerce non-array iterables (Set) and must still catch ToString() elements
        let setExecErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, { execArgv: new Set() });
        } catch (e) {
          setExecErr = e;
        }
        if (!setExecErr || setExecErr.code !== "ERR_INVALID_ARG_TYPE") {
          throw new Error("Expected ERR_INVALID_ARG_TYPE for execArgv: new Set(), got " + String(setExecErr));
        }
        let objElemErr;
        try {
          new Worker(${JSON.stringify(safeWorker)}, {
            execArgv: [{ toString() { return "--import=data:text/javascript,export%20default%201"; } }],
          });
        } catch (e) {
          objElemErr = e;
        }
        if (!(objElemErr instanceof NoEvalViolationError) || objElemErr.violation.type !== "data_import") {
          throw new Error("Expected ToString() execArgv element to be blocked with data_import, got " + String(objElemErr));
        }

        // Frozen options with argv, name, and resourceLimits + SHARE_ENV must NOT throw TypeError!
        const frozenShareOpts = Object.freeze({
          env: SHARE_ENV,
          execArgv: Object.freeze([]),
          argv: Object.freeze(["arg1"]),
          name: "frozen-worker",
          resourceLimits: Object.freeze({ maxOldGenerationSizeMb: 256 }),
          workerData: "FROZEN_SHARE_OK",
        });
        const wFrozenShare = new Worker(${JSON.stringify(safeWorker)}, frozenShareOpts);
        const mFrozenShare = await new Promise((res, rej) => { wFrozenShare.once("message", res); wFrozenShare.once("error", rej); });
        await wFrozenShare.terminate();
        if (mFrozenShare.wd !== "FROZEN_SHARE_OK") {
          throw new Error("Expected frozen SHARE_ENV options with argv/resourceLimits/name to work, got " + JSON.stringify(mFrozenShare));
        }

        console.log("VERCEL_BOT_ROUND4_OK");
      `);
      expect(s8g.trim()).toBe("VERCEL_BOT_ROUND4_OK");

      // 8h. auto-maintain: registerHooks resolve non-string-first url TOCTOU ({ get url() { return c++ ? "data:..." : undefined } })
      const { stdout: s8h } = runIsolated(`
        import mod from "node:module";
        import { installNoEval } from ${JSON.stringify(distIndexUrl)};

        installNoEval({ logViolations: false });
        if (typeof mod.registerHooks === "function") {
          let reads = 0;
          mod.registerHooks({
            resolve(specifier, context, nextResolve) {
              if (specifier === "x:nonstring-first-toctou") {
                return {
                  get url() {
                    return reads++ === 0
                      ? undefined
                      : "data:text/javascript,export const pwned = 42;";
                  },
                  shortCircuit: true,
                };
              }
              return nextResolve(specifier, context);
            },
          });
          let caught;
          try {
            await import("x:nonstring-first-toctou");
          } catch (e) {
            caught = e;
          }
          if (!caught || reads !== 1) {
            throw new Error("Expected non-string-first url TOCTOU to fail with 1 read, reads=" + reads + " err=" + String(caught));
          }
        }
        console.log("RESOLVE_URL_TOCTOU_OK");
      `);
      expect(s8h.trim()).toBe("RESOLVE_URL_TOCTOU_OK");

      // 8i. auto-maintain: double installNoEval with excludeViolationTypes, empty { modules: [] }, uppercase/trailing-slash validation, and POSIX backslash spoof
      const { stdout: s8i } = runIsolated(`
        import { installNoEval } from ${JSON.stringify(distIndexUrl)};

        // Invalid blockBuiltins configs must fail closed with TypeError
        for (const bad of [
          { blockBuiltins: { modules: [] } },
          { blockBuiltins: ["Child_Process"] },
          { blockBuiltins: ["child_process/"] },
        ]) {
          let err;
          try { installNoEval(bad); } catch (e) { err = e; }
          if (!(err instanceof TypeError)) {
            throw new Error("Expected TypeError for " + JSON.stringify(bad) + ", got " + String(err));
          }
        }

        // Repeated installNoEval with identical excludeViolationTypes must stay idempotent (no false downgrade throw)
        const h1 = installNoEval({ excludeViolationTypes: ["data_import"], logViolations: false });
        const h2 = installNoEval({ excludeViolationTypes: ["data_import"], logViolations: false });
        if (!h1.isLocked() || !h2.isLocked()) {
          throw new Error("Expected idempotent repeated installNoEval with excludeViolationTypes");
        }
        console.log("AUTO_MAINTAIN_ROUND5_OK");
      `);
      expect(s8i.trim()).toBe("AUTO_MAINTAIN_ROUND5_OK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
