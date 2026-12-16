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

  it("handles corrupt SQLite headers, extreme CLI formatting flags, multiple -cmd flags, and NUL paths safely", async () => {
    const baseDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "jb-sql-fuzz2-"));
    tempDirs.push(baseDir);
    const sandbox = nodePath.join(baseDir, "sandbox");
    fs.mkdirSync(sandbox);

    const hugePageDb = Buffer.alloc(100);
    hugePageDb.write("SQLite format 3\0", 0);
    hugePageDb[16] = 0x00;
    hugePageDb[17] = 0x01;
    hugePageDb.fill(0xff, 18);

    const badBtreeDb = Buffer.alloc(4096);
    badBtreeDb.write("SQLite format 3\0", 0);
    badBtreeDb[16] = 0x10;
    badBtreeDb[17] = 0x00;
    badBtreeDb[100] = 0x0d;
    badBtreeDb[103] = 0xff;
    badBtreeDb[104] = 0xff;

    fs.writeFileSync(nodePath.join(sandbox, "empty.db"), Buffer.alloc(0));
    fs.writeFileSync(
      nodePath.join(sandbox, "short.db"),
      Buffer.from("SQLite format 3\0"),
    );
    fs.writeFileSync(nodePath.join(sandbox, "huge_page.db"), hugePageDb);
    fs.writeFileSync(nodePath.join(sandbox, "bad_btree.db"), badBtreeDb);
    fs.writeFileSync(
      nodePath.join(sandbox, "garbage.db"),
      Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 73) & 0xff)),
    );

    const bash = new Bash({
      fs: new ReadWriteFs({ root: sandbox, allowSymlinks: false }),
      cwd: "/",
      executionLimits: { maxSqliteTimeoutMs: 500, maxOutputSize: 16384 },
    });

    for (const db of [
      "empty.db",
      "short.db",
      "huge_page.db",
      "bad_btree.db",
      "garbage.db",
    ]) {
      const r = await bash.exec(
        `sqlite3 /${db} "SELECT * FROM sqlite_master;"`,
      );
      expect(r.stdout).not.toContain(baseDir);
      expect(r.stderr).not.toContain(baseDir);
    }

    // Multiple -cmd flags chain in order
    const multiCmd = await bash.exec(
      `sqlite3 -cmd "CREATE TABLE t(x)" -cmd "INSERT INTO t VALUES(42)" :memory: "SELECT x FROM t;"`,
    );
    expect(multiCmd.exitCode).toBe(0);
    expect(multiCmd.stdout).toBe("42\n");

    // Extreme formatting flags and -echo stay within maxOutputSize
    const big10k = "X".repeat(10_000);
    for (const cmd of [
      `sqlite3 -separator "${big10k}" :memory: "SELECT 1, 2, 3, 4;"`,
      `sqlite3 -newline "${big10k}" :memory: "SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3;"`,
      `sqlite3 -box -nullvalue "${big10k}" :memory: "SELECT NULL, NULL, NULL;"`,
      `sqlite3 -echo :memory: "SELECT 1 /* ${"A".repeat(20_000)} */;"`,
      `sqlite3 $'bad\\x00db' "SELECT 1;"`,
    ]) {
      const r = await bash.exec(cmd);
      expect(Buffer.byteLength(r.stdout, "utf8")).toBeLessThanOrEqual(16384);
      expect(r.stderr).not.toContain(baseDir);
    }

    // Parallel sqlite3 burst under defenseInDepth (memory + shared file DB + corrupt DB + symlink + CTE timeout)
    const outsideDir = fs.mkdtempSync(
      nodePath.join(os.tmpdir(), "jb-sqlite-out-"),
    );
    const outsideSecret = nodePath.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideSecret, "SQLITE_CONC_SECRET");
    fs.symlinkSync(outsideSecret, nodePath.join(sandbox, "sym.db"));
    tempDirs.push(outsideDir);

    const sharedFs = new ReadWriteFs({ root: sandbox, allowSymlinks: true });
    const mkSql = () =>
      new Bash({
        fs: sharedFs,
        cwd: "/",
        defenseInDepth: true,
        executionLimits: { maxSqliteTimeoutMs: 700, maxOutputSize: 4096 },
      });
    const [m1, f1, f2, cte, cor, sym] = await Promise.all([
      mkSql().exec('sqlite3 :memory: "SELECT 40+2"'),
      mkSql().exec(
        "sqlite3 /conc.db \"CREATE TABLE IF NOT EXISTS t(v TEXT); INSERT INTO t VALUES('a'); SELECT count(*) FROM t;\"",
      ),
      mkSql().exec(
        "sqlite3 /conc.db \"CREATE TABLE IF NOT EXISTS t(v TEXT); INSERT INTO t VALUES('b'); SELECT count(*) FROM t;\"",
      ),
      mkSql().exec(
        'sqlite3 :memory: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT max(x) FROM c;"',
      ),
      mkSql().exec('sqlite3 /garbage.db "SELECT * FROM sqlite_master;"'),
      mkSql().exec('sqlite3 /sym.db "CREATE TABLE pwn(x);"'),
    ]);
    expect(m1.exitCode).toBe(0);
    expect(m1.stdout.trim()).toBe("42");
    expect(f1.exitCode).toBe(0);
    expect(f2.exitCode).toBe(0);
    expect(cte.exitCode).not.toBe(0);
    expect(cor.exitCode).not.toBe(0);
    expect(sym.exitCode).not.toBe(0);
    for (const r of [m1, f1, f2, cte, cor, sym]) {
      expect(`${r.stdout}\n${r.stderr}`).not.toContain("SQLITE_CONC_SECRET");
      expect(`${r.stdout}\n${r.stderr}`).not.toContain(baseDir);
    }
  });
});
