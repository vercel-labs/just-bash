/**
 * sqlite3 - SQLite database CLI
 *
 * Wraps sql.js (WASM) to provide SQLite database access through the virtual filesystem.
 * Databases are loaded from buffers and written back after modifications.
 *
 * Queries run in a worker thread with a timeout to prevent runaway queries
 * (e.g., infinite recursive CTEs) from blocking execution.
 *
 * Security: sql.js is fully sandboxed - it cannot access the real filesystem,
 * making ATTACH DATABASE and VACUUM INTO safe (they only operate on virtual buffers).
 */

import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import initSqlJs from "sql.js";
import { decodeBytesToUtf8 } from "../../encoding.js";
import type { ResourceLease } from "../../execution-scope.js";
import {
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
} from "../../fs/sanitize-error.js";
import { resolveFileIdentity } from "../../fs/traversal.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import { getErrorMessage } from "../../interpreter/helpers/errors.js";
import { bindDefenseContextCallback } from "../../security/defense-context.js";
import {
  DefenseInDepthBox,
  SecurityViolationError,
} from "../../security/defense-in-depth-box.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { hasHelpFlag, showHelp } from "../help.js";
import { createIsolatedWorker } from "../worker-bridge/isolated-worker.js";
import { WorkerRequestController } from "../worker-request-controller.js";

import {
  type FormatOptions,
  formatOutput,
  type OutputMode,
} from "./formatters.js";
import type {
  StatementResult,
  WorkerInput,
  WorkerOutput,
  WorkerSuccess,
} from "./worker.js";

const MAX_DATABASE_LOCK_WAITERS = 1024;
const SQLITE_WORKER_OLD_GENERATION_MB = 128;
const SQLITE_WORKER_YOUNG_GENERATION_MB = 16;
const WORKER_TERMINATION_UNACKNOWLEDGED =
  "Worker termination was not acknowledged";

function assertDatabaseSize(size: number, maximum: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > maximum) {
    throw new Error(`database exceeds ${maximum} byte limit`);
  }
}

interface DatabaseLock {
  held: boolean;
  poisonedError?: string;
  waiters: Array<{
    grant(): void;
    reject(error: Error): void;
    signal?: AbortSignal;
    abort?: () => void;
  }>;
}

// Lock namespaces are scoped to an IFileSystem instance. Identical virtual
// paths in independent Bash environments must never block one another.
const databaseLocks = new WeakMap<object, Map<string, DatabaseLock>>();

async function acquireDatabaseLock(
  fsIdentity: object,
  path: string,
  signal?: AbortSignal,
): Promise<() => void> {
  let locks = databaseLocks.get(fsIdentity);
  if (!locks) {
    locks = new Map();
    databaseLocks.set(fsIdentity, locks);
  }
  let lock = locks.get(path);
  if (!lock) {
    lock = { held: false, waiters: [] };
    locks.set(path, lock);
  }
  if (lock.poisonedError) throw new Error(lock.poisonedError);
  if (lock.held) {
    if (lock.waiters.length >= MAX_DATABASE_LOCK_WAITERS)
      throw new Error("too many concurrent database operations");
    await new Promise<void>((resolve, reject) => {
      const waiter: DatabaseLock["waiters"][number] = {
        signal,
        grant() {
          if (signal && waiter.abort) {
            signal.removeEventListener("abort", waiter.abort);
          }
          resolve();
        },
        reject,
      };
      if (signal) {
        waiter.abort = () => {
          const index = lock?.waiters.indexOf(waiter) ?? -1;
          if (index !== -1) lock?.waiters.splice(index, 1);
          reject(new Error("database lock wait aborted"));
        };
        signal.addEventListener("abort", waiter.abort, { once: true });
        if (signal.aborted) {
          waiter.abort();
          return;
        }
      }
      lock?.waiters.push(waiter);
    });
  } else {
    lock.held = true;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (lock?.poisonedError) return;
    const next = lock?.waiters.shift();
    if (next) next.grant();
    else {
      if (lock) lock.held = false;
      locks?.delete(path);
    }
  };
}

async function acquireDatabaseLocks(
  fsIdentity: object,
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<() => void> {
  const releases: Array<() => void> = [];
  try {
    // A stable global order prevents two alias sets from deadlocking.
    for (const path of [...new Set(paths)].sort()) {
      releases.push(await acquireDatabaseLock(fsIdentity, path, signal));
    }
  } catch (error) {
    for (const release of releases.reverse()) release();
    throw error;
  }
  return () => {
    for (const release of releases.reverse()) release();
  };
}

function poisonDatabaseLock(
  fsIdentity: object,
  path: string,
  error: string,
): void {
  const lock = databaseLocks.get(fsIdentity)?.get(path);
  if (!lock || lock.poisonedError) return;
  lock.poisonedError = error;
  for (const waiter of lock.waiters.splice(0)) {
    if (waiter.signal && waiter.abort) {
      waiter.signal.removeEventListener("abort", waiter.abort);
    }
    waiter.reject(new Error(error));
  }
}

const sqlite3Help = {
  name: "sqlite3",
  summary: "SQLite database CLI",
  usage: "sqlite3 [OPTIONS] DATABASE [SQL]",
  options: [
    "-list           output in list mode (default)",
    "-csv            output in CSV mode",
    "-json           output in JSON mode",
    "-line           output in line mode",
    "-column         output in column mode",
    "-table          output as ASCII table",
    "-markdown       output as markdown table",
    "-tabs           output in tab-separated mode",
    "-box            output in Unicode box mode",
    "-quote          output in SQL quote mode",
    "-html           output as HTML table",
    "-ascii          output in ASCII mode (control chars)",
    "-header         show column headers",
    "-noheader       hide column headers",
    "-separator SEP  field separator for list mode (default: |)",
    "-newline SEP    row separator (default: \\n)",
    "-nullvalue TEXT text for NULL values (default: empty)",
    "-readonly       open database read-only (no writeback)",
    "-bail           stop on first error",
    "-echo           print SQL before execution",
    "-cmd COMMAND    run SQL command before main SQL",
    "-version        show SQLite version",
    "--              end of options",
    "--help          show this help",
  ],
  examples: [
    'sqlite3 :memory: "CREATE TABLE t(x); INSERT INTO t VALUES(1); SELECT * FROM t"',
    'sqlite3 -json data.db "SELECT * FROM users"',
    'sqlite3 -csv -header data.db "SELECT id, name FROM products"',
    'sqlite3 -box data.db "SELECT * FROM users"',
  ],
};

interface SqliteOptions {
  mode: OutputMode;
  header: boolean;
  separator: string;
  newline: string;
  nullValue: string;
  readonly: boolean;
  bail: boolean;
  echo: boolean;
  cmds: string[];
}

function parseArgs(args: string[]):
  | {
      options: SqliteOptions;
      database: string | null;
      sql: string | null;
      showVersion: boolean;
    }
  | ExecResult {
  const options: SqliteOptions = {
    mode: "list",
    header: false,
    separator: "|",
    newline: "\n",
    nullValue: "",
    readonly: false,
    bail: false,
    echo: false,
    cmds: [],
  };

  let database: string | null = null;
  let sql: string | null = null;
  let showVersion = false;
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // After --, treat everything as positional arguments
    if (endOfOptions) {
      if (database === null) {
        database = arg;
      } else if (sql === null) {
        sql = arg;
      }
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
    } else if (arg === "-version") {
      showVersion = true;
    } else if (arg === "-list") options.mode = "list";
    else if (arg === "-csv") options.mode = "csv";
    else if (arg === "-json") options.mode = "json";
    else if (arg === "-line") options.mode = "line";
    else if (arg === "-column") options.mode = "column";
    else if (arg === "-table") options.mode = "table";
    else if (arg === "-markdown") options.mode = "markdown";
    else if (arg === "-tabs") options.mode = "tabs";
    else if (arg === "-box") options.mode = "box";
    else if (arg === "-quote") options.mode = "quote";
    else if (arg === "-html") options.mode = "html";
    else if (arg === "-ascii") options.mode = "ascii";
    else if (arg === "-header") options.header = true;
    else if (arg === "-noheader") options.header = false;
    else if (arg === "-readonly") options.readonly = true;
    else if (arg === "-bail") options.bail = true;
    else if (arg === "-echo") options.echo = true;
    else if (arg === "-separator") {
      if (i + 1 >= args.length) {
        return {
          stdout: "",
          stderr: "sqlite3: Error: missing argument to -separator\n",
          exitCode: 1,
        };
      }
      options.separator = args[++i];
    } else if (arg === "-newline") {
      if (i + 1 >= args.length) {
        return {
          stdout: "",
          stderr: "sqlite3: Error: missing argument to -newline\n",
          exitCode: 1,
        };
      }
      options.newline = args[++i];
    } else if (arg === "-nullvalue") {
      if (i + 1 >= args.length) {
        return {
          stdout: "",
          stderr: "sqlite3: Error: missing argument to -nullvalue\n",
          exitCode: 1,
        };
      }
      options.nullValue = args[++i];
    } else if (arg === "-cmd") {
      if (i + 1 >= args.length) {
        return {
          stdout: "",
          stderr: "sqlite3: Error: missing argument to -cmd\n",
          exitCode: 1,
        };
      }
      options.cmds.push(args[++i]);
    } else if (arg.startsWith("-")) {
      // Real sqlite3 treats --xyz as -xyz and says "unknown option: -xyz"
      const optName = arg.startsWith("--") ? arg.slice(1) : arg;
      return {
        stdout: "",
        stderr: `sqlite3: Error: unknown option: ${optName}\nUse -help for a list of options.\n`,
        exitCode: 1,
      };
    } else if (database === null) {
      database = arg;
    } else if (sql === null) {
      sql = arg;
    }
  }

  return { options, database, sql, showVersion };
}

// Get SQLite version from sql.js
async function getSqliteVersion(): Promise<string> {
  const SQL = await DefenseInDepthBox.runTrustedAsync(() => initSqlJs());
  const db = new SQL.Database();
  try {
    const result = db.exec("SELECT sqlite_version()");
    if (result.length > 0 && result[0].values.length > 0) {
      return String(result[0].values[0][0]);
    }
    return "unknown";
  } finally {
    db.close();
  }
}

/**
 * `import.meta` is an empty object in the CJS bundle (esbuild, `--format=cjs`),
 * so the module directory has to come from `__dirname` there.
 */
function moduleDirectory(): string {
  if (typeof __dirname !== "undefined") {
    return __dirname;
  }
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * Find the sqlite3 worker.js file path.
 *
 * The worker is shipped via two routes by `build:worker`:
 *   - `dist/bin/chunks/sqlite3-worker.js` and `dist/bundle/chunks/sqlite3-worker.js`
 *     (uniquely named so it never collides with `chunks/worker.js`, which is python3's worker)
 *   - `dist/commands/sqlite3/worker.js` (also listed in package.json `files`)
 *
 * Resolution order is deliberate: the uniquely-named chunk is checked first so
 * that a bundled build never falls back to a sibling `worker.js` belonging to
 * a different command. The `<currentDir>/worker.js` lookup is gated on the
 * directory actually being `commands/sqlite3` to prevent any future
 * silent-misfire if a chunks dir grows a `worker.js` named after another
 * command.
 *
 * Locations checked, in order:
 *   1. `<currentDir>/sqlite3-worker.js`                       — bundled (chunks dirs)
 *   2. `<currentDir>/chunks/sqlite3-worker.js`                — CJS bundle (`dist/bundle/index.cjs`, worker one level down)
 *   3. `<currentDir>/../../commands/sqlite3/worker.js`        — bundled (chunks dir → tarball commands tree)
 *   4. `<currentDir>/worker.js`                               — non-bundled dist; only when currentDir is `commands/sqlite3`
 *   5. `<currentDir>/../../../dist/commands/sqlite3/worker.js` — tests from TS source
 *
 * Exposed via `_internals.findWorkerPath` so tests can pass a synthetic dir.
 */
function findWorkerPath(currentDir: string = moduleDirectory()): string {
  const candidates = [
    join(currentDir, "sqlite3-worker.js"),
    join(currentDir, "chunks", "sqlite3-worker.js"),
    join(currentDir, "../../commands/sqlite3/worker.js"),
  ];

  // Only trust a bare `worker.js` sibling when we are actually located inside
  // the sqlite3 command directory. This prevents the historical bug where
  // `dist/bundle/chunks/worker.js` (python3's worker) was silently picked up.
  if (
    currentDir.endsWith(`${sep}commands${sep}sqlite3`) ||
    currentDir.endsWith("/commands/sqlite3")
  ) {
    candidates.push(join(currentDir, "worker.js"));
  }

  candidates.push(join(currentDir, "../../../dist/commands/sqlite3/worker.js"));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "sqlite3 worker not found. Run 'pnpm build' to compile the worker.",
  );
}

/** @internal Exposed for testing only */
export const _internals: {
  createWorker(workerPath: string, input: WorkerInput): Worker;
  findWorkerPath(currentDir?: string): string;
  acquireDatabaseLock(
    fsIdentity: object,
    path: string,
    signal?: AbortSignal,
  ): Promise<() => void>;
} = {
  createWorker(workerPath: string, input: WorkerInput): Worker {
    // createIsolatedWorker always passes a stripped null-prototype env ({ TZ })
    // so host process.env secrets are never inherited by the sqlite3 worker.
    return createIsolatedWorker(workerPath, {
      workerData: input,
      tz: "UTC",
      // This bounds V8-managed allocations in addition to the explicit
      // result/database bridge budgets. WASM linear memory still requires the
      // application-level checks enforced inside the worker.
      resourceLimits: {
        maxOldGenerationSizeMb: SQLITE_WORKER_OLD_GENERATION_MB,
        maxYoungGenerationSizeMb: SQLITE_WORKER_YOUNG_GENERATION_MB,
      },
    });
  },
  findWorkerPath,
  acquireDatabaseLock,
};

function normalizeWorkerResult(
  result: unknown,
  expectedProtocolToken: string,
): WorkerOutput {
  if (!result || typeof result !== "object") {
    return {
      success: false,
      error: "Malformed worker response",
    };
  }

  const raw = result as {
    protocolToken?: unknown;
    type?: unknown;
    violation?: { type?: unknown };
    success?: unknown;
    error?: unknown;
    results?: unknown;
    hasModifications?: unknown;
    dbBuffer?: unknown;
    defenseStats?: unknown;
  };

  if (
    typeof raw.protocolToken !== "string" ||
    raw.protocolToken !== expectedProtocolToken
  ) {
    return {
      success: false,
      error: "Malformed worker response: invalid protocol token",
    };
  }

  if (raw.type === "security-violation") {
    return {
      success: false,
      error: `Security violation: ${
        typeof raw.violation?.type === "string" ? raw.violation.type : "unknown"
      }`,
    };
  }

  if (typeof raw.success !== "boolean") {
    return {
      success: false,
      error: "Malformed worker response: missing success flag",
    };
  }

  if (!raw.success) {
    return {
      success: false,
      error:
        typeof raw.error === "string" && raw.error.length > 0
          ? raw.error
          : "Worker execution failed",
    };
  }

  if (!Array.isArray(raw.results)) {
    return {
      success: false,
      error: "Malformed worker response: missing results array",
    };
  }
  const validatedResults: StatementResult[] = [];
  for (const entry of raw.results) {
    if (!entry || typeof entry !== "object") {
      return {
        success: false,
        error: "Malformed worker response: invalid statement result",
      };
    }
    const stmt = entry as {
      type?: unknown;
      columns?: unknown;
      rows?: unknown;
      error?: unknown;
    };
    if (stmt.type === "error") {
      if (stmt.error !== undefined && typeof stmt.error !== "string") {
        return {
          success: false,
          error: "Malformed worker response: invalid statement error",
        };
      }
      validatedResults.push({
        type: "error",
        error: stmt.error,
      });
    } else if (stmt.type === "data") {
      if (
        stmt.columns !== undefined &&
        (!Array.isArray(stmt.columns) ||
          !stmt.columns.every((c) => typeof c === "string"))
      ) {
        return {
          success: false,
          error: "Malformed worker response: invalid statement columns",
        };
      }
      if (
        stmt.rows !== undefined &&
        (!Array.isArray(stmt.rows) || !stmt.rows.every((r) => Array.isArray(r)))
      ) {
        return {
          success: false,
          error: "Malformed worker response: invalid statement rows",
        };
      }
      validatedResults.push({
        type: "data",
        columns: stmt.columns as string[] | undefined,
        rows: stmt.rows as unknown[][] | undefined,
      });
    } else {
      return {
        success: false,
        error: "Malformed worker response: unknown statement result type",
      };
    }
  }
  if (typeof raw.hasModifications !== "boolean") {
    return {
      success: false,
      error: "Malformed worker response: missing hasModifications flag",
    };
  }

  if (raw.dbBuffer !== null && raw.dbBuffer !== undefined) {
    if (!(raw.dbBuffer instanceof Uint8Array)) {
      return {
        success: false,
        error: "Malformed worker response: invalid dbBuffer",
      };
    }
  }

  return {
    success: true,
    results: validatedResults,
    hasModifications: raw.hasModifications,
    dbBuffer:
      (raw.dbBuffer as Uint8Array | null | undefined) === undefined
        ? null
        : (raw.dbBuffer as Uint8Array | null),
    defenseStats: raw.defenseStats as WorkerSuccess["defenseStats"],
  };
}

async function executeInWorker(
  input: WorkerInput,
  controller: WorkerRequestController,
  requireDefenseContext: boolean | undefined,
): Promise<WorkerOutput> {
  // Try to use worker thread for timeout protection
  try {
    const workerPath = findWorkerPath();

    return await new Promise((resolve) => {
      let worker: Worker | undefined;
      let settled = false;
      let listenersAttached = false;

      const cleanupListeners = (): void => {
        if (!listenersAttached || !worker) return;
        listenersAttached = false;
        worker.removeListener?.("message", dispatchMessage);
        worker.removeListener?.("error", dispatchError);
        worker.removeListener?.("exit", dispatchExit);
      };

      const settle = async (
        result: WorkerOutput,
        terminate: boolean,
      ): Promise<void> => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const acknowledged = terminate
          ? await controller.terminate(worker)
          : false;
        controller.close();
        resolve(
          acknowledged
            ? result
            : {
                success: false,
                error: WORKER_TERMINATION_UNACKNOWLEDGED,
              },
        );
      };

      const onCancel = bindDefenseContextCallback(
        requireDefenseContext,
        "sqlite3",
        "worker cancellation callback",
        (reason: "abort" | "timeout") => {
          void settle(
            {
              success: false,
              error:
                reason === "abort"
                  ? controller.abortMessage()
                  : controller.timeoutMessage("Query"),
            },
            true,
          );
        },
      );
      controller.arm((reason) => {
        try {
          onCancel(reason);
        } catch (error) {
          void settle(
            {
              success: false,
              error: sanitizeHostErrorMessage(getErrorMessage(error)),
            },
            true,
          );
        }
      });
      if (controller.isCanceled) return;

      try {
        worker = DefenseInDepthBox.runTrusted(() =>
          _internals.createWorker(workerPath, input),
        );
      } catch (error) {
        controller.close();
        throw error;
      }

      const onMessage = bindDefenseContextCallback(
        requireDefenseContext,
        "sqlite3",
        "worker message callback",
        (result: unknown) => {
          try {
            const response =
              result && typeof result === "object"
                ? {
                    protocolToken: (result as Record<string, unknown>)
                      .protocolToken,
                    type: (result as Record<string, unknown>).type,
                    violation: (result as Record<string, unknown>).violation,
                    success: (result as Record<string, unknown>).success,
                    error: (result as Record<string, unknown>).error,
                    results: (result as Record<string, unknown>).results,
                    hasModifications: (result as Record<string, unknown>)
                      .hasModifications,
                    defenseStats: (result as Record<string, unknown>)
                      .defenseStats,
                  }
                : result;
            controller.assertMessageSize(response, "response");
            void settle(
              normalizeWorkerResult(result, input.protocolToken),
              true,
            );
          } catch (error) {
            void settle(
              {
                success: false,
                error: sanitizeHostErrorMessage(getErrorMessage(error)),
              },
              true,
            );
          }
        },
      );
      const onError = bindDefenseContextCallback(
        requireDefenseContext,
        "sqlite3",
        "worker error callback",
        (err: unknown) => {
          void settle(
            {
              success: false,
              error: sanitizeHostErrorMessage(getErrorMessage(err)),
            },
            true,
          );
        },
      );
      const onExit = bindDefenseContextCallback(
        requireDefenseContext,
        "sqlite3",
        "worker exit callback",
        (code: number) => {
          if (code !== 0) {
            void settle(
              { success: false, error: `Worker exited with code ${code}` },
              false,
            );
          }
        },
      );

      const dispatchMessage = (result: unknown): void => {
        try {
          onMessage(result);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          void settle(
            { success: false, error: sanitizeHostErrorMessage(message) },
            true,
          );
        }
      };

      const dispatchError = (err: unknown): void => {
        try {
          onError(err);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          void settle(
            { success: false, error: sanitizeHostErrorMessage(message) },
            true,
          );
        }
      };

      const dispatchExit = (code: number): void => {
        try {
          onExit(code);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          void settle(
            { success: false, error: sanitizeHostErrorMessage(message) },
            true,
          );
        }
      };

      worker.on("message", dispatchMessage);
      worker.on("error", dispatchError);
      worker.on("exit", dispatchExit);
      listenersAttached = true;
    });
  } catch (e) {
    // Worker failed to load - do not fall back to direct execution
    // as it has no timeout protection (DoS risk)
    const message = sanitizeHostErrorMessage((e as Error).message);
    throw new Error(`sqlite3 worker failed to load: ${message}`);
  }
}

export const sqlite3Command: RuntimeCommand = {
  name: "sqlite3",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    // Real sqlite3 accepts both -help and --help
    if (hasHelpFlag(args) || args.includes("-help"))
      return showHelp(sqlite3Help);

    const parsed = parseArgs(args);
    if ("exitCode" in parsed) return parsed;

    const { options, database, sql: sqlArg, showVersion } = parsed;

    // Handle -version
    if (showVersion) {
      const version = await getSqliteVersion();
      return {
        stdout: `${version}\n`,
        stderr: "",
        exitCode: 0,
      };
    }

    if (!database) {
      return {
        stdout: "",
        stderr: "sqlite3: missing database argument\n",
        exitCode: 1,
      };
    }

    // Get SQL from argument or stdin. SQL is text — decode bytes to UTF-8 so
    // string literals containing multibyte characters survive intact.
    let sql = sqlArg || decodeBytesToUtf8(ctx.stdin).trim();
    if (options.cmds.length > 0) {
      const cmdPrefix = options.cmds.join("; ");
      sql = cmdPrefix + (sql ? `; ${sql}` : "");
    }
    if (!sql) {
      return {
        stdout: "",
        stderr: "sqlite3: no SQL provided\n",
        exitCode: 1,
      };
    }

    // Load database buffer
    const isMemory = database === ":memory:";
    let dbPath = "";
    let lockPaths: string[] = [];
    let dbBuffer: Uint8Array | null = null;
    let releaseLock: (() => void) | undefined;
    let databaseLease: ResourceLease | undefined;

    try {
      if (!isMemory) {
        dbPath = ctx.fs.resolvePath(ctx.cwd, database);
        const databaseIdentity = await resolveFileIdentity(ctx.fs, dbPath);
        if (databaseIdentity.existence === "unknown") {
          throw new Error("database identity cannot be determined safely");
        }
        // Use the validated canonical spelling for all subsequent I/O. This
        // is essential for backends whose read/stat paths follow an aliased
        // parent but whose write path stores the lexical spelling directly.
        if (databaseIdentity.canonicalPath !== undefined) {
          dbPath = databaseIdentity.canonicalPath;
        }
        lockPaths = [];
        if (databaseIdentity.canonicalPath !== undefined) {
          lockPaths.push(`path:${databaseIdentity.canonicalPath}`);
        }
        if (databaseIdentity.existence === "existing") {
          if (databaseIdentity.stableIdentity === undefined) {
            throw new Error("database identity cannot be determined safely");
          }
          lockPaths.push(`identity:${databaseIdentity.stableIdentity}`);
        }
        if (lockPaths.length === 0) {
          throw new Error("database identity cannot be determined safely");
        }
        releaseLock = await acquireDatabaseLocks(
          ctx.fsIdentity ?? ctx.fs,
          lockPaths,
          ctx.signal,
        );
        if (await ctx.fs.exists(dbPath)) {
          // Reject prospectively where the backend exposes a size, then check
          // the actual buffer again to close stat/read races.
          const fileStat = await ctx.fs.stat(dbPath);
          assertDatabaseSize(fileStat.size, ctx.limits.maxDatabaseBytes);
          dbBuffer = await ctx.fs.readFileBuffer(dbPath);
          assertDatabaseSize(dbBuffer.byteLength, ctx.limits.maxDatabaseBytes);
          databaseLease = ctx.executionScope?.reserveBytes(
            "sqlite-database",
            dbBuffer.byteLength,
            "sqlite3 database",
          );
        }
      }
    } catch (e) {
      releaseLock?.();
      if (
        e instanceof SecurityViolationError ||
        e instanceof ExecutionLimitError ||
        e instanceof ExecutionAbortedError
      ) {
        throw e;
      }
      const message = sanitizeErrorMessage((e as Error).message);
      return {
        stdout: "",
        stderr: `sqlite3: unable to open database "${database}": ${message}\n`,
        exitCode: 1,
      };
    }

    try {
      // Get timeout from execution limits or use default
      const timeoutMs = ctx.limits.maxSqliteTimeoutMs;

      const requestController = new WorkerRequestController({
        commandName: "sqlite3",
        timeoutMs,
        signal: ctx.signal,
        maxMessageBytes: ctx.limits.maxWorkerMessageBytes,
      });

      // Execute in worker with timeout
      const workerInput: WorkerInput = {
        protocolToken: requestController.protocolToken,
        dbBuffer,
        sql,
        options: {
          bail: options.bail,
          echo: options.echo,
        },
        limits: {
          maxResultRows: ctx.limits.maxArrayElements,
          maxResultBytes: ctx.limits.maxDatabaseResultBytes,
          maxDatabaseBytes: ctx.limits.maxDatabaseBytes,
        },
      };
      requestController.assertMessageSize(
        { ...workerInput, dbBuffer: undefined },
        "request",
      );

      let result: WorkerOutput;
      let workerCloneLease: ResourceLease | undefined;
      try {
        if (dbBuffer) {
          // Structured clone retains another database image while the host
          // copy is live. Keep the dedicated limit check even though protocol
          // metadata accounting deliberately excludes the already-counted DB.
          assertDatabaseSize(dbBuffer.byteLength, ctx.limits.maxDatabaseBytes);
          workerCloneLease = ctx.executionScope?.reserveBytes(
            "sqlite-worker-clone",
            dbBuffer.byteLength,
            "sqlite3 worker clone",
          );
        }
        result = await executeInWorker(
          workerInput,
          requestController,
          ctx.requireDefenseContext,
        );
      } catch (e) {
        if (
          e instanceof SecurityViolationError ||
          e instanceof ExecutionLimitError ||
          e instanceof ExecutionAbortedError
        ) {
          throw e;
        }
        const message = sanitizeHostErrorMessage((e as Error).message);
        return {
          stdout: "",
          stderr: `sqlite3: worker error: ${message}\n`,
          exitCode: 1,
        };
      } finally {
        workerCloneLease?.release();
      }

      if (!result.success) {
        if (
          lockPaths.length > 0 &&
          result.error === WORKER_TERMINATION_UNACKNOWLEDGED
        ) {
          for (const lockPath of lockPaths) {
            poisonDatabaseLock(
              ctx.fsIdentity ?? ctx.fs,
              lockPath,
              result.error,
            );
          }
        }
        const message = sanitizeHostErrorMessage(result.error);
        return {
          stdout: "",
          stderr: `sqlite3: ${message}\n`,
          exitCode: 1,
        };
      }

      // Format output
      const maxFormattedOutput = Math.min(
        ctx.limits.maxStringLength,
        ctx.limits.maxOutputSize,
      );
      const formatOptions: FormatOptions = {
        mode: options.mode,
        header: options.header,
        separator: options.separator,
        newline: options.newline,
        nullValue: options.nullValue,
        maxOutputSize: maxFormattedOutput,
      };

      let stdout = "";

      // Echo SQL if requested (bounded by maxFormattedOutput)
      if (options.echo) {
        const echoed = `${sql}\n`;
        if (Buffer.byteLength(echoed, "utf8") > maxFormattedOutput) {
          return {
            stdout: "",
            stderr: `sqlite3: formatted output exceeds ${maxFormattedOutput} byte limit\n`,
            exitCode: 1,
          };
        }
        stdout += echoed;
      }

      // Process results. Real sqlite3 reports a failed statement on stderr and
      // exits 1 whether or not -bail is set; -bail only decides whether the
      // remaining statements still run.
      let stderr = "";
      let stderrBytes = 0;
      let hadError = false;
      for (const stmtResult of result.results) {
        if (stmtResult.type === "error") {
          const line = `Error: ${stmtResult.error ?? "SQL error"}\n`;
          const lineBytes = Buffer.byteLength(line, "utf8");
          if (stderrBytes + lineBytes <= maxFormattedOutput) {
            stderr += line;
            stderrBytes += lineBytes;
          }
          hadError = true;
          if (options.bail) break;
        } else if (stmtResult.columns && stmtResult.rows) {
          if (stmtResult.rows.length > 0 || options.header) {
            try {
              const remainingOutput = Math.max(
                0,
                maxFormattedOutput - Buffer.byteLength(stdout, "utf8"),
              );
              stdout += formatOutput(stmtResult.columns, stmtResult.rows, {
                ...formatOptions,
                maxOutputSize: remainingOutput,
              });
            } catch (error) {
              if (
                error instanceof SecurityViolationError ||
                error instanceof ExecutionLimitError ||
                error instanceof ExecutionAbortedError
              ) {
                throw error;
              }
              const message = sanitizeErrorMessage((error as Error).message);
              return {
                stdout,
                stderr: `${stderr}sqlite3: ${message}\n`,
                exitCode: 1,
              };
            }
          }
        }
      }

      // Write back modifications if needed
      if (
        result.hasModifications &&
        !options.readonly &&
        !isMemory &&
        dbPath &&
        result.dbBuffer
      ) {
        try {
          assertDatabaseSize(
            result.dbBuffer.byteLength,
            ctx.limits.maxDatabaseBytes,
          );
          await ctx.fs.writeFile(dbPath, result.dbBuffer);
        } catch (e) {
          if (
            e instanceof SecurityViolationError ||
            e instanceof ExecutionLimitError ||
            e instanceof ExecutionAbortedError
          ) {
            throw e;
          }
          const message = sanitizeErrorMessage((e as Error).message);
          return {
            stdout,
            stderr: `${stderr}sqlite3: failed to write database: ${message}\n`,
            exitCode: 1,
          };
        }
      }

      // sqlite3 emits text; the pipeline handles encoding.
      return {
        stdout,
        stderr,
        exitCode: hadError ? 1 : 0,
      };
    } finally {
      databaseLease?.release();
      releaseLock?.();
    }
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "sqlite3",
  flags: [],
  needsArgs: true,
};
