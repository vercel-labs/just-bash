import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Automated Node globalThis / process Surface Canary
 *
 * Runs inside a clean Node ESM subprocess (free of Vitest globals) while
 * DefenseInDepthBox is active, enumerates EVERY key in Reflect.ownKeys(globalThis)
 * and Reflect.ownKeys(process), and verifies that every key is EITHER:
 *   1. Explicitly documented in KNOWN_SAFE_GLOBAL_KEYS / KNOWN_SAFE_PROCESS_KEYS, OR
 *   2. Blocked with SecurityViolationError (or wrapped in a blocking Proxy).
 *
 * If a future Node.js release introduces a new dangerous global (e.g. a new IPC
 * channel, network API, storage handle, or Symbol.for(...) dispatcher), this
 * canary fails loudly until the new surface is either blocked or reviewed and
 * explicitly allowlisted.
 */

const KNOWN_SAFE_GLOBAL_KEYS = [
  // Core ECMAScript value properties, functions, and constructors
  "Object",
  "Array",
  "Number",
  "BigInt",
  "Boolean",
  "String",
  "Symbol",
  "Date",
  "Promise",
  "RegExp",
  "Error",
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SuppressedError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "DisposableStack",
  "AsyncDisposableStack",
  "Iterator",
  "globalThis",
  "global",
  "JSON",
  "Math",
  "Intl",
  "Reflect",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "DataView",
  "Uint8Array",
  "Int8Array",
  "Uint16Array",
  "Int16Array",
  "Uint32Array",
  "Int32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "Uint8ClampedArray",
  "BigUint64Array",
  "BigInt64Array",
  "Infinity",
  "NaN",
  "undefined",
  "parseFloat",
  "parseInt",
  "isFinite",
  "isNaN",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "unescape",
  // Safe WHATWG / Node runtime data & encoding APIs (dangerous sub-methods
  // such as URL.createObjectURL and Buffer.allocUnsafe are individually guarded)
  "Buffer",
  "URL",
  "URLSearchParams",
  "URLPattern",
  "DOMException",
  "AbortController",
  "AbortSignal",
  "Event",
  "CustomEvent",
  "MessageEvent",
  "CloseEvent",
  "ErrorEvent",
  "EventTarget",
  "TextEncoder",
  "TextDecoder",
  "TextEncoderStream",
  "TextDecoderStream",
  "CompressionStream",
  "DecompressionStream",
  "TransformStream",
  "TransformStreamDefaultController",
  "WritableStream",
  "WritableStreamDefaultController",
  "WritableStreamDefaultWriter",
  "ReadableStream",
  "ReadableStreamDefaultReader",
  "ReadableStreamBYOBReader",
  "ReadableStreamBYOBRequest",
  "ReadableByteStreamController",
  "ReadableStreamDefaultController",
  "ByteLengthQueuingStrategy",
  "CountQueuingStrategy",
  "Blob",
  "File",
  "FormData",
  "Headers",
  "Request",
  "Response",
  "structuredClone",
  "atob",
  "btoa",
  "queueMicrotask",
  "clearTimeout",
  "clearInterval",
  "clearImmediate",
  "console",
  "process",
  // Web Crypto (used by curl, md5sum, mktemp, js-exec)
  "crypto",
  "Crypto",
  "CryptoKey",
  "SubtleCrypto",
  // Non-callable / entry-type constructors (actual observation via performance
  // and PerformanceObserver is blocked; Navigator instance is blocked)
  "Performance",
  "PerformanceEntry",
  "PerformanceMark",
  "PerformanceMeasure",
  "PerformanceObserverEntryList",
  "PerformanceResourceTiming",
  "Navigator",
  // Standard symbol tags and loader bookkeeping
  "Symbol(Symbol.toStringTag)",
  "Symbol(tsx:global-cjs-loader-count)",
] as const;

const KNOWN_SAFE_PROCESS_KEYS = [
  // Read-only runtime identification / non-configurable descriptors
  "version",
  "versions",
  "arch",
  "platform",
  "release",
  "features",
  "pid",
  "ppid",
  "argv0",
  "exitCode",
  "sourceMapsEnabled",
  // Standard stdio streams and Node internal EventEmitter/scheduler fields
  "stdout",
  "stderr",
  "nextTick",
  "domain",
  "_exiting",
  "_events",
  "_eventsCount",
  "_maxListeners",
  "ref",
  "unref",
  "_tickCallback",
  // Present only when invoked via `node --eval`
  "_eval",
  "Symbol(shapeMode)",
  "Symbol(kCapture)",
  "Symbol(Symbol.toStringTag)",
] as const;

const NEVER_ALLOWLISTED_GLOBAL_KEYS = [
  "eval",
  "Function",
  "Proxy",
  "WeakRef",
  "FinalizationRegistry",
  "WebAssembly",
  "SharedArrayBuffer",
  "Atomics",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "fetch",
  "WebSocket",
  "EventSource",
  "BroadcastChannel",
  "MessageChannel",
  "MessagePort",
  "ShadowRealm",
  "PerformanceObserver",
  "performance",
  "navigator",
  "localStorage",
  "sessionStorage",
  "Symbol(undici.globalDispatcher.1)",
  "Symbol(undici.globalDispatcher.2)",
] as const;

const NEVER_ALLOWLISTED_PROCESS_KEYS = [
  "env",
  "argv",
  "execArgv",
  "execPath",
  "title",
  "binding",
  "_linkedBinding",
  "dlopen",
  "getBuiltinModule",
  "mainModule",
  "cwd",
  "chdir",
  "exit",
  "reallyExit",
  "execve",
  "kill",
  "_kill",
  "abort",
  "stdin",
  "finalization",
  "debugPort",
  "_getActiveHandles",
  "_getActiveRequests",
  "_rawDebug",
  "_fatalException",
  "_startProfilerIdleNotifier",
  "_stopProfilerIdleNotifier",
  "moduleLoadList",
  "_preload_modules",
  "report",
  "config",
] as const;

describe("DefenseInDepthBox Node globalThis / process Surface Canary", () => {
  it("never places high-risk APIs in the canary allowlist", () => {
    const safeGlobals = new Set<string>(KNOWN_SAFE_GLOBAL_KEYS);
    const safeProcess = new Set<string>(KNOWN_SAFE_PROCESS_KEYS);
    for (const dangerous of NEVER_ALLOWLISTED_GLOBAL_KEYS) {
      expect(safeGlobals.has(dangerous), `globalThis.${dangerous}`).toBe(false);
    }
    for (const dangerous of NEVER_ALLOWLISTED_PROCESS_KEYS) {
      expect(safeProcess.has(dangerous), `process.${dangerous}`).toBe(false);
    }
  });

  it("blocks every unallowlisted globalThis and process key inside a clean Node ESM subprocess", () => {
    const defenseBoxUrl = pathToFileURL(
      new URL("./defense-in-depth-box.ts", import.meta.url).pathname,
    ).href;
    const tsxLoaderUrl = import.meta.resolve("tsx");

    const script = `
      import { types } from "node:util";
      import { DefenseInDepthBox, SecurityViolationError } from ${JSON.stringify(defenseBoxUrl)};

      const safeGlobals = new Set(${JSON.stringify(KNOWN_SAFE_GLOBAL_KEYS)});
      const safeProcess = new Set(${JSON.stringify(KNOWN_SAFE_PROCESS_KEYS)});

      // Trigger Node's lazy undici globalDispatcher symbol with zero network I/O
      if (typeof globalThis.fetch === "function") {
        await globalThis.fetch("data:text/plain,canary").catch(() => undefined);
      }

      const box = DefenseInDepthBox.getInstance(true);
      const handle = box.activate();
      const unexpectedGlobals = [];
      const unexpectedProcess = [];
      let blockedGlobalCount = 0;
      let blockedProcessCount = 0;

      const verifyBlocked = (target, key) => {
        let value;
        try {
          value = target[key];
        } catch (err) {
          return err instanceof SecurityViolationError;
        }
        if (!types.isProxy(value)) {
          return false;
        }
        if (typeof value === "function") {
          try {
            value();
          } catch (err) {
            if (err instanceof SecurityViolationError) return true;
          }
          try {
            new value();
          } catch (err) {
            if (err instanceof SecurityViolationError) return true;
          }
          return false;
        }
        if (value && typeof value === "object") {
          try {
            Reflect.get(value, "__canary__");
          } catch (err) {
            return err instanceof SecurityViolationError;
          }
        }
        return false;
      };

      try {
        await handle.run(async () => {
          for (const key of Reflect.ownKeys(globalThis)) {
            const name = String(key);
            if (safeGlobals.has(name)) continue;
            if (verifyBlocked(globalThis, key)) {
              blockedGlobalCount++;
            } else {
              unexpectedGlobals.push(name);
            }
          }
          for (const key of Reflect.ownKeys(process)) {
            const name = String(key);
            if (safeProcess.has(name)) continue;
            if (verifyBlocked(process, key)) {
              blockedProcessCount++;
            } else {
              unexpectedProcess.push(name);
            }
          }
        });
      } finally {
        handle.deactivate();
        DefenseInDepthBox.resetInstance();
      }

      process.stdout.write(JSON.stringify({
        unexpectedGlobals,
        unexpectedProcess,
        blockedGlobalCount,
        blockedProcessCount,
        patchFailures: box.getPatchFailures(),
      }));
    `;

    const raw = execFileSync(
      process.execPath,
      ["--import", tsxLoaderUrl, "--input-type=module", "--eval", script],
      { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 },
    ).trim();

    const result = JSON.parse(raw) as {
      unexpectedGlobals: string[];
      unexpectedProcess: string[];
      blockedGlobalCount: number;
      blockedProcessCount: number;
      patchFailures: string[];
    };

    expect(
      result.unexpectedGlobals,
      `New unblocked globalThis keys detected — block in blocked-globals.ts / defense-in-depth-box.ts or review and allowlist: ${result.unexpectedGlobals.join(", ")}`,
    ).toEqual([]);
    expect(
      result.unexpectedProcess,
      `New unblocked process keys detected — block in blocked-globals.ts / defense-in-depth-box.ts or review and allowlist: ${result.unexpectedProcess.join(", ")}`,
    ).toEqual([]);
    expect(result.patchFailures).toEqual([]);
    expect(result.blockedGlobalCount).toBeGreaterThanOrEqual(15);
    expect(result.blockedProcessCount).toBeGreaterThanOrEqual(40);
  });

  it("blocks every unallowlisted globalThis and process key inside a real WorkerDefenseInDepth worker thread", () => {
    const workerDefenseUrl = pathToFileURL(
      new URL("./worker-defense-in-depth.ts", import.meta.url).pathname,
    ).href;
    const tsxApiUrl = import.meta.resolve("tsx/esm/api");
    const tsxLoaderUrl = import.meta.resolve("tsx");

    // Worker threads intentionally skip process listener / _fatalException
    // plumbing so Node's worker uncaughtException & port delivery work.
    const workerSafeProcessKeys = [
      ...KNOWN_SAFE_PROCESS_KEYS,
      "_fatalException",
      "on",
      "once",
      "addListener",
      "prependListener",
      "prependOnceListener",
      "removeListener",
      "off",
      "emit",
    ];

    const hostScript = `
      import { Worker } from "node:worker_threads";

      const workerCode = \`
        (async () => {
          const { parentPort } = await import("node:worker_threads");
          const { types } = await import("node:util");
          const { register } = await import(${JSON.stringify(tsxApiUrl)});
          register();
          const { WorkerDefenseInDepth, WorkerSecurityViolationError } = await import(${JSON.stringify(workerDefenseUrl)});

          const safeGlobals = new Set(${JSON.stringify(KNOWN_SAFE_GLOBAL_KEYS)});
          const safeProcess = new Set(${JSON.stringify(workerSafeProcessKeys)});

          const workerDefense = new WorkerDefenseInDepth({});
          const unexpectedGlobals = [];
          const unexpectedProcess = [];
          let blockedGlobalCount = 0;
          let blockedProcessCount = 0;

          const verifyBlocked = (target, key) => {
            let value;
            try {
              value = target[key];
            } catch (err) {
              return err instanceof WorkerSecurityViolationError;
            }
            if (!types.isProxy(value)) {
              return false;
            }
            if (typeof value === "function") {
              try { value(); } catch (err) {
                if (err instanceof WorkerSecurityViolationError) return true;
              }
              try { new value(); } catch (err) {
                if (err instanceof WorkerSecurityViolationError) return true;
              }
              return false;
            }
            if (value && typeof value === "object") {
              try { Reflect.get(value, "__canary__"); } catch (err) {
                if (err instanceof WorkerSecurityViolationError) return true;
              }
            }
            return false;
          };

          try {
            for (const key of Reflect.ownKeys(globalThis)) {
              const name = String(key);
              if (safeGlobals.has(name)) continue;
              if (verifyBlocked(globalThis, key)) blockedGlobalCount++;
              else unexpectedGlobals.push(name);
            }
            for (const key of Reflect.ownKeys(process)) {
              const name = String(key);
              if (safeProcess.has(name)) continue;
              if (verifyBlocked(process, key)) blockedProcessCount++;
              else unexpectedProcess.push(name);
            }
          } finally {
            workerDefense.deactivate();
          }

          parentPort.postMessage({
            unexpectedGlobals,
            unexpectedProcess,
            blockedGlobalCount,
            blockedProcessCount,
          });
        })().catch((err) => {
          setImmediate(() => { throw err; });
        });
      \`;

      const worker = new Worker(workerCode, { eval: true });
      const msg = await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", (code) => {
          if (code !== 0) reject(new Error("worker exited with code " + code));
        });
      });
      await worker.terminate();
      process.stdout.write(JSON.stringify(msg));
    `;

    const raw = execFileSync(
      process.execPath,
      ["--import", tsxLoaderUrl, "--input-type=module", "--eval", hostScript],
      { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 },
    ).trim();

    const result = JSON.parse(raw) as {
      unexpectedGlobals: string[];
      unexpectedProcess: string[];
      blockedGlobalCount: number;
      blockedProcessCount: number;
    };

    expect(
      result.unexpectedGlobals,
      `New unblocked worker globalThis keys detected: ${result.unexpectedGlobals.join(", ")}`,
    ).toEqual([]);
    expect(
      result.unexpectedProcess,
      `New unblocked worker process keys detected: ${result.unexpectedProcess.join(", ")}`,
    ).toEqual([]);
    expect(result.blockedGlobalCount).toBeGreaterThanOrEqual(15);
    expect(result.blockedProcessCount).toBeGreaterThanOrEqual(50);
  });
});
