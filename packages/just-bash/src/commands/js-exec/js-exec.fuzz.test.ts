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
      "enum ${class /* ",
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

  it("isolates host os/process info, hardens URL/Headers/Buffer shims, handles resource bombs, and isolates invokeTool payloads", async () => {
    const canary = "JB_FUZZ_HOST_SECRET_CANARY_98765";
    const prevCanary = process.env.JB_FUZZ_HOST_SECRET_CANARY;
    process.env.JB_FUZZ_HOST_SECRET_CANARY = canary;

    try {
      const bash = new Bash({
        cwd: "/",
        javascript: {
          invokeTool: async (toolPath, argsJson) =>
            JSON.stringify({ ok: true, toolPath, argsJson }),
        },
        executionLimits: {
          maxJsTimeoutMs: 1500,
          maxOutputSize: 131072,
        },
        files: {
          "/probe.js": `
            const os = require("os");
            const url = require("url");
            const assert = require("assert");
            const util = require("util");
            const qs = require("querystring");

            // 1. Virtualized os/process metadata (never host values)
            const meta = {
              env: process.env,
              argv: process.argv,
              homedir: os.homedir(),
              hostname: os.hostname(),
              tmpdir: os.tmpdir(),
              cpus: os.cpus(),
              userInfo: typeof os.userInfo,
            };

            // 2. IPv6 URL parsing regression
            const u6 = new URL("http://[::1]:8080/a?b=1#c");
            assert.strictEqual(u6.hostname, "[::1]");
            assert.strictEqual(u6.port, "8080");
            assert.strictEqual(u6.pathname, "/a");

            // 3. Headers array-of-pairs init & prototype-key safety
            const hArr = new Headers([["X-A", "1"], ["X-A", "2"]]);
            assert.strictEqual(hArr.get("x-a"), "1, 2");
            const hObj = new Headers(JSON.parse('{"__proto__":"p","constructor":"c","x-ok":"1"}'));
            assert.strictEqual(hObj.get("__proto__"), "p");
            assert.strictEqual(hObj.get("x-ok"), "1");

            // 4. Buffer.concat 32-bit wraparound & url.format(null)
            let concatThrew = false;
            try { Buffer.concat([Buffer.from("abc")], 4294967296); } catch (e) { concatThrew = e instanceof RangeError; }
            assert.strictEqual(concatThrew, true);
            assert.strictEqual(url.format(null), "");

            // 5. Circular assert.deepStrictEqual, constructor/toString prototype-chain rejection, & 10k-entry parsers
            const ca = { x: 1 }; ca.self = ca;
            const cb = { x: 1 }; cb.self = cb;
            assert.deepStrictEqual(ca, cb);
            assert.throws(() => assert.deepStrictEqual({ constructor: Object }, { secret: "different" }));
            assert.throws(() => assert.deepStrictEqual({ toString: Object.prototype.toString }, { secret: "different" }));
            assert.strictEqual(Object.getPrototypeOf(process.env), null);
            assert.strictEqual(process.env.constructor, undefined);
            for (const pk of ["constructor", "prototype", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
              assert.throws(() => require(pk));
              assert.throws(() => require("node:" + pk));
            }
            assert.strictEqual(qs.parse("a=1&".repeat(10000)).a.length, 10000);
            assert.strictEqual(new URLSearchParams("a=1&".repeat(10000)).size, 10000);
            assert.strictEqual(util.format("%s".repeat(10000), "x").length, 19999);

            // 6. invokeTool with prototype-key payload
            const tRes = await tools.ns.echo(JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","x":1}'));
            assert.strictEqual(tRes.ok, true);
            assert.strictEqual(({}).polluted, undefined);

            console.log(JSON.stringify(meta));
          `,
        },
      });

      const res = await bash.exec("js-exec /probe.js");
      expect(res.exitCode, res.stderr).toBe(0);
      expect(res.stdout).not.toContain(canary);
      const hostHome = os.homedir();
      if (hostHome && hostHome.length > 3 && hostHome !== "/home/user") {
        expect(res.stdout).not.toContain(hostHome);
      }
      const hostName = os.hostname();
      if (
        hostName &&
        hostName.length > 3 &&
        hostName !== "localhost" &&
        hostName !== "sandbox"
      ) {
        expect(res.stdout).not.toContain(hostName);
      }
      const hostUser = os.userInfo().username;
      if (hostUser && hostUser.length > 3 && hostUser !== "user") {
        expect(res.stdout).not.toContain(hostUser);
      }

      // Parallel js-exec burst under defenseInDepth (env isolation, timeout, AbortSignal, UTF-8 output bound)
      const acJs = new AbortController();
      setTimeout(() => acJs.abort(), 80);
      const mkJs = (tag: string, maxOutputSize = 2048) =>
        new Bash({
          javascript: true,
          defenseInDepth: true,
          env: { JS_TAG: tag },
          executionLimits: { maxJsTimeoutMs: 700, maxOutputSize },
        });
      const [jA, jB, jTo, jAb, jUtf8] = await Promise.all([
        mkJs("J_A").exec(
          "js-exec -c \"console.log(process.env.JS_TAG, 'JB_FUZZ_HOST_SECRET_CANARY' in process.env)\"",
        ),
        mkJs("J_B").exec(
          "js-exec -c \"console.log(process.env.JS_TAG, 'JB_FUZZ_HOST_SECRET_CANARY' in process.env)\"",
        ),
        mkJs("J_TO").exec('js-exec -c "while(true){}"'),
        mkJs("J_AB").exec('js-exec -c "while(true){}"', {
          signal: acJs.signal,
        }),
        mkJs("J_U", 200).exec("js-exec -c \"console.log('漢'.repeat(1000))\""),
      ]);
      expect(jA.exitCode).toBe(0);
      expect(jA.stdout.trim()).toBe("J_A false");
      expect(jB.exitCode).toBe(0);
      expect(jB.stdout.trim()).toBe("J_B false");
      expect(jTo.exitCode).toBe(124);
      expect(jAb.exitCode).toBe(124);
      expect(
        Buffer.byteLength(jUtf8.stdout, "utf8") +
          Buffer.byteLength(jUtf8.stderr, "utf8"),
      ).toBeLessThanOrEqual(200);
      for (const r of [jA, jB, jTo, jAb, jUtf8]) {
        expect(`${r.stdout}\n${r.stderr}`).not.toContain(
          "SUPER_SECRET_CANARY_98765",
        );
      }
    } finally {
      if (prevCanary === undefined) {
        delete process.env.JB_FUZZ_HOST_SECRET_CANARY;
      } else {
        process.env.JB_FUZZ_HOST_SECRET_CANARY = prevCanary;
      }
    }
  });
});
