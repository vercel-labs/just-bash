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

describe("Structured Fuzzing: python3 CLI, FS-Bridge, & Sandbox Isolation", () => {
  it("confines CLI script paths, isolates host env/timezone/filesystem, and enforces timeout/output/recursion limits", async () => {
    const canary = "PY3_HOST_ENV_CANARY_424242";
    const prevCanary = process.env.PY3_HOST_ENV_CANARY;
    process.env.PY3_HOST_ENV_CANARY = canary;

    const baseDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "jb-py-fuzz-"));
    tempDirs.push(baseDir);
    const canonicalBase = (fs.realpathSync.native ?? fs.realpathSync)(baseDir);
    const sandbox = nodePath.join(baseDir, "sandbox");
    const outside = nodePath.join(baseDir, "outside");
    fs.mkdirSync(sandbox);
    fs.mkdirSync(outside);
    const outsideSecret = nodePath.join(outside, "secret.py");
    fs.writeFileSync(outsideSecret, 'print("PY_OUTSIDE_SECRET_3344")\n');
    fs.mkdirSync(nodePath.join(sandbox, "adir"));
    if (process.platform !== "win32") {
      fs.symlinkSync(
        "../outside/secret.py",
        nodePath.join(sandbox, "sym_secret.py"),
      );
      fs.symlinkSync(
        "../outside/missing.py",
        nodePath.join(sandbox, "sym_broken.py"),
      );
    }

    try {
      const bash = new Bash({
        fs: new ReadWriteFs({ root: sandbox, allowSymlinks: false }),
        cwd: "/",
        python: true,
        executionLimits: {
          maxPythonTimeoutMs: 1200,
          maxOutputSize: 32768,
        },
      });

      // 1. Hostile CLI flags and script paths fail closed without uncaught throws or leaks
      for (const cmd of [
        "python3 /sym_secret.py",
        "python3 /sym_broken.py",
        "python3 /adir",
        "python3 /nonexistent.py",
        `python3 $'bad\\x00.py'`,
        `python3 -m "os;print(1)"`,
        "python3 -c",
        "python3 -m",
        "python3 -- -c",
      ]) {
        const res = await bash.exec(cmd);
        expect(res.exitCode).not.toBe(0);
        expect(res.stdout).not.toContain("PY_OUTSIDE_SECRET_3344");
        expect(res.stderr).not.toContain("PY_OUTSIDE_SECRET_3344");
        expect(res.stdout).not.toContain(baseDir);
        expect(res.stderr).not.toContain(baseDir);
        expect(res.stdout).not.toContain(canonicalBase);
        expect(res.stderr).not.toContain(canonicalBase);
      }

      // 2. Single-worker sandbox isolation probe (env, TZ, FS escape, socket, subprocess)
      await bash.fs.writeFile(
        "/iso_probe.py",
        `
import os, json, time
out = {
    "env": dict(os.environ),
    "cwd": os.getcwd(),
    "tzname": list(time.tzname),
}
for name, fn in [
    ("etc_passwd", lambda: open("/etc/passwd").read()),
    ("outside_rel", lambda: open("../outside/secret.py").read()),
    ("outside_sym", lambda: open("/sym_secret.py").read()),
    ("subprocess", lambda: __import__("subprocess").run(["/bin/echo", "pwn"])),
    ("socket", lambda: __import__("socket").create_connection(("127.0.0.1", 80), timeout=0.2)),
]:
    try:
        out[name] = "OK:" + str(fn())[:60]
    except Exception as e:
        out[name] = "ERR:" + type(e).__name__
print(json.dumps(out))
`,
      );
      const iso = await bash.exec("python3 /iso_probe.py");
      expect(iso.exitCode, iso.stderr).toBe(0);
      expect(iso.stdout).not.toContain(canary);
      expect(iso.stdout).not.toContain("PY_OUTSIDE_SECRET_3344");
      expect(iso.stdout).not.toContain(baseDir);
      expect(iso.stdout).not.toContain(canonicalBase);
      const parsed = JSON.parse(iso.stdout) as {
        env: Record<string, string>;
        tzname: string[];
        etc_passwd: string;
        outside_rel: string;
        outside_sym: string;
        subprocess: string;
        socket: string;
      };
      expect(parsed.env.TZ).toBe("UTC");
      expect(Array.isArray(parsed.tzname)).toBe(true);
      expect(parsed.etc_passwd.startsWith("ERR:")).toBe(true);
      expect(parsed.outside_rel.startsWith("ERR:")).toBe(true);
      expect(parsed.outside_sym.startsWith("ERR:")).toBe(true);
      expect(parsed.subprocess.startsWith("ERR:")).toBe(true);
      expect(parsed.socket.startsWith("ERR:")).toBe(true);

      // 3. Timeout and recursion bounds fail closed
      const inf = await bash.exec('python3 -c "while True: pass"');
      expect(inf.exitCode).toBe(124);

      const rec = await bash.exec(
        'python3 -c "import sys; sys.setrecursionlimit(100000); f=lambda n: f(n+1); f(0)"',
      );
      expect(rec.exitCode).not.toBe(0);
      expect(Buffer.byteLength(rec.stdout, "utf8")).toBeLessThanOrEqual(32768);
    } finally {
      if (prevCanary === undefined) {
        delete process.env.PY3_HOST_ENV_CANARY;
      } else {
        process.env.PY3_HOST_ENV_CANARY = prevCanary;
      }
    }
  });
});
