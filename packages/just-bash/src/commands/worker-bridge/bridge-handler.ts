/**
 * Main thread bridge handler
 *
 * Runs on the main thread and processes filesystem, I/O, HTTP, and exec
 * requests from a worker thread via SharedArrayBuffer + Atomics.
 */

import { utf8ByteLength } from "../../encoding.js";
import {
  isFatalExecutionError,
  rethrowFatalExecutionError,
} from "../../fatal-execution-error.js";
import { fromBuffer } from "../../fs/encoding.js";
import type { IFileSystem } from "../../fs/interface.js";
import {
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
} from "../../fs/sanitize-error.js";
import { shellJoinArgs } from "../../helpers/shell-quote.js";
import type { SecureFetch } from "../../network/fetch.js";
import { DefenseInDepthBox } from "../../security/defense-in-depth-box.js";
import { _clearFiniteTimeout, _setTimeoutIfFinite } from "../../timers.js";
import type { CommandExecOptions, ExecResult } from "../../types.js";
import { safeJsonParseObject } from "../../utils/json.js";
import {
  ErrorCode,
  type ErrorCodeType,
  Flags,
  OpCode,
  type OpCodeType,
  ProtocolBuffer,
  Status,
} from "./protocol.js";

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export interface BridgeOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Handles requests from a worker thread.
 */
export class BridgeHandler {
  private protocol: ProtocolBuffer;
  private running = false;
  private stopped = false;
  private output: BridgeOutput = { stdout: "", stderr: "", exitCode: 0 };
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private outputLimitExceeded = false;
  private startTime = 0;
  private timeoutMs = 0;

  constructor(
    sharedBuffer: SharedArrayBuffer,
    private fs: IFileSystem,
    private cwd: string,
    private commandName: string,
    private secureFetch: SecureFetch | undefined = undefined,
    private maxOutputSize = 0,
    private exec:
      | ((command: string, options: CommandExecOptions) => Promise<ExecResult>)
      | undefined = undefined,
    private invokeTool:
      | ((path: string, argsJson: string) => Promise<string>)
      | undefined = undefined,
  ) {
    this.protocol = new ProtocolBuffer(sharedBuffer);
  }

  /**
   * Returns remaining milliseconds before the overall execution deadline.
   */
  private remainingMs(): number {
    return Math.max(0, this.timeoutMs - (Date.now() - this.startTime));
  }

  /**
   * Races a promise against the remaining execution deadline.
   * If the deadline expires first, sets `this.running = false` and rejects.
   */
  private raceDeadline<T>(fn: () => Promise<T>): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) {
      this.running = false;
      this.output.exitCode = 124;
      this.output.stderr += `\n${this.commandName}: execution timeout exceeded\n`;
      return Promise.reject(new Error("Operation timed out"));
    }
    const promise = fn();
    if (remaining === Number.POSITIVE_INFINITY) return promise;
    return new Promise<T>((resolve, reject) => {
      const timer = _setTimeoutIfFinite(() => {
        this.running = false;
        this.output.exitCode = 124;
        this.output.stderr += `\n${this.commandName}: execution timeout exceeded\n`;
        reject(new Error("Operation timed out"));
      }, remaining);
      // Settle with native await, not .then: the sandbox's patched
      // Promise.prototype.then drops callbacks once the handle is deactivated.
      void (async () => {
        try {
          resolve(await promise);
        } catch (error) {
          // leaf-catch: forwards every error to the outer Promise via reject(error)
          reject(error);
        } finally {
          _clearFiniteTimeout(timer);
        }
      })();
    });
  }

  /**
   * Run the handler loop until EXIT operation or timeout.
   */
  async run(timeoutMs: number): Promise<BridgeOutput> {
    // A stop that arrived before the loop started (the worker could not be
    // constructed, or the command was canceled first) ends it here.
    if (this.stopped) {
      return this.output;
    }
    this.running = true;
    this.startTime = Date.now();
    this.timeoutMs = timeoutMs;

    while (this.running) {
      const elapsed = Date.now() - this.startTime;
      if (elapsed >= timeoutMs) {
        this.output.stderr += `\n${this.commandName}: execution timeout exceeded\n`;
        this.output.exitCode = 124;
        break;
      }

      // Wait for worker to set status to READY
      const remainingMs = this.remainingMs();
      const ready = await this.protocol.waitUntilReady(remainingMs);
      if (!ready) {
        this.output.stderr += `\n${this.commandName}: execution timeout exceeded\n`;
        this.output.exitCode = 124;
        break;
      }
      if (!this.running) break;

      const opCode = this.protocol.getOpCode();
      await this.handleOperation(opCode);

      // handleOperation sets status to SUCCESS/ERROR
      // Notify worker so it wakes up and sees the result
      this.protocol.notify();
    }

    return this.output;
  }

  /**
   * Ends the loop. An operation already in flight runs to completion first,
   * so run() returns only after its host side effects have landed.
   */
  stop(): void {
    this.stopped = true;
    this.running = false;
    // Wake a handler blocked before the worker's first bridge operation.
    this.protocol.setStatus(Status.READY);
    this.protocol.notify();
  }

  private async handleOperation(opCode: OpCodeType): Promise<void> {
    try {
      switch (opCode) {
        case OpCode.READ_FILE:
          await this.handleReadFile();
          break;
        case OpCode.WRITE_FILE:
          await this.handleWriteFile();
          break;
        case OpCode.STAT:
          await this.handleStat();
          break;
        case OpCode.LSTAT:
          await this.handleLstat();
          break;
        case OpCode.READDIR:
          await this.handleReaddir();
          break;
        case OpCode.MKDIR:
          await this.handleMkdir();
          break;
        case OpCode.RM:
          await this.handleRm();
          break;
        case OpCode.EXISTS:
          await this.handleExists();
          break;
        case OpCode.APPEND_FILE:
          await this.handleAppendFile();
          break;
        case OpCode.SYMLINK:
          await this.handleSymlink();
          break;
        case OpCode.READLINK:
          await this.handleReadlink();
          break;
        case OpCode.CHMOD:
          await this.handleChmod();
          break;
        case OpCode.REALPATH:
          await this.handleRealpath();
          break;
        case OpCode.RENAME:
          await this.handleRename();
          break;
        case OpCode.COPY_FILE:
          await this.handleCopyFile();
          break;
        case OpCode.WRITE_STDOUT:
          this.handleWriteStdout();
          break;
        case OpCode.WRITE_STDERR:
          this.handleWriteStderr();
          break;
        case OpCode.EXIT:
          this.handleExit();
          break;
        case OpCode.HTTP_REQUEST:
          await this.handleHttpRequest();
          break;
        case OpCode.EXEC_COMMAND:
          await this.handleExecCommand();
          break;
        case OpCode.INVOKE_TOOL:
          await this.handleInvokeTool();
          break;
        default:
          this.protocol.setErrorCode(ErrorCode.IO_ERROR);
          this.protocol.setStatus(Status.ERROR);
      }
    } catch (e) {
      if (isFatalExecutionError(e)) {
        this.running = false;
        this.protocol.setErrorCode(ErrorCode.IO_ERROR);
        this.protocol.setStatus(Status.ERROR);
        this.protocol.notify();
        rethrowFatalExecutionError(e);
      }
      this.setErrorFromException(e);
    }
  }

  private resolvePath(path: string): string {
    return this.fs.resolvePath(this.cwd, path);
  }

  private async handleReadFile(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const content = await this.fs.readFileBuffer(path);
      this.protocol.setResult(content);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleWriteFile(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    const data = this.protocol.getData();
    try {
      await this.fs.writeFile(path, data);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleStat(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const stat = await this.fs.stat(path);
      this.protocol.encodeStat(stat);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleLstat(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const stat = await this.fs.lstat(path);
      this.protocol.encodeStat(stat);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleReaddir(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const entries = await this.fs.readdir(path);
      this.protocol.setResultFromString(JSON.stringify(entries));
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleMkdir(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    const flags = this.protocol.getFlags();
    const recursive = (flags & Flags.MKDIR_RECURSIVE) !== 0;
    try {
      await this.fs.mkdir(path, { recursive });
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleRm(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    const flags = this.protocol.getFlags();
    const recursive = (flags & Flags.RECURSIVE) !== 0;
    const force = (flags & Flags.FORCE) !== 0;
    try {
      await this.fs.rm(path, { recursive, force });
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleExists(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const exists = await this.fs.exists(path);
      this.protocol.setResult(new Uint8Array([exists ? 1 : 0]));
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleAppendFile(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    const data = this.protocol.getData();
    try {
      await this.fs.appendFile(path, data);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleSymlink(): Promise<void> {
    const path = this.protocol.getPath();
    const data = this.protocol.getDataAsString();
    const linkPath = this.resolvePath(path);
    try {
      await this.fs.symlink(data, linkPath);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleReadlink(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const target = await this.fs.readlink(path);
      this.protocol.setResultFromString(target);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleChmod(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    const mode = this.protocol.getMode();
    try {
      await this.fs.chmod(path, mode);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleRealpath(): Promise<void> {
    const path = this.resolvePath(this.protocol.getPath());
    try {
      const realpath = await this.fs.realpath(path);
      this.protocol.setResultFromString(realpath);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleRename(): Promise<void> {
    const oldPath = this.resolvePath(this.protocol.getPath());
    const newPath = this.resolvePath(this.protocol.getDataAsString());
    try {
      await this.fs.mv(oldPath, newPath);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private async handleCopyFile(): Promise<void> {
    const src = this.resolvePath(this.protocol.getPath());
    const dest = this.resolvePath(this.protocol.getDataAsString());
    try {
      await this.fs.cp(src, dest);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      this.setErrorFromException(e);
    }
  }

  private handleWriteStdout(): void {
    const data = this.protocol.getDataAsString();
    if (!this.tryAppendOutput("stdout", data)) {
      this.outputLimitExceeded = true;
      this.output.exitCode = 1;
      this.appendOutputLimitError();
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.protocol.setResultFromString("Output size limit exceeded");
      this.protocol.setStatus(Status.ERROR);
      return;
    }
    this.protocol.setStatus(Status.SUCCESS);
  }

  private handleWriteStderr(): void {
    const data = this.protocol.getDataAsString();
    if (!this.tryAppendOutput("stderr", data)) {
      this.outputLimitExceeded = true;
      this.output.exitCode = 1;
      this.appendOutputLimitError();
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.protocol.setResultFromString("Output size limit exceeded");
      this.protocol.setStatus(Status.ERROR);
      return;
    }
    this.protocol.setStatus(Status.SUCCESS);
  }

  private handleExit(): void {
    const exitCode = this.protocol.getFlags() & 0xff;
    if (!this.outputLimitExceeded) {
      this.output.exitCode = exitCode;
    } else if (this.output.exitCode === 0) {
      this.output.exitCode = 1;
    }
    this.protocol.setStatus(Status.SUCCESS);
    this.running = false;
  }

  private tryAppendOutput(stream: "stdout" | "stderr", data: string): boolean {
    if (this.outputLimitExceeded) {
      return false;
    }

    const dataBytes = utf8ByteLength(data);
    if (
      this.maxOutputSize > 0 &&
      this.stdoutBytes + this.stderrBytes + dataBytes > this.maxOutputSize
    ) {
      return false;
    }

    if (stream === "stdout") {
      this.output.stdout += data;
      this.stdoutBytes += dataBytes;
    } else {
      this.output.stderr += data;
      this.stderrBytes += dataBytes;
    }
    return true;
  }

  private appendOutputLimitError(): void {
    if (this.maxOutputSize <= 0) {
      return;
    }

    const fullMsg = `${this.commandName}: total output size exceeded (>${this.maxOutputSize} bytes), increase executionLimits.maxOutputSize\n`;
    const msg = truncateUtf8ToBytes(fullMsg, this.maxOutputSize);
    if (this.output.stderr.includes("total output size exceeded")) {
      return;
    }

    const msgBytes = utf8ByteLength(msg);
    const budgetForExisting = Math.max(0, this.maxOutputSize - msgBytes);
    if (this.stdoutBytes + this.stderrBytes > budgetForExisting) {
      if (this.stderrBytes >= budgetForExisting) {
        this.output.stdout = "";
        this.stdoutBytes = 0;
        this.output.stderr = truncateUtf8ToBytes(
          this.output.stderr,
          budgetForExisting,
        );
        this.stderrBytes = utf8ByteLength(this.output.stderr);
      } else {
        this.output.stdout = truncateUtf8ToBytes(
          this.output.stdout,
          budgetForExisting - this.stderrBytes,
        );
        this.stdoutBytes = utf8ByteLength(this.output.stdout);
      }
    }
    this.output.stderr += msg;
    this.stderrBytes += msgBytes;
  }

  private async handleHttpRequest(): Promise<void> {
    const fetchFn = this.secureFetch;
    if (!fetchFn) {
      this.protocol.setErrorCode(ErrorCode.NETWORK_NOT_CONFIGURED);
      this.protocol.setResultFromString(
        "Network access not configured. Enable network in Bash options.",
      );
      this.protocol.setStatus(Status.ERROR);
      return;
    }

    const url = this.protocol.getPath();
    const requestJson = this.protocol.getDataAsString();

    try {
      let request: {
        method?: unknown;
        headers?: unknown;
        body?: unknown;
      };
      if (requestJson) {
        const parsed = safeJsonParseObject(requestJson);
        if (!parsed) {
          throw new TypeError("Invalid HTTP request payload");
        }
        request = parsed as {
          method?: unknown;
          headers?: unknown;
          body?: unknown;
        };
      } else {
        request = Object.create(null) as {
          method?: unknown;
          headers?: unknown;
          body?: unknown;
        };
      }
      const safeHeaders =
        request.headers === undefined
          ? undefined
          : (() => {
              if (
                !request.headers ||
                typeof request.headers !== "object" ||
                Array.isArray(request.headers)
              ) {
                throw new TypeError("Invalid HTTP request headers");
              }
              const out = Object.create(null) as Record<string, string>;
              for (const [k, v] of Object.entries(
                request.headers as Record<string, unknown>,
              )) {
                out[k] = String(v);
              }
              return out;
            })();
      // Cap fetch to the remaining execution deadline via raceDeadline
      // (secureFetch uses AbortController internally for its timeoutMs,
      // but raceDeadline guarantees we don't hang if it never settles).
      const remaining = this.remainingMs();
      const result = await this.raceDeadline(() =>
        fetchFn(url, {
          method:
            request.method === undefined ? undefined : String(request.method),
          headers: safeHeaders,
          body: request.body === undefined ? undefined : String(request.body),
          timeoutMs: remaining,
        }),
      );

      // Return response as JSON
      const response = JSON.stringify({
        status: result.status,
        statusText: result.statusText,
        headers: result.headers,
        bodyBase64: fromBuffer(result.body, "base64"),
        url: result.url,
      });
      this.protocol.setResultFromString(response);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      const message = sanitizeErrorMessage(
        e instanceof Error ? e.message : String(e),
      );
      this.protocol.setErrorCode(ErrorCode.NETWORK_ERROR);
      this.setTruncatedErrorResult(message);
      this.protocol.setStatus(Status.ERROR);
    }
  }

  private async handleExecCommand(): Promise<void> {
    const execFn = this.exec;
    if (!execFn) {
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.protocol.setResultFromString(
        "Command execution not available in this context.",
      );
      this.protocol.setStatus(Status.ERROR);
      return;
    }

    let command = this.protocol.getPath();
    const dataStr = this.protocol.getDataAsString();

    // Cap exec to the remaining execution deadline via AbortSignal + raceDeadline.
    // AbortSignal provides cooperative cancellation; raceDeadline guarantees
    // we don't hang if exec never respects the signal.
    const controller = new AbortController();
    try {
      const options: CommandExecOptions = {
        cwd: this.cwd,
        signal: controller.signal,
      };
      if (dataStr) {
        const parsed = safeJsonParseObject(dataStr);
        if (!parsed) {
          throw new TypeError("Invalid exec payload");
        }
        const execPayload = parsed as { stdin?: unknown; args?: unknown };
        if (execPayload.stdin) {
          options.stdin = String(execPayload.stdin);
        }
        // Structured args: pass directly via args option (no shell escaping needed)
        if (execPayload.args && Array.isArray(execPayload.args)) {
          options.args = execPayload.args.map((a: unknown) => String(a));
          command = shellJoinArgs([command]);
        }
      }

      const result = await this.raceDeadline(() => execFn(command, options));

      const response = JSON.stringify({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      });
      this.protocol.setResultFromString(response);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      controller.abort();
      rethrowFatalExecutionError(e);
      const message = sanitizeErrorMessage(
        e instanceof Error ? e.message : String(e),
      );
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.setTruncatedErrorResult(message);
      this.protocol.setStatus(Status.ERROR);
    }
  }

  private async handleInvokeTool(): Promise<void> {
    const invokeToolFn = this.invokeTool;
    if (!invokeToolFn) {
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.protocol.setResultFromString(
        "Tool invocation not available in this context.",
      );
      this.protocol.setStatus(Status.ERROR);
      return;
    }

    const path = this.protocol.getPath();
    const argsJson = this.protocol.getDataAsString();

    try {
      const resultJson = await this.raceDeadline(() =>
        DefenseInDepthBox.runTrustedAsync(() => invokeToolFn(path, argsJson)),
      );
      this.protocol.setResultFromString(resultJson);
      this.protocol.setStatus(Status.SUCCESS);
    } catch (e) {
      rethrowFatalExecutionError(e);
      const message = sanitizeHostErrorMessage(
        e instanceof Error ? e.message : String(e),
      );
      this.protocol.setErrorCode(ErrorCode.IO_ERROR);
      this.setTruncatedErrorResult(message);
      this.protocol.setStatus(Status.ERROR);
    }
  }

  private setTruncatedErrorResult(message: string): void {
    const maxErrorBytes = 65536;
    const encoded = new TextEncoder().encode(message);
    this.protocol.setResult(
      encoded.byteLength > maxErrorBytes
        ? encoded.subarray(0, maxErrorBytes)
        : encoded,
    );
  }

  private setErrorFromException(e: unknown): void {
    rethrowFatalExecutionError(e);
    const rawMessage = e instanceof Error ? e.message : String(e);
    const message = sanitizeErrorMessage(rawMessage);

    let errorCode: ErrorCodeType = ErrorCode.IO_ERROR;
    const lowerMsg = rawMessage.toLowerCase();
    if (
      lowerMsg.includes("no such file") ||
      lowerMsg.includes("not found") ||
      lowerMsg.includes("enoent")
    ) {
      errorCode = ErrorCode.NOT_FOUND;
    } else if (
      lowerMsg.includes("is a directory") ||
      lowerMsg.includes("eisdir")
    ) {
      errorCode = ErrorCode.IS_DIRECTORY;
    } else if (
      lowerMsg.includes("not a directory") ||
      lowerMsg.includes("enotdir")
    ) {
      errorCode = ErrorCode.NOT_DIRECTORY;
    } else if (
      lowerMsg.includes("already exists") ||
      lowerMsg.includes("eexist")
    ) {
      errorCode = ErrorCode.EXISTS;
    } else if (
      lowerMsg.includes("permission") ||
      lowerMsg.includes("eperm") ||
      lowerMsg.includes("eacces")
    ) {
      errorCode = ErrorCode.PERMISSION_DENIED;
    }

    this.protocol.setErrorCode(errorCode);
    this.setTruncatedErrorResult(message);
    this.protocol.setStatus(Status.ERROR);
  }
}
