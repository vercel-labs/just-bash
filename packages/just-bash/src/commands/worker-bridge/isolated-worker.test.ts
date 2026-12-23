import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIsolatedWorkerEnv,
  createIsolatedWorker,
  sanitizeWorkerTz,
} from "./isolated-worker.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function collectProductionTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      collectProductionTsFiles(fullPath, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

describe("isolated-worker factory", () => {
  it("sanitizes TZ values and defaults hostile/invalid inputs to UTC", () => {
    expect(sanitizeWorkerTz(undefined)).toBe("UTC");
    expect(sanitizeWorkerTz("")).toBe("UTC");
    expect(sanitizeWorkerTz("UTC")).toBe("UTC");
    expect(sanitizeWorkerTz("America/New_York")).toBe("America/New_York");
    expect(sanitizeWorkerTz("Etc/GMT-8")).toBe("Etc/GMT-8");
    expect(sanitizeWorkerTz("UTC+05:30")).toBe("UTC+05:30");

    for (const hostile of [
      "../etc/passwd",
      "UTC\x00evil",
      "UTC\nINJECT=1",
      "America/New York",
      "$(id)",
      "A".repeat(128),
    ]) {
      expect(sanitizeWorkerTz(hostile), `should reject ${hostile}`).toBe("UTC");
    }
  });

  it("builds a null-prototype env with only TZ and zero host process.env entries", () => {
    const prev = process.env.JB_ISOLATED_WORKER_SECRET;
    process.env.JB_ISOLATED_WORKER_SECRET = "TOP_SECRET_HOST_ENV_VALUE";
    try {
      const env = buildIsolatedWorkerEnv();
      expect(Object.getPrototypeOf(env)).toBeNull();
      expect(Object.keys(env)).toEqual(["TZ"]);
      expect(env.TZ).toBe("UTC");
      expect(env.JB_ISOLATED_WORKER_SECRET).toBeUndefined();
      expect(env.PATH).toBeUndefined();

      const custom = buildIsolatedWorkerEnv("Europe/Berlin");
      expect(Object.getPrototypeOf(custom)).toBeNull();
      expect(Object.keys(custom)).toEqual(["TZ"]);
      expect(custom.TZ).toBe("Europe/Berlin");
    } finally {
      if (prev === undefined) {
        delete process.env.JB_ISOLATED_WORKER_SECRET;
      } else {
        process.env.JB_ISOLATED_WORKER_SECRET = prev;
      }
    }
  });

  it("spawns a real worker thread without inheriting host process.env secrets", async () => {
    const prev = process.env.JB_ISOLATED_WORKER_SECRET;
    process.env.JB_ISOLATED_WORKER_SECRET = "TOP_SECRET_HOST_ENV_VALUE";
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jb-iso-worker-"));
    tempDirs.push(tmp);
    const workerScript = path.join(tmp, "echo-env.mjs");
    fs.writeFileSync(
      workerScript,
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.postMessage({
  keys: Object.keys(process.env),
  tz: process.env.TZ,
  leaked: process.env.JB_ISOLATED_WORKER_SECRET ?? null,
  workerData,
});
`,
    );

    try {
      const worker = createIsolatedWorker(workerScript, {
        workerData: { probe: 42 },
        tz: "America/Chicago",
      });
      const msg = await new Promise<{
        keys: string[];
        tz: string;
        leaked: string | null;
        workerData: { probe: number };
      }>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      await worker.terminate();

      expect(msg.keys).toEqual(["TZ"]);
      expect(msg.tz).toBe("America/Chicago");
      expect(msg.leaked).toBeNull();
      expect(msg.workerData).toEqual({ probe: 42 });
    } finally {
      if (prev === undefined) {
        delete process.env.JB_ISOLATED_WORKER_SECRET;
      } else {
        process.env.JB_ISOLATED_WORKER_SECRET = prev;
      }
    }
  });

  it("static guard: no production file outside isolated-worker.ts constructs `new Worker(` directly", () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.resolve(thisDir, "../..");
    const allowedFile = path.resolve(thisDir, "isolated-worker.ts");
    const files = collectProductionTsFiles(srcRoot);
    const offenders: string[] = [];

    for (const file of files) {
      if (path.resolve(file) === allowedFile) continue;
      const source = fs.readFileSync(file, "utf8");
      if (/\bnew\s+Worker\s*\(/.test(source)) {
        offenders.push(path.relative(srcRoot, file));
      }
    }

    expect(
      offenders,
      `Use createIsolatedWorker() from src/commands/worker-bridge/isolated-worker.ts instead of direct \`new Worker(\`: ${offenders.join(", ")}`,
    ).toEqual([]);
  });
});
