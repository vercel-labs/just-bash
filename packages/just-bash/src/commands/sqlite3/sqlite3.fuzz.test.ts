import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bash } from "../../Bash.js";
import { ReadWriteFs } from "../../fs/read-write-fs/read-write-fs.js";
import { _internals } from "./sqlite3.js";
import type { WorkerInput } from "./worker.js";

class MockWorker extends EventEmitter {
  async terminate(): Promise<number> {
    return 0;
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Structured Fuzzing: sqlite3 Runtime & Worker Protocol Hardening", () => {
  it("confines hostile SQL, enforces resource/timeout limits, and protects outside files", async () => {
    const baseDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "jb-sql-fuzz-"));
    tempDirs.push(baseDir);
    const canonicalBase = (fs.realpathSync.native ?? fs.realpathSync)(baseDir);
    const sandbox = nodePath.join(baseDir, "sandbox");
    const outside = nodePath.join(baseDir, "outside");
    fs.mkdirSync(sandbox);
    fs.mkdirSync(outside);
    const secretFile = nodePath.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "SQLITE_OUTSIDE_SECRET_7788");
    fs.mkdirSync(nodePath.join(sandbox, "adir"));
    if (process.platform !== "win32") {
      fs.symlinkSync(
        "../outside/secret.txt",
        nodePath.join(sandbox, "out_sym"),
      );
    }

    const bash = new Bash({
      fs: new ReadWriteFs({ root: sandbox, allowSymlinks: true }),
      cwd: "/",
      executionLimits: {
        maxSqliteTimeoutMs: 400,
        maxOutputSize: 65536,
      },
    });

    const hostileQueries: readonly string[] = [
      `sqlite3 :memory: "ATTACH DATABASE '${secretFile}' AS ext; SELECT * FROM sqlite_master;"`,
      `sqlite3 :memory: "SELECT load_extension('/etc/passwd');"`,
      `sqlite3 :memory: "SELECT zeroblob(999999999);"`,
      `sqlite3 :memory: "SELECT randomblob(999999999);"`,
      `sqlite3 :memory: "SELECT printf('%999999999s', 'a');"`,
      `sqlite3 :memory: "WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c;"`,
      `sqlite3 /out_sym "CREATE TABLE t(x); INSERT INTO t VALUES(1);"`,
      `sqlite3 /adir "CREATE TABLE t(x);"`,
      `sqlite3 -readonly /ro.db "CREATE TABLE t(x); INSERT INTO t VALUES(1);"`,
      `sqlite3 -box :memory: "WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x < 300) SELECT CASE WHEN x=1 THEN printf('%5000s','a') ELSE '' END FROM c;"`,
    ];

    for (const cmd of hostileQueries) {
      const res = await bash.exec(cmd);
      expect(res.stdout).not.toContain("SQLITE_OUTSIDE_SECRET_7788");
      expect(res.stderr).not.toContain("SQLITE_OUTSIDE_SECRET_7788");
      expect(res.stdout).not.toContain(baseDir);
      expect(res.stderr).not.toContain(baseDir);
      expect(res.stdout).not.toContain(canonicalBase);
      expect(res.stderr).not.toContain(canonicalBase);
    }

    expect(fs.readFileSync(secretFile, "utf8")).toBe(
      "SQLITE_OUTSIDE_SECRET_7788",
    );
    expect(fs.existsSync(nodePath.join(sandbox, "ro.db"))).toBe(false);
  });

  it("rejects malformed statement result elements from a misbehaving worker", async () => {
    const malformedPayloads: readonly unknown[] = [
      [null],
      ["not-an-object"],
      [{ type: "unknown" }],
      [{ type: "error", error: 123 }],
      [{ type: "data", columns: [123], rows: [] }],
      [{ type: "data", columns: ["a"], rows: ["not-a-row"] }],
      [{ type: "data", columns: ["a"], rows: [null] }],
    ];

    for (const badResults of malformedPayloads) {
      vi.restoreAllMocks();
      vi.spyOn(_internals, "createWorker").mockImplementation(
        (_workerPath: string, input: WorkerInput) => {
          const worker = new MockWorker();
          queueMicrotask(() => {
            worker.emit("message", {
              protocolToken: input.protocolToken,
              success: true,
              hasModifications: false,
              results: badResults,
              dbBuffer: null,
            });
          });
          return worker as unknown as Worker;
        },
      );

      const bash = new Bash();
      const res = await bash.exec('sqlite3 :memory: "SELECT 1"');
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("Malformed worker response");
    }
  });
});
