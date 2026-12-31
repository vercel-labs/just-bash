import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const distDir = path.join(pkgDir, "dist");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// 1. Generate TypeScript declarations (.d.ts) with isolatedDeclarations
const tscBin = path.join(pkgDir, "node_modules", ".bin", "tsc");
execFileSync(tscBin, ["-p", "tsconfig.build.json"], {
  cwd: pkgDir,
  stdio: "inherit",
});

// Generate CJS declarations (.d.cts) with .cjs relative specifiers so
// TypeScript moduleResolution: "node16" / "nodenext" CJS consumers resolve
// a pure CJS declaration graph without TS1479/TS1541.
for (const file of fs.readdirSync(distDir)) {
  if (!file.endsWith(".d.ts")) continue;
  const content = fs.readFileSync(path.join(distDir, file), "utf8");
  const cjsContent = content.replace(
    /((?:from\s+|import\s*\(\s*)["']\.\/[^"']+)\.js(["'])/g,
    "$1.cjs$2",
  );
  fs.writeFileSync(
    path.join(distDir, file.replace(/\.d\.ts$/, ".d.cts")),
    cjsContent,
  );
}

// 2. Node ESM bundles (code-split so index, lock, audit share the same module state)
await esbuild.build({
  entryPoints: {
    index: path.join(pkgDir, "src", "index.ts"),
    lock: path.join(pkgDir, "src", "lock.ts"),
    audit: path.join(pkgDir, "src", "audit.ts"),
  },
  bundle: true,
  splitting: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  outdir: distDir,
  chunkNames: "chunks/[name]-[hash]",
  packages: "external",
});

// 3. Node CJS main bundle + thin lock.cjs / audit.cjs wrappers sharing index.cjs state
await esbuild.build({
  entryPoints: [path.join(pkgDir, "src", "index.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  outfile: path.join(distDir, "index.cjs"),
  packages: "external",
});

fs.writeFileSync(
  path.join(distDir, "lock.cjs"),
  [
    '"use strict";',
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const { installNoEval } = require("./index.cjs");',
    "const handle = installNoEval({ allowOptOut: false, logViolations: true });",
    "exports.handle = handle;",
    "exports.default = handle;",
    "",
  ].join("\n"),
);

fs.writeFileSync(
  path.join(distDir, "audit.cjs"),
  [
    '"use strict";',
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const { installNoEval } = require("./index.cjs");',
    "const handle = installNoEval({",
    "  auditMode: true,",
    "  allowOptOut: false,",
    "  logViolations: true,",
    "});",
    "exports.handle = handle;",
    "exports.default = handle;",
    "",
  ].join("\n"),
);

// 4. Browser ESM bundles (zero node:* imports; code-split so browser, lock.browser, audit.browser share state)
const browserShimsPlugin = {
  name: "browser-shims",
  setup(build) {
    build.onResolve({ filter: /^\.\/async-context\.js$/ }, () => ({
      path: path.join(pkgDir, "src", "async-context.browser.ts"),
    }));
    build.onResolve({ filter: /^\.\/node-hooks\.js$/ }, () => ({
      path: path.join(pkgDir, "src", "node-hooks.browser.ts"),
    }));
  },
};

await esbuild.build({
  entryPoints: {
    browser: path.join(pkgDir, "src", "browser.ts"),
    "lock.browser": path.join(pkgDir, "src", "lock.ts"),
    "audit.browser": path.join(pkgDir, "src", "audit.ts"),
  },
  bundle: true,
  splitting: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  outdir: distDir,
  chunkNames: "chunks/browser-[name]-[hash]",
  plugins: [browserShimsPlugin],
});

// 4b. Browser CJS bundles (zero node:* imports; used by CJS browser bundlers
// and CJS runners with `browser` export condition such as jest-environment-jsdom)
await esbuild.build({
  entryPoints: [path.join(pkgDir, "src", "browser.ts")],
  bundle: true,
  platform: "browser",
  format: "cjs",
  target: "es2022",
  outfile: path.join(distDir, "browser.cjs"),
  plugins: [browserShimsPlugin],
});

fs.writeFileSync(
  path.join(distDir, "lock.browser.cjs"),
  [
    '"use strict";',
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const { installNoEval } = require("./browser.cjs");',
    "const handle = installNoEval({ allowOptOut: false, logViolations: true });",
    "exports.handle = handle;",
    "exports.default = handle;",
    "",
  ].join("\n"),
);

fs.writeFileSync(
  path.join(distDir, "audit.browser.cjs"),
  [
    '"use strict";',
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const { installNoEval } = require("./browser.cjs");',
    "const handle = installNoEval({",
    "  auditMode: true,",
    "  allowOptOut: false,",
    "  logViolations: true,",
    "});",
    "exports.handle = handle;",
    "exports.default = handle;",
    "",
  ].join("\n"),
);

// Verify zero node:* imports leaked into browser bundles
for (const file of [
  "browser.js",
  "lock.browser.js",
  "audit.browser.js",
  "browser.cjs",
  "lock.browser.cjs",
  "audit.browser.cjs",
]) {
  const content = fs.readFileSync(path.join(distDir, file), "utf8");
  if (content.includes("node:")) {
    throw new Error(
      `Browser bundle ${file} unexpectedly contains a node: import`,
    );
  }
}
for (const file of fs.readdirSync(path.join(distDir, "chunks"))) {
  if (!file.startsWith("browser-")) continue;
  const content = fs.readFileSync(path.join(distDir, "chunks", file), "utf8");
  if (content.includes("node:")) {
    throw new Error(
      `Browser chunk ${file} unexpectedly contains a node: import`,
    );
  }
}
