import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgDir, "..", "..");
const fixtureDir = path.join(pkgDir, "test", "fixtures", "nextjs-app");

function createSanitizedNextEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not acquire free port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServer(
  url: string,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Next.js server exited prematurely with code ${child.exitCode}.\nLogs:\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(url);
      if (res.status < 500) {
        return res;
      }
      lastError = new Error(`HTTP ${res.status}: ${await res.text()}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for Next.js server at ${url}: ${String(lastError)}\nLogs:\n${getLogs()}`,
  );
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
    }, 5_000);
    killTimer.unref();

    child.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });

    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(killTimer);
      resolve();
    }
  });
}

function linkNodeModules(tmpAppDir: string): void {
  const targetNodeModules = path.join(tmpAppDir, "node_modules");
  fs.mkdirSync(targetNodeModules, { recursive: true });
  const pkgNodeModules = path.join(pkgDir, "node_modules");
  for (const dep of ["next", "react", "react-dom", "typescript"]) {
    const depSrc = path.join(pkgNodeModules, dep);
    if (fs.existsSync(depSrc)) {
      fs.symlinkSync(depSrc, path.join(targetNodeModules, dep), "dir");
    }
  }
  const typesSrc = path.join(pkgNodeModules, "@types");
  if (fs.existsSync(typesSrc)) {
    fs.symlinkSync(typesSrc, path.join(targetNodeModules, "@types"), "dir");
  }
  // Link the built `no-eval` package itself as `node_modules/no-eval`
  fs.symlinkSync(pkgDir, path.join(targetNodeModules, "no-eval"), "dir");
}

describe("Next.js integration with no-eval in instrumentation.ts", () => {
  const tmpDirs: string[] = [];
  let nextBin = "";

  beforeAll(() => {
    // Ensure dist/ is built before Next.js imports `no-eval`
    if (!fs.existsSync(path.join(pkgDir, "dist", "lock.js"))) {
      execFileSync(
        process.execPath,
        [path.join(pkgDir, "scripts", "build.mjs")],
        {
          cwd: pkgDir,
          stdio: "inherit",
        },
      );
    }
    nextBin = path.join(pkgDir, "node_modules", ".bin", "next");
  });

  afterAll(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function buildNextApp(
    instrumentationSource?: string,
    bundler: "webpack" | "turbopack" = "webpack",
  ): string {
    // Turbopack enforces hermetic resolution inside `turbopack.root` and treats
    // paths containing `node_modules/` as external dependencies, so place its
    // temporary app directory directly under `pkgDir` (cleaned up in `afterAll`).
    const tmpBase = bundler === "turbopack" ? pkgDir : os.tmpdir();
    const appDir = fs.mkdtempSync(path.join(tmpBase, ".tmp-nextjs-test-"));
    tmpDirs.push(appDir);
    fs.cpSync(fixtureDir, appDir, { recursive: true });
    if (bundler === "turbopack") {
      fs.writeFileSync(
        path.join(appDir, "next.config.mjs"),
        [
          "/** @type {import('next').NextConfig} */",
          "const nextConfig = {",
          "  poweredByHeader: false,",
          `  turbopack: { root: ${JSON.stringify(repoRoot)} },`,
          "};",
          "export default nextConfig;",
          "",
        ].join("\n"),
      );
    }
    if (instrumentationSource !== undefined) {
      fs.writeFileSync(
        path.join(appDir, "instrumentation.ts"),
        instrumentationSource,
      );
    }
    linkNodeModules(appDir);

    execFileSync(
      nextBin,
      ["build", bundler === "turbopack" ? "--turbopack" : "--webpack"],
      {
        cwd: appDir,
        env: createSanitizedNextEnv(),
        stdio: "pipe",
      },
    );

    return appDir;
  }

  async function verifyNextServer(appDir: string): Promise<void> {
    const port = await findFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const logs: string[] = [];

    const child = spawn(
      nextBin,
      ["start", "-H", "127.0.0.1", "-p", String(port)],
      {
        cwd: appDir,
        env: createSanitizedNextEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    child.stdout?.on("data", (chunk: Buffer) =>
      logs.push(chunk.toString("utf8")),
    );
    child.stderr?.on("data", (chunk: Buffer) =>
      logs.push(chunk.toString("utf8")),
    );

    try {
      const healthRes = await waitForServer(
        `${baseUrl}/api/health`,
        child,
        () => logs.join(""),
      );
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        locked: boolean;
        timerValue: number;
        hasStack: boolean;
        patchFailures: string[] | null;
      };
      expect(healthJson).toEqual({
        ok: true,
        locked: true,
        timerValue: 42,
        hasStack: true,
        patchFailures: [],
      });

      // 1. Verify SSR App Router page renders cleanly with no-eval locked
      const ssrRes = await fetch(`${baseUrl}/`);
      expect(ssrRes.status).toBe(200);
      const html = await ssrRes.text();
      expect(html).toContain("no-eval Next.js SSR OK");
      expect(html).toContain("Error: ssr-probe");

      // 2. Verify all attack vectors throw NoEvalViolationError & CallSite sanitization in API Route Handler
      const attackRes = await fetch(`${baseUrl}/api/attack`);
      expect(attackRes.status).toBe(200);
      const attackJson = (await attackRes.json()) as {
        allBlocked: boolean;
        prepareStackTraceWorking: boolean;
        results: Array<{
          name: string;
          blocked: boolean;
          violationType: string | null;
          errorName: string | null;
        }>;
      };

      expect(attackJson.allBlocked, JSON.stringify(attackJson, null, 2)).toBe(
        true,
      );
      expect(attackJson.prepareStackTraceWorking).toBe(true);
      expect(attackJson.results).toEqual([
        {
          name: "indirect_eval",
          blocked: true,
          violationType: "eval",
          errorName: "NoEvalViolationError",
        },
        {
          name: "new_function",
          blocked: true,
          violationType: "function_constructor",
          errorName: "NoEvalViolationError",
        },
        {
          name: "object_constructor_chain",
          blocked: true,
          violationType: "function_constructor",
          errorName: "NoEvalViolationError",
        },
        {
          name: "async_function_constructor",
          blocked: true,
          violationType: "async_function_constructor",
          errorName: "NoEvalViolationError",
        },
        {
          name: "timer_string_eval",
          blocked: true,
          violationType: "timer_string_eval",
          errorName: "NoEvalViolationError",
        },
        {
          name: "assign_global_eval",
          blocked: true,
          violationType: "tamper_attempt",
          errorName: "NoEvalViolationError",
        },
        {
          name: "define_property_function",
          blocked: true,
          violationType: null,
          errorName: "TypeError",
        },
        {
          name: "define_property_stack_trace_limit",
          blocked: true,
          violationType: null,
          errorName: "TypeError",
        },
      ]);

      // 3. Verify server stays healthy after handling attack probes
      const postHealthRes = await fetch(`${baseUrl}/api/health`);
      expect(postHealthRes.status).toBe(200);
      const postSsrRes = await fetch(`${baseUrl}/`);
      expect(postSsrRes.status).toBe(200);
    } finally {
      await stopChildProcess(child);
    }
  }

  it('boots Next.js (webpack) with line-1 `import "no-eval/lock"` in instrumentation.ts, renders SSR, and blocks all attacks', async () => {
    const appDir = buildNextApp(undefined, "webpack");
    await verifyNextServer(appDir);
  }, 60_000);

  it('boots Next.js (Turbopack) with line-1 `import "no-eval/lock"` in instrumentation.ts, renders SSR, and blocks all attacks', async () => {
    const appDir = buildNextApp(undefined, "turbopack");
    await verifyNextServer(appDir);
  }, 60_000);

  it("boots Next.js with top-level `installNoEval()` in instrumentation.ts, renders SSR, and blocks all attacks", async () => {
    const appDir = buildNextApp(
      [
        'import { installNoEval } from "no-eval";',
        "",
        "const handle = installNoEval();",
        "(globalThis as Record<string, unknown>).__NO_EVAL_PATCH_FAILURES__ =",
        "  handle.getPatchFailures();",
        "",
        "export function register(): void {}",
        "",
      ].join("\n"),
    );
    await verifyNextServer(appDir);
  }, 60_000);
});
