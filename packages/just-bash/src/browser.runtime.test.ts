/**
 * Browser runtime execution tests.
 *
 * Bundles src/browser.ts with the exact browser build aliases and executes it
 * inside a clean vm context without Node's `process` global or Node builtin
 * polyfills to catch regressions like ReferenceError: process is not defined
 * or unshimmed node:* imports.
 */

import { resolve } from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

const packageRoot = resolve(__dirname, "..");
const shimPath = resolve(__dirname, "shims/browser-unsupported.js");

let browserIife: string;
let blockedGlobalsIife: string;

beforeAll(async () => {
  const [browserBuild, blockedGlobalsBuild] = await Promise.all([
    build({
      absWorkingDir: packageRoot,
      stdin: {
        contents: `
          import { Bash } from "./src/browser.ts";
          globalThis.__JustBashBrowser = Bash;
        `,
        resolveDir: packageRoot,
        loader: "ts",
      },
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
      define: { __BROWSER__: "true" },
      alias: {
        "node:async_hooks": shimPath,
        "node:dns": shimPath,
        "node:module": shimPath,
        "node:zlib": shimPath,
      },
    }),
    build({
      absWorkingDir: packageRoot,
      stdin: {
        contents: `
          import { getBlockedGlobals, getBlockedGlobalViolationTypes } from "./src/security/blocked-globals.ts";
          globalThis.__getBlockedGlobals = getBlockedGlobals;
          globalThis.__getBlockedGlobalViolationTypes = getBlockedGlobalViolationTypes;
        `,
        resolveDir: packageRoot,
        loader: "ts",
      },
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
    }),
  ]);

  expect(browserBuild.outputFiles).toHaveLength(1);
  expect(blockedGlobalsBuild.outputFiles).toHaveLength(1);
  browserIife = browserBuild.outputFiles[0].text;
  blockedGlobalsIife = blockedGlobalsBuild.outputFiles[0].text;
}, 30_000);

function createBrowserContext(): vm.Context {
  const sandbox = Object.assign(Object.create(null), {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    structuredClone,
    atob,
    btoa,
    Intl,
    __outerTextEncoder: TextEncoder,
    __outerTextDecoder: TextDecoder,
  });
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  // Ensure TextEncoder produces a Uint8Array from the VM realm, matching browsers.
  vm.runInContext(
    `
    globalThis.TextEncoder = class TextEncoder {
      constructor() { this._enc = new __outerTextEncoder(); }
      encode(input) { return new Uint8Array(this._enc.encode(input)); }
    };
    globalThis.TextDecoder = class TextDecoder {
      constructor(label, options) { this._dec = new __outerTextDecoder(label, options); }
      decode(input, options) { return this._dec.decode(input, options); }
    };
    `,
    ctx,
  );
  vm.runInContext(browserIife, ctx, { filename: "just-bash.browser.js" });
  return ctx;
}

describe("browser bundle runtime without process", () => {
  it("runs tree and standard commands without process defined", async () => {
    const ctx = createBrowserContext();

    const result = (await vm.runInContext(
      `(async () => {
        if (typeof process !== "undefined") {
          throw new Error("expected process to be undefined");
        }
        const bash = new globalThis.__JustBashBrowser({
          files: {
            "readme.md": "hello bash",
            "src/index.js": "console.log('hello');",
          },
          cwd: "/",
        });
        const tree = await bash.exec("tree /src");
        const rg = await bash.exec("rg hello /readme.md");
        const rgZip = await bash.exec("rg -z hello /readme.md");
        const gzip = await bash.exec("gzip -c /readme.md");
        const defense = await (new globalThis.__JustBashBrowser({
          files: { "a.txt": "ok" },
          defenseInDepth: true,
        })).exec("cat /a.txt");
        return { tree, rg, rgZip, gzip, defense };
      })()`,
      ctx,
    )) as {
      tree: { stdout: string; stderr: string; exitCode: number };
      rg: { stdout: string; stderr: string; exitCode: number };
      rgZip: { stdout: string; stderr: string; exitCode: number };
      gzip: { stdout: string; stderr: string; exitCode: number };
      defense: { stdout: string; stderr: string; exitCode: number };
    };

    expect(result.tree.exitCode).toBe(0);
    expect(result.tree.stderr).toBe("");
    expect(result.tree.stdout).toBe(
      "/src\n`-- index.js\n\n0 directories, 1 file\n",
    );

    expect(result.rg.exitCode).toBe(0);
    expect(result.rg.stderr).toBe("");
    expect(result.rg.stdout).toBe("hello bash\n");

    expect(result.rgZip.exitCode).toBe(2);
    expect(result.rgZip.stdout).toBe("");
    expect(result.rgZip.stderr).toBe(
      "rg: -z/--search-zip is not available in browser environments\n",
    );

    expect(result.gzip.exitCode).toBe(1);
    expect(result.gzip.stdout).toBe("");
    expect(result.gzip.stderr).toBe(
      "gzip: /readme.md: node:zlib is not available in browser environments\n",
    );

    expect(result.defense.exitCode).toBe(0);
    expect(result.defense.stderr).toBe("");
    expect(result.defense.stdout).toBe("ok");
  });

  it("getBlockedGlobals succeeds without __BROWSER__ when process is undefined", () => {
    const ctx = vm.createContext(Object.assign(Object.create(null), { Intl }));
    vm.runInContext(blockedGlobalsIife, ctx, {
      filename: "blocked-globals.browser.js",
    });

    const summary = vm.runInContext(
      `(() => {
        if (typeof process !== "undefined") {
          throw new Error("expected process to be undefined");
        }
        const globals = globalThis.__getBlockedGlobals();
        const types = globalThis.__getBlockedGlobalViolationTypes();
        return {
          hasFunction: globals.some((g) => g.prop === "Function"),
          hasProcessEnv: globals.some((g) => g.violationType === "process_env"),
          hasFunctionType: types.has("function_constructor"),
          hasProcessEnvType: types.has("process_env"),
        };
      })()`,
      ctx,
    ) as {
      hasFunction: boolean;
      hasProcessEnv: boolean;
      hasFunctionType: boolean;
      hasProcessEnvType: boolean;
    };

    expect(summary).toEqual({
      hasFunction: true,
      hasProcessEnv: false,
      hasFunctionType: true,
      hasProcessEnvType: false,
    });
  });
});
