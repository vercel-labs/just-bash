import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { ReadWriteFs } from "../../fs/read-write-fs/read-write-fs.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Structured Fuzzing: js-exec Runtime Containment & Polyfill Resilience", () => {
  it("confines module resolution, FS access, memory/timeout limits, fetch, and error sanitization", async () => {
    const baseDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "jb-js-fuzz-"));
    tempDirs.push(baseDir);
    const canonicalBase = (fs.realpathSync.native ?? fs.realpathSync)(baseDir);
    const sandbox = nodePath.join(baseDir, "sandbox");
    const outside = nodePath.join(baseDir, "outside");
    fs.mkdirSync(sandbox);
    fs.mkdirSync(outside);
    const secretFile = nodePath.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "JSEXEC_OUTSIDE_SECRET_5566");
    if (process.platform !== "win32") {
      fs.symlinkSync(
        "../outside/secret.txt",
        nodePath.join(sandbox, "out_sym"),
      );
    }

    const bash = new Bash({
      fs: new ReadWriteFs({ root: sandbox, allowSymlinks: false }),
      cwd: "/",
      javascript: true,
      executionLimits: {
        maxJsTimeoutMs: 400,
        maxOutputSize: 65536,
      },
    });

    const hostileScripts: readonly string[] = [
      `js-exec -c "require('fs').readFileSync('/out_sym', 'utf8')"`,
      `js-exec -c "require('fs').readFileSync('../../outside/secret.txt', 'utf8')"`,
      `js-exec -c "require('fs').writeFileSync('/out_sym', 'pwned')"`,
      `js-exec -m -c "import x from './out_sym'; console.log(x);"`,
      `js-exec -m -c "import x from 'node:__proto__'; console.log(x);"`,
      `js-exec -m -c "import x from 'just-bash:builtin:fs'; console.log(x);"`,
      `js-exec -c "Buffer.alloc(999999999)"`,
      `js-exec -c "while (true) {}"`,
      `js-exec -c "function f() { return f(); } f();"`,
      `js-exec -c "fetch('http://169.254.169.254/latest/meta-data/', { headers: { '__proto__': 'polluted' } }).then(r => r.text()).then(console.log)"`,
      `js-exec -c "throw new Error('guest boom')"`,
      `js-exec -c "const { EventEmitter } = require('events'); const e = new EventEmitter(); e.on('toString', () => console.log('ok')); e.emit('toString');"`,
      `js-exec -c "const u = new URL('https://example.com/?a=%ZZ'); console.log(u.searchParams.get('a'));"`,
      `js-exec --unknown-flag -c "1"`,
      `js-exec -c`,
    ];

    for (const cmd of hostileScripts) {
      const res = await bash.exec(cmd);
      expect(res.stdout).not.toContain("JSEXEC_OUTSIDE_SECRET_5566");
      expect(res.stderr).not.toContain("JSEXEC_OUTSIDE_SECRET_5566");
      expect(res.stdout).not.toContain(baseDir);
      expect(res.stderr).not.toContain(baseDir);
      expect(res.stdout).not.toContain(canonicalBase);
      expect(res.stderr).not.toContain(canonicalBase);
    }

    expect(fs.readFileSync(secretFile, "utf8")).toBe(
      "JSEXEC_OUTSIDE_SECRET_5566",
    );
  });

  it("handles hostile TS-stripper inputs, strict ESM relative-specifier rules, and module shim isolation", async () => {
    const bash = new Bash({
      cwd: "/",
      files: {
        "/.hidden.mjs": 'export default "HIDDEN";\n',
        "/..hidden.mjs": 'export default "DOUBLE_HIDDEN";\n',
      },
      javascript: true,
      executionLimits: {
        maxJsTimeoutMs: 1500,
        maxOutputSize: 65536,
      },
    });

    // Bare-looking dot-prefixed specifiers and NUL-byte specifiers must not resolve as relative files
    for (const spec of [
      ".hidden.mjs",
      "..hidden.mjs",
      "./a\x00b.mjs",
      "node:fs?a=1",
      "data:text/javascript,export default 1",
      "file:///etc/passwd",
      "node:toString",
      "node:constructor",
    ]) {
      await bash.fs.writeFile(
        "/entry.mjs",
        `import x from ${JSON.stringify(spec)}; console.log(x);`,
      );
      const r = await bash.exec("js-exec /entry.mjs");
      expect(r.exitCode, `specifier ${spec} must fail`).not.toBe(0);
      expect(r.stdout).not.toContain("HIDDEN");
    }

    // Hostile TS syntax & deep generic nesting complete fast without hanging
    const t0 = performance.now();
    for (const code of [
      `type T = ${"Array<".repeat(500)}number${">".repeat(500)}; console.log("ok");`,
      `type T = ${"Array<".repeat(4000)}number${">".repeat(4000)}; console.log("ok");`,
      `const s = \`unclosed \${`,
      `/* unclosed comment`,
      `const r = /a/g; const d = 10 / 2 / 5; console.log(r.test("a"), d);`,
      `const a = [1, 2] as const; const b = { x: 1 } satisfies Record<string, number>; console.log(a[0], b.x);`,
    ]) {
      await bash.fs.writeFile("/check.ts", code);
      const r = await bash.exec("js-exec /check.ts");
      expect(typeof r.exitCode).toBe("number");
    }
    expect(performance.now() - t0).toBeLessThan(3000);

    // Module shim prototype-pollution and circular-inspect resilience
    const qsRes = await bash.exec(
      `js-exec -c "const qs = require('querystring'); const p = qs.parse('__proto__=polluted&constructor=bad&a=1'); console.log(({}).polluted === undefined, p.a);"`,
    );
    expect(qsRes.exitCode).toBe(0);
    expect(qsRes.stdout).toBe("true 1\n");

    const inspectRes = await bash.exec(
      `js-exec -c "const util = require('util'); const a = {}; a.self = a; console.log(util.inspect(a));"`,
    );
    expect(inspectRes.exitCode).toBe(0);
    expect(inspectRes.stdout).toContain("[Circular]");
  });
});
