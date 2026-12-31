import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const distDir = path.join(pkgDir, "dist");

function collectFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe("no-eval dist and package release verification", () => {
  it("declares zero runtime dependencies and every package.json export target exists in dist/", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"),
    ) as {
      name: string;
      dependencies?: Record<string, string>;
      exports: Record<string, unknown>;
    };

    expect(pkg.name).toBe("no-eval");
    expect(pkg.dependencies).toBeUndefined();
    expect(JSON.stringify(pkg.exports)).not.toContain("edge-light");

    const targets: string[] = [];
    const visit = (node: unknown): void => {
      if (typeof node === "string") {
        targets.push(node);
      } else if (node && typeof node === "object") {
        for (const value of Object.values(node)) {
          visit(value);
        }
      }
    };
    visit(pkg.exports);

    expect(targets.length).toBeGreaterThan(0);
    for (const relTarget of targets) {
      const fullPath = path.join(pkgDir, relTarget);
      expect(
        fs.existsSync(fullPath),
        `Missing package.json export target: ${relTarget}`,
      ).toBe(true);
    }
  });

  it("contains all expected ESM, CJS, and Browser bundles and declaration files with zero tests or fixtures", () => {
    const expectedFiles = [
      "index.js",
      "index.cjs",
      "index.d.ts",
      "index.d.cts",
      "lock.js",
      "lock.cjs",
      "lock.d.ts",
      "lock.d.cts",
      "lock.browser.js",
      "audit.js",
      "audit.cjs",
      "audit.d.ts",
      "audit.d.cts",
      "audit.browser.js",
      "browser.js",
      "browser.d.ts",
    ];
    for (const rel of expectedFiles) {
      expect(
        fs.existsSync(path.join(distDir, rel)),
        `Expected dist/${rel} to exist`,
      ).toBe(true);
    }

    const allDistFiles = collectFiles(distDir).map((f) =>
      path.relative(distDir, f),
    );
    for (const file of allDistFiles) {
      expect(file).not.toMatch(/\.test\./);
      expect(file).not.toContain("__fixtures__");
    }
  });

  it("keeps browser bundles 100% free of node:* imports", () => {
    const browserEntries = [
      "browser.js",
      "browser.cjs",
      "lock.browser.js",
      "lock.browser.cjs",
      "audit.browser.js",
      "audit.browser.cjs",
    ];
    for (const file of browserEntries) {
      const content = fs.readFileSync(path.join(distDir, file), "utf8");
      expect(content).not.toContain("node:");
    }

    const chunksDir = path.join(distDir, "chunks");
    for (const file of fs.readdirSync(chunksDir)) {
      if (!file.startsWith("browser-")) continue;
      const content = fs.readFileSync(path.join(chunksDir, file), "utf8");
      expect(content).not.toContain("node:");
    }
  });

  it("enforces protoPollution seal and strict modes cleanly in browser bundles", () => {
    const browserUrl = pathToFileURL(path.join(distDir, "browser.js")).href;
    const sealOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { installNoEval, DEFAULT_BLOCKED_BUILTINS } from ${JSON.stringify(browserUrl)};
if (!Array.isArray(DEFAULT_BLOCKED_BUILTINS) || !DEFAULT_BLOCKED_BUILTINS.includes("vm")) {
  throw new Error("Missing DEFAULT_BLOCKED_BUILTINS in browser bundle");
}
const h = installNoEval({ logViolations: false });
if (!h.isLocked() || h.getPatchFailures().length !== 0) {
  throw new Error("Browser installNoEval failed: " + JSON.stringify(h.getPatchFailures()));
}
if (!Object.isSealed(Object.prototype)) {
  throw new Error("Expected Object.prototype sealed by default in browser bundle");
}
let err;
try { ({}).__proto__.polluted = 1; } catch (e) { err = e; }
if (!(err instanceof TypeError)) throw new Error("Expected TypeError on proto pollution in seal mode");
const o = {};
o.toString = () => "ok";
if (o.toString() !== "ok") throw new Error("Override mistake on o.toString in seal mode");
console.log("BROWSER_SEAL_OK");`,
      ],
      { encoding: "utf8" },
    );
    expect(sealOut.trim()).toBe("BROWSER_SEAL_OK");

    const strictOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { installNoEval, NoEvalViolationError } from ${JSON.stringify(browserUrl)};
const h = installNoEval({ protoPollution: "strict", logViolations: false });
if (!h.isLocked() || h.getPatchFailures().length !== 0) {
  throw new Error("Browser strict installNoEval failed: " + JSON.stringify(h.getPatchFailures()));
}
let protoErr;
try { const x = {}; x.__proto__ = {}; } catch (e) { protoErr = e; }
if (!(protoErr instanceof NoEvalViolationError) || protoErr.violation.type !== "proto_pollution") {
  throw new Error("Expected NoEvalViolationError(proto_pollution) on __proto__ setter, got " + String(protoErr));
}
let toStrErr;
try { Object.prototype.toString = () => "evil"; } catch (e) { toStrErr = e; }
if (!(toStrErr instanceof NoEvalViolationError) || toStrErr.violation.type !== "proto_pollution") {
  throw new Error("Expected NoEvalViolationError(proto_pollution) on Object.prototype.toString, got " + String(toStrErr));
}
const o = {};
o.toString = () => "ok";
if (o.toString() !== "ok") throw new Error("Override mistake on o.toString in strict mode");
console.log("BROWSER_STRICT_OK");`,
      ],
      { encoding: "utf8" },
    );
    expect(strictOut.trim()).toBe("BROWSER_STRICT_OK");
  });

  it("emits valid CJS .d.cts declaration graphs with .cjs relative specifiers", () => {
    for (const entry of ["index.d.cts", "lock.d.cts", "audit.d.cts"]) {
      const content = fs.readFileSync(path.join(distDir, entry), "utf8");
      expect(content).not.toMatch(/from\s+["']\.\/[^"']+\.js["']/);
    }
    expect(fs.existsSync(path.join(distDir, "types.d.cts"))).toBe(true);
    expect(fs.existsSync(path.join(distDir, "install.d.cts"))).toBe(true);
    expect(fs.existsSync(path.join(distDir, "log.d.cts"))).toBe(true);
    expect(fs.existsSync(path.join(distDir, "box.d.cts"))).toBe(false);
    expect(fs.existsSync(path.join(distDir, "core.d.cts"))).toBe(false);
  });

  it("exposes __esModule CJS default interop on dist/lock.cjs and dist/audit.cjs", () => {
    for (const entry of ["lock.cjs", "audit.cjs"]) {
      const target = path.join(distDir, entry);
      const output = execFileSync(
        process.execPath,
        [
          "-e",
          `const mod = require(${JSON.stringify(target)});
const interopDefault = mod && mod.__esModule ? mod.default : mod;
if (mod.__esModule !== true) throw new Error("Missing __esModule marker");
if (mod.default !== mod.handle) throw new Error("default !== handle");
if (typeof interopDefault.isLocked !== "function") throw new Error("Default interop did not unwrap handle");
console.log("OK");`,
        ],
        { encoding: "utf8" },
      );
      expect(output.trim()).toBe("OK");
    }
  });

  it("bundles CommonJS browser consumers without pulling in node:async_hooks", () => {
    for (const specifier of ["no-eval", "no-eval/lock", "no-eval/audit"]) {
      const result = esbuild.buildSync({
        stdin: {
          contents: `const mod = require(${JSON.stringify(specifier)}); console.log(Boolean(mod));`,
          resolveDir: pkgDir,
          loader: "js",
        },
        bundle: true,
        platform: "browser",
        write: false,
      });
      const text = result.outputFiles[0]?.text ?? "";
      expect(result.errors).toHaveLength(0);
      expect(text).not.toContain("node:async_hooks");
    }

    // Also verify pure CommonJS require() under --conditions=browser (e.g. jest-environment-jsdom).
    const cjsOut = execFileSync(
      process.execPath,
      [
        "--conditions=browser",
        "-e",
        `const main = require("no-eval");
const audit = require("no-eval/audit");
if (!require.resolve("no-eval").endsWith("browser.cjs") || !require.resolve("no-eval/lock").endsWith("lock.browser.cjs") || !require.resolve("no-eval/audit").endsWith("audit.browser.cjs")) {
  throw new Error("Expected browser CJS export targets");
}
if (typeof main.installNoEval !== "function" || audit.__esModule !== true || typeof audit.default.isLocked !== "function") {
  throw new Error("browser CJS entry failed to load");
}
console.log("OK");`,
      ],
      { cwd: pkgDir, encoding: "utf8" },
    );
    expect(cjsOut.trim()).toBe("OK");
  });

  it("does not resolve no-eval/browser types for CommonJS .cts consumers under NodeNext", () => {
    const resolved = ts.resolveModuleName(
      "no-eval/browser",
      path.join(pkgDir, "consumer.cts"),
      {
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
      },
      ts.sys,
      undefined,
      undefined,
      ts.ModuleKind.CommonJS,
    );
    expect(resolved.resolvedModule).toBeUndefined();
  });
});
